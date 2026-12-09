import {
  VARIATIONS, SIMILAR_STYLE, buildHookPrompt, composeHookEmail, parseHookDraft, pickRerollStyle, pickStyles, shuffle, tooSimilar,
  type CompanyInput, type ContactInput, type Hook, type HookStyle, type Variation,
} from "./hook-draft.ts";

// Writes several different email options for one contact, and re-writes one of them or "more like this".
// The model call is passed in, so this module is plain logic: it can be tested without a database, a key or a network.

export type Writing = { subject: string; body: string };
export type EmailOption = { id: string; style: string; styleLabel: string; subject: string; body: string; email: string };
export type OptionContext = { company: CompanyInput; contact: ContactInput; hook: Hook; examples: string; firstName: string; signOff: string };
export type Complete = (prompt: string) => Promise<string>;
type Run = {
  ctx: OptionContext; complete: Complete;
  makeId?: () => string;
  // After this time (ms since epoch) a draft that broke a rule is not retried, so a slow model cannot run past the request limit.
  deadline?: number; now?: () => number;
};
type Slot = { style: HookStyle; variation?: Variation };

// Fresh options must be clearly different from each other; "more like this" is allowed to stay close to the liked email.
const FRESH_SIMILARITY = 0.5;
const LIKE_SIMILARITY = 0.85;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// One model call per option. A draft that breaks a rule is sent back once with the reason; a failed call (network, key) is not retried.
async function writeOne(run: Run, slot: Slot, like: Writing | undefined, avoid: Writing[]): Promise<EmailOption> {
  const { ctx, complete } = run;
  const threshold = like ? LIKE_SIMILARITY : FRESH_SIMILARITY;
  let feedback = "";
  let lastProblem = "The model did not return a usable email.";
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1 && run.deadline !== undefined && (run.now ?? Date.now)() > run.deadline) break;
    const prompt = buildHookPrompt(ctx.company, ctx.contact, ctx.hook, { style: slot.style, examples: ctx.examples, like, variation: slot.variation, avoid });
    const reply = await complete(feedback ? `${prompt}\n\nYour previous draft was rejected: ${feedback} Fix that and reply with JSON only.` : prompt);
    try {
      const parsed = parseHookDraft(reply, { fact: ctx.hook.fact, companyName: ctx.company.name }, { requireQuestion: true });
      if (avoid.some(other => tooSimilar(other, parsed, threshold))) throw new Error("It is too close to an email already written. Make it clearly different.");
      return {
        id: (run.makeId ?? (() => globalThis.crypto.randomUUID()))(),
        style: slot.style.id, styleLabel: slot.style.label,
        subject: parsed.subject, body: parsed.body,
        email: composeHookEmail({ firstName: ctx.firstName, body: parsed.body, signOff: ctx.signOff }),
      };
    } catch (error) { feedback = message(error); lastProblem = feedback; }
  }
  throw new Error(lastProblem);
}

// `count` options at once, one model call each, in parallel. With `like`, they are variations of that email instead of new angles.
export async function generateOptions(args: Run & { count: number; like?: Writing; avoid?: Writing[]; rng?: () => number }): Promise<{ options: EmailOption[]; failed: number; error?: string }> {
  const rng = args.rng ?? Math.random;
  const like = args.like;
  const avoid = [...(args.avoid ?? []), ...(like ? [like] : [])];
  const threshold = like ? LIKE_SIMILARITY : FRESH_SIMILARITY;
  const slots: Slot[] = like
    ? shuffle(VARIATIONS, rng).slice(0, args.count).map(variation => ({ style: SIMILAR_STYLE(variation), variation }))
    : pickStyles(args.ctx.hook, args.count, rng).map(style => ({ style }));

  const settled = await Promise.allSettled(slots.map(slot => writeOne(args, slot, like, avoid)));
  const options: EmailOption[] = [];
  const redo: Slot[] = [];
  let failed = 0;
  let error: string | undefined;
  settled.forEach((result, i) => {
    if (result.status === "rejected") { failed++; error ??= message(result.reason); return; }
    // The parallel calls cannot see each other, so near-duplicates are caught here and written again with a different angle.
    if (options.some(kept => tooSimilar(kept, result.value, threshold))) redo.push(slots[i]);
    else options.push(result.value);
  });
  for (const slot of redo) {
    const style = like ? slot.style : pickRerollStyle(args.ctx.hook, [...options.map(o => o.style), ...slots.map(s => s.style.id)], rng);
    try { options.push(await writeOne(args, { ...slot, style }, like, [...avoid, ...options])); }
    catch (e) { failed++; error ??= message(e); }
  }
  return { options, failed, error };
}

// One replacement for an option the sender did not like. It must differ from everything shown (`avoid`).
export async function rerollOption(args: Run & { shownStyleIds: string[]; like?: Writing; avoid: Writing[]; rng?: () => number }): Promise<EmailOption> {
  const rng = args.rng ?? Math.random;
  const slot: Slot = args.like
    ? (() => { const variation = VARIATIONS[Math.floor(rng() * VARIATIONS.length)]; return { style: SIMILAR_STYLE(variation), variation }; })()
    : { style: pickRerollStyle(args.ctx.hook, args.shownStyleIds, rng) };
  return writeOne(args, slot, args.like, [...args.avoid, ...(args.like ? [args.like] : [])]);
}
