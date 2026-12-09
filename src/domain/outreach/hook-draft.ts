import { daysSince } from "./draft.ts";

// Short, punchy "hook" emails: three sentences at most, aimed only at getting a reply. They never name the sender's company.
// Facts about the reader or their company come only from stored data; the rules below are enforced on the model's output, not just requested.

export type Hook = { kind: "connection" | "workday"; fact: string };

export type CompanyInput = {
  name: string; industry: string | null; workday_signal_date: string | null; why_now: string | null;
};
export type ContactInput = { name: string; title: string | null; mutual_connection?: string | null };

export const HOOK_MAX_SENTENCES = 3;
export const HOOK_MAX_WORDS = 55;
export const SUBJECT_MAX_WORDS = 6;
const GO_LIVE_WINDOW_DAYS = 180;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const squash = (text: string) => text.replace(/\s+/g, " ").trim();

// Stored "why now" text is often internal research notes ("Next action: confirm the contact", "Authority 25/25", "Mando purchasing
// commitment unconfirmed"). That must never reach an email, so any text that reads like an internal note is not used as a fact.
const INTERNAL_NOTE = /\b(mando|apollo|rubric|assess\w*|next action|confirm\w*|unconfirmed|unverified|accountable|route|buying|purchasing|constraints|opportunity|established|trigger|signal|introduction|tier|authority|reachability|deliverab\w*|catch-all|sourced?|evidence|baseline|score)\b|\d+\s*\/\s*\d+|\btotal\b/i;
export const looksInternal = (text: string) => INTERNAL_NOTE.test(text);

// The first sentence of stored text that is a plain statement about the company, with the notes' usual ", supporting ..." tail cut off
// and run-together dates ("April2026") spaced out. Returns null when nothing in the text is usable.
const MONTH_YEAR = /\b(January|February|March|April|May|June|July|August|September|October|November|December)(\d{4})\b/g;
// Job-posting details go stale quickly (a deadline that has passed), and run-together text such as "lateSeptember" means the note was garbled.
const STALE_OR_GARBLED = /\b(vacanc\w*|posting|deadline|requisition|application|consideration|interview)\b|[a-z][A-Z][a-z]|[A-Za-z]\d{1,2},\d{4}/;
export function cleanFact(text: string): string | null {
  // Only the FIRST sentence is considered, and it must be a plain statement about Workday at the company. Later sentences in these
  // notes are mostly revenue figures, review results and next actions, which make poor (and sometimes wrong) email hooks.
  const first = squash(text).replace(MONTH_YEAR, "$1 $2").split(/(?<=[.;])\s+/)[0] ?? "";
  const sentence = first.replace(/,\s*supporting\b.*$/i, "").replace(/[;.\s]+$/, "").trim();
  if (sentence.split(" ").length < 4 || !/workday/i.test(sentence) || looksInternal(sentence) || STALE_OR_GARBLED.test(sentence)) return null;
  return `${sentence}.`;
}

// The one fact the email is built on. A recorded connection always wins; otherwise a real Workday fact about the company.
// Nothing is invented: when the data has no connection and no Workday detail, the fact says only that they run Workday.
export function pickHook(company: CompanyInput, contact: ContactInput, now = Date.now()): Hook {
  const connection = squash(contact.mutual_connection ?? "");
  if (connection) return { kind: "connection", fact: clip(connection, 300) };
  if (company.workday_signal_date) {
    const days = daysSince(company.workday_signal_date, now);
    if (days >= 0 && days <= GO_LIVE_WINDOW_DAYS) return { kind: "workday", fact: `${company.name} went live on Workday ${days} days ago (${company.workday_signal_date}).` };
  }
  const why = cleanFact(company.why_now ?? "");
  if (why) return { kind: "workday", fact: clip(why, 300) };
  return { kind: "workday", fact: `${company.name} runs Workday.` };
}

// ---------- Angles: what makes five emails to the same person genuinely different ----------

export type HookStyle = { id: string; label: string; brief: string };

// Angles that need no special fact. Each is a different way of opening, not a different topic, so five of them read like five people wrote them.
export const GENERAL_STYLES: HookStyle[] = [
  { id: "moment", label: "The bad moment", brief: "Open with one specific, vivid moment when a Workday release goes wrong (name a day or a process, such as a Friday afternoon, payroll or approvals) and ask whether it has ever happened to them." },
  { id: "opinion", label: "Unpopular opinion", brief: "Start with a short, confident, slightly contrarian take about Workday releases or the way teams handle them, then ask whether they agree or see it differently." },
  { id: "guess", label: "The honest guess", brief: "Make a plain guess about the reader's day-to-day from their job title, and ask them to confirm or correct it." },
  { id: "oneliner", label: "The one-liner", brief: "One pointed question in a single sentence about who decides, who checks or who finds out first when Workday changes something." },
  { id: "confession", label: "The small confession", brief: "Admit something relatable and a little embarrassing that teams do around Workday releases (skip the notes, test in production, hope), then ask whether it sounds like them." },
  { id: "bet", label: "The small bet", brief: "Offer a harmless wager about how their team handles releases (\"I'd bet ...\") and invite them to prove you wrong." },
  { id: "blindspot", label: "The blind spot", brief: "Name one thing about a Workday release that people rarely look at until it bites (a report, an integration, a notification) and ask whether they check it." },
  { id: "contrast", label: "Two kinds of teams", brief: "Describe, in one line, two different ways teams handle Workday releases and ask which one they are." },
  { id: "lasttime", label: "The last time", brief: "Ask about the last time a Workday change surprised their team, in a concrete way: who noticed first and how long it took." },
];
export const FACT_STYLE: HookStyle = { id: "fact", label: "Their situation", brief: "Build the email on the fact below about their company, so it is clearly written for them and nobody else." };
export const CONNECTION_STYLE: HookStyle = { id: "connection", label: "The connection", brief: "Use the recorded connection below as the reason you are writing, word for word, without embellishing it." };

const isSpecific = (hook: Hook) => hook.kind === "workday" && !/\b(runs|operates) Workday\.$/i.test(hook.fact);

// Fisher-Yates with an injectable random source, so tests are deterministic.
export function shuffle<T>(items: T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

// `count` different angles. A recorded connection, or a specific fact about their company, always gets one of them.
export function pickStyles(hook: Hook, count: number, rng: () => number = Math.random): HookStyle[] {
  const lead = hook.kind === "connection" ? [CONNECTION_STYLE] : isSpecific(hook) ? [FACT_STYLE] : [];
  return [...lead, ...shuffle(GENERAL_STYLES, rng)].slice(0, Math.max(1, count));
}

// One replacement angle, never one already on screen unless every angle is.
export function pickRerollStyle(hook: Hook, shownIds: string[], rng: () => number = Math.random): HookStyle {
  const all = [...(hook.kind === "connection" ? [CONNECTION_STYLE] : isSpecific(hook) ? [FACT_STYLE] : []), ...GENERAL_STYLES];
  const fresh = all.filter(style => !shownIds.includes(style.id));
  return shuffle(fresh.length ? fresh : all, rng)[0];
}
export const styleById = (id: string): HookStyle | undefined => [FACT_STYLE, CONNECTION_STYLE, ...GENERAL_STYLES].find(style => style.id === id);

// "More like this": the same idea written again, nudged a different way each time.
export type Variation = { id: string; label: string; instruction: string };
export const VARIATIONS: Variation[] = [
  { id: "shorter", label: "Shorter and punchier", instruction: "Cut it down to two sentences or fewer without losing the hook." },
  { id: "scene", label: "A different scene", instruction: "Keep the same idea but open with a different scene or detail." },
  { id: "question", label: "A different question", instruction: "Keep the same idea but end on a different, easier question." },
  { id: "playful", label: "More playful", instruction: "Keep the same angle and make the tone a notch more playful." },
  { id: "direct", label: "More direct", instruction: "Keep the same angle and be more direct and confident, with less hedging." },
  { id: "subject", label: "A sharper subject", instruction: "Keep the body close to the original but write a sharper, more curious subject line." },
];
export const SIMILAR_STYLE = (variation: Variation): HookStyle => ({ id: `similar-${variation.id}`, label: `Similar: ${variation.label.toLowerCase()}`, brief: variation.instruction });

// ---------- Prompt ----------

type PromptOptions = {
  style?: HookStyle;
  // The sender's own favourite hooks (the customization page), shown as style references.
  examples?: string;
  // An email the sender liked: write a new one in the same spirit.
  like?: { subject: string; body: string };
  variation?: Variation;
  // Emails already written for this contact, which the new one must not resemble.
  avoid?: { subject: string; body: string }[];
};

export function buildHookPrompt(company: CompanyInput, contact: ContactInput, hook: Hook, options: PromptOptions = {}): string {
  const { style, like, variation, avoid = [] } = options;
  const label = hook.kind === "connection" ? "a recorded connection between the reader and our team" : "a fact about their Workday situation";
  const examples = squash(options.examples ?? "") ? `\nStyle references from the sender. Match the energy and structure, never the wording:\n${clip(options.examples!.replace(/\{company\}/g, company.name).trim(), 1500)}\n` : "";
  const angle = style ? `\nAngle for this email: ${style.label}. ${style.brief}\n` : "";
  const liked = like ? `\nThe sender liked this email:\nSubject: ${like.subject}\n${like.body}\nWrite a NEW email in the same spirit: the same angle and voice, but not the same wording. ${variation ? variation.instruction : "Change the opening and the closing question."}\n` : "";
  const already = avoid.length ? `\nAlready written for this person. Do not repeat these or write anything close to them:\n${avoid.map(a => `- Subject: ${a.subject} | ${clip(squash(a.body), 160)}`).join("\n")}\n` : "";
  return `You write one cold email to a buyer at a company that runs Workday. The only goal is a reply, so it has to be hard to ignore.
Style: punchy and a little clickbaity, in a human way. A specific scene or a confident take that makes the reader think "that is exactly us" and want to answer. Plain words, the way a person types. Two or three short sentences, never more.
${angle}${examples}${liked}${already}
Hard rules:
- Body: at most ${HOOK_MAX_SENTENCES} sentences and under ${HOOK_MAX_WORDS} words. No greeting and no sign-off; those are added for you.
- Subject: ${SUBJECT_MAX_WORDS} words or fewer, lowercase is fine. No "Re:" or "Fwd:", no ALL CAPS, no exclamation marks. It must be true and match the body.
- End with one easy question that takes a few words to answer.
- Do not name any company or product you represent. Do not pitch or describe what you sell.
- Facts about the reader or their company come ONLY from the lines below. General opinions about how Workday releases and teams tend to work are fine when framed as a take, a guess or a question. Never invent a connection, a conversation, a mutual contact, a statistic, a number or a result. Do not pretend to know the reader or to have spoken before.
Contact: ${contact.name}, ${contact.title ?? "title unknown"}
Company: ${company.name} | industry: ${company.industry ?? "unknown"}
Fact to build on (${label}): ${hook.fact}
Reply with JSON only: {"subject": "...", "body": "..."}`;
}

// ---------- Rules enforced on whatever comes back ----------

export function countSentences(text: string): number {
  return squash(text).split(/(?<=[.!?])\s+/).filter(part => /[a-z0-9]/i.test(part)).length;
}
const words = (text: string) => squash(text).split(" ").filter(Boolean).length;
const digitsIn = (text: string) => text.match(/\d+/g) ?? [];

// Phrases that fake a relationship or a reply thread. Subject lines like these are deceptive, so they are rejected.
const FAKE_FAMILIARITY = /\b(as we discussed|following up|follow-up|following our|per our|great (?:speaking|chatting|talking)|nice (?:speaking|chatting|talking)|good to (?:speak|chat|talk)|last week we|we spoke|we talked|our (?:last )?(?:call|conversation|chat))\b/i;

// Returns the cleaned draft or throws with a specific reason, so the caller can ask the model to fix exactly that.
export function parseHookDraft(text: string, ctx: { fact: string; companyName: string }, options: { requireQuestion?: boolean } = {}): { subject: string; body: string } {
  let json: { subject?: unknown; body?: unknown };
  try { json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { json = {}; }
  if (typeof json.subject !== "string" || typeof json.body !== "string" || !json.subject.trim() || !json.body.trim()) throw new Error(`Model did not return a subject and body: ${text.slice(0, 120)}`);
  const subject = squash(json.subject).replace(/^["']|["']$/g, "");
  const body = json.body.replace(/\r/g, "").trim();
  if (/^(re|fwd?|fw)\s*:/i.test(subject)) throw new Error('The subject starts with "Re:" or "Fwd:", which fakes a reply thread.');
  if (words(subject) > SUBJECT_MAX_WORDS) throw new Error(`The subject is ${words(subject)} words; the limit is ${SUBJECT_MAX_WORDS}.`);
  if (/!/.test(subject)) throw new Error("The subject has an exclamation mark.");
  if (subject.length > 12 && subject === subject.toUpperCase()) throw new Error("The subject is all capitals.");
  if (/mando/i.test(subject) || /mando/i.test(body)) throw new Error("The email names the sender's company; it must not.");
  if (countSentences(body) > HOOK_MAX_SENTENCES) throw new Error(`The body has ${countSentences(body)} sentences; the limit is ${HOOK_MAX_SENTENCES}.`);
  if (words(body) > HOOK_MAX_WORDS) throw new Error(`The body is ${words(body)} words; the limit is ${HOOK_MAX_WORDS}.`);
  if (FAKE_FAMILIARITY.test(subject) || FAKE_FAMILIARITY.test(body)) throw new Error("The email pretends a prior conversation or relationship.");
  const allowed = new Set(digitsIn(`${ctx.fact} ${ctx.companyName}`));
  const invented = digitsIn(`${subject} ${body}`).filter(d => !allowed.has(d));
  if (invented.length) throw new Error(`The email states a number that is not in the facts (${invented[0]}).`);
  if (options.requireQuestion && !/\?["'”’)\]]*$/.test(body)) throw new Error("The body must end with a question.");
  return { subject, body };
}

// ---------- Difference: five options must not be five copies of one email ----------

const STOP = new Set(["the", "and", "for", "that", "this", "with", "your", "you", "are", "was", "has", "have", "but", "not", "can", "will", "its", "our", "who", "what", "when", "how", "than", "then", "they", "them", "their", "from", "into", "any", "ever", "does", "did", "one", "out", "all"]);
const tokens = (text: string) => new Set(squash(text).toLowerCase().replace(/[^a-z0-9' ]/g, " ").split(" ").filter(word => word.length > 2 && !STOP.has(word)));
type Writing = { subject: string; body: string };

// Share of meaningful words two emails have in common (0 = nothing, 1 = the same words).
export function similarity(a: Writing, b: Writing): number {
  const x = tokens(`${a.subject} ${a.body}`), y = tokens(`${b.subject} ${b.body}`);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return shared / (x.size + y.size - shared);
}
export const tooSimilar = (a: Writing, b: Writing, threshold = 0.5) => similarity(a, b) >= threshold;

// ---------- Names and assembly ----------

// The name to greet. Drops titles ("Dr.", "Prof.") and, for the common Vietnamese pattern of family name first
// ("Nguyen Thi Thanh Huong"), uses the given name at the end. Anything else greets the first word. Read the greetings before sending.
const TITLES = new Set(["dr", "mr", "mrs", "ms", "miss", "mx", "prof", "professor", "sir", "dame", "rev", "hon"]);
const FAMILY_NAME_FIRST = new Set(["nguyen", "tran", "le", "pham", "hoang", "huynh", "phan", "vu", "vo", "dang", "bui", "do", "ho", "ngo", "duong", "ly"]);
export function firstNameOf(fullName: string): string {
  const parts = squash(fullName).split(" ").filter(part => part && !TITLES.has(part.toLowerCase().replace(/\.$/, "")));
  if (!parts.length) return "there";
  if (parts.length >= 3 && FAMILY_NAME_FIRST.has(parts[0].toLowerCase())) return parts[parts.length - 1];
  return parts[0];
}

export function composeHookEmail(args: { firstName: string; body: string; signOff: string }): string {
  return `Hi ${args.firstName},\n\n${args.body}\n\n${args.signOff}`;
}
