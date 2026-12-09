"use server";

import { requireSession } from "@/server/auth/session";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { database } from "@/server/db";
import { completeJson } from "@/server/outreach-llm";
import { fetchSettings } from "@/server/repositories/outreach-settings";
import { composeHookEmail, firstNameOf, pickHook } from "@/domain/outreach/hook-draft";
import { generateOptions, rerollOption, type EmailOption, type OptionContext } from "@/domain/outreach/options";

export type OptionsResult = { error?: string; notice?: string; options?: EmailOption[] };
export type RerollResult = { error?: string; option?: EmailOption };
export type ChooseResult = { error?: string; saved?: boolean };

const writing = z.object({ subject: z.string().trim().max(300), body: z.string().trim().min(1).max(2000) });
const ids = z.object({ contact_id: z.uuid(), company_id: z.uuid() });
const generateSchema = ids.extend({ count: z.number().int().min(1).max(8).default(5), like: writing.optional(), avoid: z.array(writing).max(12).default([]) });
const rerollSchema = ids.extend({ shown_style_ids: z.array(z.string().max(60)).max(12).default([]), avoid: z.array(writing).max(12).default([]), like: writing.optional() });
const useSchema = ids.extend({ style: z.string().trim().min(1).max(60), subject: z.string().trim().min(1).max(300), body: z.string().trim().min(1).max(2000) });

// Variety needs a looser model than the 0.4 used for the standard drafts.
const complete = (prompt: string) => completeJson(prompt, { temperature: 0.95 });
// The company page allows 60 seconds; stop retrying rule-breaking drafts well before that.
const REQUEST_BUDGET_MS = 40_000;

async function loadContext(contactId: string, companyId: string): Promise<OptionContext> {
  const db = database();
  const { data: contact } = await db.from("contacts").select("id, name, title, mutual_connection").eq("id", contactId).eq("company_id", companyId).maybeSingle();
  if (!contact) throw new Error("Contact not found. Refresh and try again.");
  const { data: row } = await db.from("companies").select("name, industry, workday_signal_date, company_insights(why_now_generated, why_now_override)").eq("id", companyId).maybeSingle();
  if (!row) throw new Error("Company not found. Refresh and try again.");
  const insight = [row.company_insights].flat()[0];
  const company = { name: row.name as string, industry: row.industry as string | null, workday_signal_date: row.workday_signal_date as string | null, why_now: (insight?.why_now_override ?? insight?.why_now_generated ?? null) as string | null };
  const { settings } = await fetchSettings();
  return { company, contact, hook: pickHook(company, contact), examples: settings.hook_examples, firstName: firstNameOf(contact.name), signOff: settings.sign_off };
}

function failure(error: unknown, fallback: string): { error: string } {
  if (error instanceof z.ZodError) return { error: "Invalid request. Refresh the page and try again." };
  return { error: error instanceof Error ? error.message : fallback };
}

// Writes `count` very different email options for one contact (or, with `like`, variations of an email the rep liked).
// One call here fans out to the model in parallel: Server Actions are queued, so five separate calls would run one after another.
export async function generateEmailOptions(input: { contact_id: string; company_id: string; count?: number; like?: { subject: string; body: string }; avoid?: { subject: string; body: string }[] }): Promise<OptionsResult> {
  try {
    await requireSession();
    const { contact_id, company_id, count, like, avoid } = generateSchema.parse(input);
    const ctx = await loadContext(contact_id, company_id);
    const { options, failed, error } = await generateOptions({ ctx, complete, count, like, avoid, deadline: Date.now() + REQUEST_BUDGET_MS });
    if (!options.length) return { error: `Could not write any emails. ${error ?? "Try again."}` };
    return { options, notice: failed ? `${options.length} of ${count} options could be written. Press the button again for more.` : undefined };
  } catch (error) { return failure(error, "Could not write the emails."); }
}

// One replacement for an option the rep did not like, different from everything on screen.
export async function rerollEmailOption(input: { contact_id: string; company_id: string; shown_style_ids?: string[]; avoid?: { subject: string; body: string }[]; like?: { subject: string; body: string } }): Promise<RerollResult> {
  try {
    await requireSession();
    const { contact_id, company_id, shown_style_ids, avoid, like } = rerollSchema.parse(input);
    const ctx = await loadContext(contact_id, company_id);
    return { option: await rerollOption({ ctx, complete, shownStyleIds: shown_style_ids, avoid, like, deadline: Date.now() + REQUEST_BUDGET_MS }) };
  } catch (error) { return failure(error, "Could not write another email."); }
}

// Saves the chosen option as the contact's email draft, with the greeting and sign-off added. It stays fully editable.
// A draft that was hand-edited or already sent is never replaced; a generated one is.
export async function chooseEmailOption(input: { contact_id: string; company_id: string; style: string; subject: string; body: string }): Promise<ChooseResult> {
  try {
    await requireSession();
    const { contact_id, company_id, style, subject, body } = useSchema.parse(input);
    const db = database();
    const ctx = await loadContext(contact_id, company_id);
    const { data: existing } = await db.from("outreach_drafts").select("id, edited, sent_at").eq("contact_id", contact_id).eq("channel", "email").maybeSingle();
    if (existing?.edited || existing?.sent_at) throw new Error("This contact's email draft was edited or already sent, so it was not replaced. Delete it first if you want to use this one.");
    const email = composeHookEmail({ firstName: ctx.firstName, body, signOff: ctx.signOff });
    const { error } = await db.from("outreach_drafts").upsert(
      { contact_id, company_id, channel: "email", subject, body: email, trigger: `hook-${style}`, edited: false, generated_at: new Date().toISOString() },
      { onConflict: "contact_id,channel" });
    if (error) throw new Error("Could not save the draft. Check that the outreach migration has been applied.");
    revalidatePath(`/companies/${company_id}`);
    return { saved: true };
  } catch (error) { return failure(error, "Could not save the draft."); }
}
