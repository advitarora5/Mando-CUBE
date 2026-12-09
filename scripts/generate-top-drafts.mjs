// Writes a short "hook" email draft for contacts at the top-ranked companies, so each contact's Drafts section is filled in.
// Dry run by default: it prints every draft and saves nothing. Re-run with --apply after reading them.
//
//   node --env-file=.env.local scripts/generate-top-drafts.mjs --top=10
//   npm run top-drafts -- --top=25 --per-company=2 --need-email --apply
//
// Flags: --top=N (companies with contacts, best rank first, default 10)   --per-company=N (best-ranked contacts per company, default 1)
//        --only=<text> (company names containing text)   --need-email (only contacts that have an email)
//        --only-new (count only companies that still need an email draft, so --top=10 means ten companies' worth of new drafts)
//        --force (replace an existing generated email draft)   --apply (save)
//
// Each draft is at most 3 sentences, curiosity-driven, and names no company. It is built on ONE real fact: the contact's recorded
// mutual connection when there is one, otherwise a stored Workday fact about their company. Nothing is invented. Drafts that were
// hand-edited or already sent are never overwritten. The email is saved as an editable draft; nothing is sent.
//
// Who writes the text? By default a model, using the same DRAFTS_LLM_* settings as generate-drafts.mjs (then LLM_*, then local Ollama).
// Or anyone can write it, with the same rules enforced on whatever comes back:
//   1. --export=work.json   writes who needs a draft, the fact to build on and the full prompt, without calling any model.
//   2. write [{ "contact_id": "...", "subject": "...", "body": "..." }, ...] to a file (body = the 1-3 sentences only).
//   3. --from-file=drafts.json   checks every draft against the rules, then previews it (or saves it with --apply).
import { readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { applyTierRules } from "../src/domain/scoring/tier-rules.ts";
import { scoreOrder, companyRanks } from "../src/features/company-list/query.ts";
import { rankContacts } from "../src/domain/contacts/contact-view.ts";
import { resolveSettings } from "../src/domain/outreach/customization.ts";
import { buildHookPrompt, composeHookEmail, firstNameOf, parseHookDraft, pickHook, pickStyles } from "../src/domain/outreach/hook-draft.ts";

const env = process.env;
const { SUPABASE_URL, SUPABASE_SECRET_KEY } = env;
const LLM_BASE_URL = env.DRAFTS_LLM_BASE_URL ?? env.LLM_BASE_URL ?? "http://localhost:11434/v1";
const LLM_API_KEY = env.DRAFTS_LLM_API_KEY ?? env.LLM_API_KEY ?? "ollama";
const LLM_MODEL = env.DRAFTS_LLM_MODEL ?? env.LLM_MODEL ?? "llama3.1";
if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) throw new Error("Configure database credentials in .env.local first.");

const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const flag = name => process.argv.includes(`--${name}`);
const positive = (name, fallback) => {
  const raw = arg(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number of at least 1 (got "${raw}").`);
  return n;
};
const top = positive("top", 10), perCompany = positive("per-company", 1);
const only = arg("only")?.toLowerCase(), needEmail = flag("need-email"), onlyNew = flag("only-new"), force = flag("force"), apply = flag("apply");
const exportPath = arg("export"), fromFile = arg("from-file");
const unknown = process.argv.slice(2).filter(a => !/^--(top|per-company|only|export|from-file)=/.test(a) && !["--need-email", "--only-new", "--force", "--apply"].includes(a));
if (unknown.length) throw new Error(`Unknown option(s): ${unknown.join(" ")}`);
if (exportPath !== undefined && fromFile !== undefined) throw new Error("Use --export or --from-file, not both.");
if (exportPath === "" || fromFile === "") throw new Error("--export and --from-file need a file path, for example --export=work.json");
if (exportPath !== undefined && apply) throw new Error("--export writes a file only; it cannot be combined with --apply.");

const db = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

// The sign-off comes from the dashboard's email customization page, so drafts end the way the rest of the team's do.
const savedSettings = await db.from("outreach_settings").select("settings").eq("id", "default").maybeSingle();
const settings = resolveSettings(savedSettings.data?.settings).settings;
const signOff = settings.sign_off, hookExamples = settings.hook_examples;
// A different angle per contact (and your example hooks from the customization page), so a batch does not read like one email sent many times.
const promptFor = (company, contact, hook) => buildHookPrompt(company, contact, hook, { style: pickStyles(hook, 1)[0], examples: hookExamples });

const { data, error } = await db.from("companies").select("*, contacts(*, outreach_drafts(channel, edited, sent_at)), scores(*), company_insights(why_now_generated, why_now_override)");
if (error) throw new Error(error.message);

// Rank exactly as the dashboard does (total score, then name), then keep the first --top companies that have a usable contact.
const scored = [];
for (const c of data) {
  if (/^Demo Company \d+$/.test(c.name) || (only && !c.name.toLowerCase().includes(only))) continue;
  const latest = [...(c.scores ?? [])].sort((a, b) => b.assessed_at.localeCompare(a.assessed_at))[0];
  if (!latest) continue;
  const insight = [c.company_insights].flat()[0];
  scored.push({ ...c, score: applyTierRules(latest), why_now: insight?.why_now_override ?? insight?.why_now_generated ?? null });
}
scored.sort(scoreOrder);
const ranks = companyRanks(scored);
const eligible = c => (c.contacts ?? []).filter(k => k.name?.trim() && (!needEmail || k.email));
const picks = c => rankContacts(eligible(c)).slice(0, perCompany);
const emailDraft = k => (k.outreach_drafts ?? []).find(d => d.channel === "email");
// With --only-new a company counts only if one of its picked contacts has no email draft yet (or --force may replace a generated one).
const needsDraft = c => picks(c).some(k => { const d = emailDraft(k); return !d || (force && !d.edited && !d.sent_at); });
const chosen = scored.filter(c => eligible(c).length && (!onlyNew || needsDraft(c))).slice(0, top);
const labelOf = (company, contact) => `#${ranks.get(company.id)} ${company.name} / ${contact.name}${contact.title ? ` (${contact.title})` : ""}`;

const tally = { saved: 0, previewed: 0, kept: 0, skipped: 0, failed: 0, connection: 0, workday: 0 };
// Whether a draft may be written for this contact: hand-edited or sent drafts are never replaced; a generated one only with --force.
function mayDraft(contact, label, quiet = false) {
  const existing = emailDraft(contact);
  if (existing?.edited || existing?.sent_at) { if (!quiet) { console.log(`\n${label}: kept (email draft was edited or sent)`); tally.kept++; } return false; }
  if (existing && !force) { if (!quiet) { console.log(`\n${label}: skipped (has an email draft; use --force to replace)`); tally.skipped++; } return false; }
  return true;
}

// Prints the finished email and, with --apply, saves it as an editable draft.
async function finish(company, contact, hook, subject, body, label) {
  const email = composeHookEmail({ firstName: firstNameOf(contact.name), body, signOff });
  tally[hook.kind]++;
  console.log(`\n${label}${contact.email ? "" : " [no email on file]"}\n  basis: ${hook.kind === "connection" ? "recorded connection" : "Workday fact"} - ${hook.fact.slice(0, 110)}\n  subject: ${subject}\n    ${email.replace(/\n/g, "\n    ")}`);
  if (!apply) { tally.previewed++; return; }
  const { error: saveError } = await db.from("outreach_drafts").upsert(
    { contact_id: contact.id, company_id: company.id, channel: "email", subject, body: email, trigger: hook.kind === "connection" ? "connection-hook" : "workday-hook", edited: false, generated_at: new Date().toISOString() },
    { onConflict: "contact_id,channel" });
  if (saveError) throw new Error(saveError.message);
  tally.saved++;
}

function summary() {
  console.log(`\n${apply ? `Saved ${tally.saved}` : `Previewed ${tally.previewed}`}; kept ${tally.kept}, skipped ${tally.skipped}, failed ${tally.failed}. Built on a recorded connection: ${tally.connection}; on a Workday fact: ${tally.workday}.`);
  if (!apply) console.log("Dry run. Nothing saved; re-run with --apply after reading the drafts.");
}

if (exportPath !== undefined) {
  // Hand the work to any writer: who needs a draft, the one fact to build on, and the full prompt with the rules. No model is called.
  const items = [];
  for (const company of chosen) for (const contact of picks(company)) {
    if (!mayDraft(contact, labelOf(company, contact), true)) continue;
    const hook = pickHook(company, contact);
    items.push({
      contact_id: contact.id, company_id: company.id, rank: ranks.get(company.id), company: company.name, industry: company.industry,
      contact: contact.name, title: contact.title, greeting: firstNameOf(contact.name), email_on_file: !!contact.email,
      hook, prompt: promptFor(company, contact, hook),
    });
  }
  writeFileSync(exportPath, JSON.stringify({ sign_off: signOff, reply_format: [{ contact_id: "...", subject: "...", body: "1 to 3 sentences, no greeting or sign-off" }], items }, null, 2));
  console.log(`Wrote ${items.length} contact${items.length === 1 ? "" : "s"} to ${exportPath}. Write the drafts, then run with --from-file=<drafts.json>.`);
} else if (fromFile !== undefined) {
  // Drafts written by someone else (a person or any model): the same rules as generated drafts are enforced before anything is saved.
  let drafts;
  try { drafts = JSON.parse(readFileSync(fromFile, "utf8")); } catch (e) { throw new Error(`Could not read ${fromFile}: ${e.message}`); }
  if (!Array.isArray(drafts)) throw new Error(`${fromFile} must contain a JSON array of { contact_id, subject, body }.`);
  const byContact = new Map();
  for (const company of scored) for (const contact of company.contacts ?? []) byContact.set(contact.id, { company, contact });
  console.log(`${drafts.length} draft${drafts.length === 1 ? "" : "s"} read from ${fromFile}.`);
  const seen = new Set();
  for (const entry of drafts) {
    const found = byContact.get(entry?.contact_id);
    if (!found) { console.error(`\n${entry?.contact_id ?? "(no contact_id)"}: FAILED - no scored company has a contact with that id.`); tally.failed++; continue; }
    const { company, contact } = found, label = labelOf(company, contact);
    if (seen.has(contact.id)) { console.error(`\n${label}: FAILED - more than one draft for this contact.`); tally.failed++; continue; }
    seen.add(contact.id);
    if (!mayDraft(contact, label)) continue;
    try {
      const hook = pickHook(company, contact);
      const { subject, body } = parseHookDraft(JSON.stringify({ subject: entry.subject, body: entry.body }), { fact: hook.fact, companyName: company.name });
      await finish(company, contact, hook, subject, body, label);
    } catch (e) { console.error(`\n${label}: FAILED - ${e.message}`); tally.failed++; }
  }
  summary();
} else {
  console.log(`${chosen.length} compan${chosen.length === 1 ? "y" : "ies"} with contacts, ranked ${ranks.get(chosen[0]?.id) ?? "-"} to ${ranks.get(chosen.at(-1)?.id) ?? "-"}. Model: ${LLM_MODEL}.${needEmail ? " Only contacts with an email." : ""}${onlyNew ? " Only companies that still need a draft." : ""}`);

  async function complete(prompt) {
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${LLM_API_KEY}`, "x-title": "Mando CUBE hook drafts" },
      body: JSON.stringify({ model: LLM_MODEL, temperature: 0.8, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(90_000),
    }).catch(e => { throw new Error(e?.name === "TimeoutError" ? "the model took too long to answer" : `cannot reach ${LLM_BASE_URL}. Is the model server running?`); });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()).choices?.[0]?.message?.content ?? "";
  }

  // Up to two attempts: if the first draft breaks a rule, the model is told which one and asked once more.
  async function draftFor(company, contact, hook) {
    const prompt = promptFor(company, contact, hook);
    let feedback = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const reply = await complete(feedback ? `${prompt}\n\nYour previous draft was rejected: ${feedback} Fix that and reply with JSON only.` : prompt);
      try { return parseHookDraft(reply, { fact: hook.fact, companyName: company.name }, { requireQuestion: true }); }
      catch (e) { feedback = e.message; if (attempt === 2) throw e; }
    }
  }

  for (const company of chosen) {
    for (const contact of picks(company)) {
      const label = labelOf(company, contact);
      if (!mayDraft(contact, label)) continue;
      try {
        const hook = pickHook(company, contact);
        const { subject, body } = await draftFor(company, contact, hook);
        await finish(company, contact, hook, subject, body, label);
      } catch (e) { console.error(`\n${label}: FAILED - ${e.message}`); tally.failed++; }
    }
  }
  summary();
}
