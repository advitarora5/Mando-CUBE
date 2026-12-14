import type { Customization, Trigger } from "./customization.ts";
import { daysSince, LINKEDIN_LIMIT, type DraftCompany } from "./draft.ts";
import { renderOutreachPrompt } from "./prompt-template.ts";

type Contact = { name: string; title: string | null };

// The model sees only stored facts and the approved angle, so claims trace to the company page.
export function buildDraftPrompt(c: DraftCompany, contact: Contact, trigger: Trigger, custom: Customization, now = Date.now()): string {
  const days = c.workday_signal_date ? daysSince(c.workday_signal_date, now) : null;
  const facts = custom.facts ? `\nFacts about Mando. Say nothing about Mando beyond these facts and the angle:\n${custom.facts}\n` : "";
  const hooks = custom.hooks.length ? `\nOpening hooks you may adapt when they fit the trigger; never present a hook as a fact about the company:\n${custom.hooks.map(h => `- ${h}`).join("\n")}\n` : "";
  const avoid = custom.avoid.length ? `\nAvoid:\n${custom.avoid.map(a => `- ${a}`).join("\n")}` : "";
  const example = custom.example ? `\nExample of a message the sender likes. Match its style and length; do not copy its wording or facts:\n${custom.example}\n` : "";
  return renderOutreachPrompt("draft", {
    contactName: contact.name,
    contactTitle: contact.title ?? "title unknown",
    companyName: c.name,
    industry: c.industry ?? "unknown",
    signal: c.workday_signal_date ? `${c.workday_signal_date} (${days} days ago)` : "unknown",
    whyNow: c.why_now ?? "not available",
    trigger,
    angle: custom.angles[trigger],
    facts,
    hooks,
    voice: custom.voice,
    ask: custom.ask,
    avoid,
    example,
    email: renderOutreachPrompt("email", {
      subjectWords: custom.limits.subjectWords,
      emailWords: custom.limits.emailWords,
      signOff: custom.signOff,
    }),
    linkedin: renderOutreachPrompt("linkedin", { linkedinLimit: LINKEDIN_LIMIT }),
  });
}
