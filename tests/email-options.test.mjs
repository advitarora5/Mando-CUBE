import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateOptions, rerollOption } from '../src/domain/outreach/options.ts';
import { defaultSettings, resolveSettings } from '../src/domain/outreach/customization.ts';
import { GENERAL_STYLES, VARIATIONS, buildHookPrompt, countSentences, parseHookDraft, pickRerollStyle, pickStyles, similarity, tooSimilar } from '../src/domain/outreach/hook-draft.ts';

const company = { name: 'Acme', industry: 'Retail', workday_signal_date: null, why_now: null };
const contact = { name: 'Jane Doe', title: 'HRIS Director', mutual_connection: null };
const plain = { kind: 'workday', fact: 'Acme runs Workday.' };
const ctx = (over = {}) => ({ company, contact, hook: plain, examples: '', firstName: 'Jane', signOff: 'Adi', ...over });
const seeded = (seed = 7) => () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

// Each angle gets its own wording, the way five different people would write them.
const CANNED = {
  moment: ['the Friday-night surprise', 'The worst Workday problems surface on a Friday afternoon, when payroll acts oddly. Has Acme ever had one?'],
  opinion: ['unpopular opinion on release notes', 'My take is that release notes explain changes but never breakage. Am I wrong?'],
  guess: ['a guess about your job', "I'm guessing every update lands on your desk first. Close?"],
  oneliner: ['who signs off?', 'Who signs off that an update did not break anything?'],
  confession: ['a small confession', 'Most teams skim the notes and hope for the best. Is that you?'],
  bet: ['a small bet', "I'd bet your testing happens in production. Prove me wrong?"],
  blindspot: ['the report nobody checks', 'Nobody opens the integration dashboard until it bites. Do you?'],
  contrast: ['two kinds of teams', 'Some teams read every update note, others learn from the first complaint. Which are you?'],
  lasttime: ['the last surprise', 'Think back to the last surprise after an update. Who noticed first?'],
};
const BY_LABEL = Object.fromEntries(GENERAL_STYLES.map(style => [style.label, CANNED[style.id]]));
const reply = ([subject, body]) => JSON.stringify({ subject, body });

// A fake model that answers according to the "Angle for this email" line, and records every prompt it was sent.
function fakeModel(overrides = {}) {
  const prompts = [];
  const complete = async prompt => {
    prompts.push(prompt);
    const label = (prompt.match(/Angle for this email: ([^.]+)\./) ?? [])[1];
    if (overrides.all) return overrides.all(prompt, label, prompts.length);
    return reply(BY_LABEL[label] ?? ['the other thing', 'A completely different thought about something else entirely. Agree?']);
  };
  return { complete, prompts };
}

test('five options use five different angles, are short, end in a question, and carry the greeting and sign-off', async () => {
  const { complete, prompts } = fakeModel();
  const { options, failed } = await generateOptions({ ctx: ctx(), complete, count: 5, rng: seeded() });
  assert.equal(options.length, 5); assert.equal(failed, 0); assert.equal(prompts.length, 5, 'one model call each');
  assert.equal(new Set(options.map(o => o.style)).size, 5, 'five different angles');
  assert.equal(new Set(options.map(o => o.id)).size, 5, 'each has its own id');
  for (const o of options) {
    assert.ok(countSentences(o.body) <= 3, o.body);
    assert.match(o.body, /\?$/);
    assert.equal(o.email, `Hi Jane,\n\n${o.body}\n\nAdi`);
    assert.ok(!/mando/i.test(o.email));
  }
  for (let i = 0; i < options.length; i++) for (let j = i + 1; j < options.length; j++) assert.ok(!tooSimilar(options[i], options[j]), `${options[i].style} vs ${options[j].style}`);
  assert.ok(prompts.every(p => /Two or three short sentences, never more\./.test(p)), 'the length rule is in every prompt');
});

test('a specific fact or a recorded connection always gets an angle of its own', async () => {
  assert.equal(pickStyles({ kind: 'workday', fact: 'Acme went live on Workday 105 days ago (2026-08-06).' }, 5, seeded())[0].id, 'fact');
  assert.equal(pickStyles({ kind: 'connection', fact: 'Both know Sam Lee.' }, 5, seeded())[0].id, 'connection');
  const ids = pickStyles(plain, 5, seeded()).map(s => s.id);
  assert.equal(new Set(ids).size, 5); assert.ok(!ids.includes('fact') && !ids.includes('connection'));
  assert.deepEqual(pickStyles(plain, 5, seeded(3)).map(s => s.id), pickStyles(plain, 5, seeded(3)).map(s => s.id), 'same random source, same angles');
});

test('a draft that breaks a rule is sent back once with the reason, then accepted', async () => {
  let calls = 0;
  const { complete, prompts } = fakeModel({ all: (prompt, label) => {
    calls++;
    if (!prompt.includes('was rejected')) return reply(['we can help', 'Mando builds the thing that fixes this. Want a demo?']);
    return reply(BY_LABEL[label]);
  } });
  const { options, failed } = await generateOptions({ ctx: ctx(), complete, count: 2, rng: seeded() });
  assert.equal(options.length, 2); assert.equal(failed, 0); assert.equal(calls, 4, 'each option needed its retry');
  assert.ok(prompts.filter(p => p.includes('was rejected')).every(p => p.includes("The email names the sender's company")), 'the retry names the exact problem');
});

test('an email that does not end in a question is rejected and retried', async () => {
  const { complete } = fakeModel({ all: (prompt, label) => reply(prompt.includes('was rejected') ? BY_LABEL[label] : ['a statement', 'Workday releases change things. That is simply true.']) });
  const { options } = await generateOptions({ ctx: ctx(), complete, count: 1, rng: seeded() });
  assert.equal(options.length, 1); assert.match(options[0].body, /\?$/);
});

test('one failing call does not sink the rest, and the first error is reported', async () => {
  let n = 0;
  const { complete } = fakeModel({ all: (prompt, label) => { if (++n === 2) throw new Error('The model service returned an error (401).'); return reply(BY_LABEL[label]); } });
  const { options, failed, error } = await generateOptions({ ctx: ctx(), complete, count: 5, rng: seeded() });
  assert.equal(options.length, 4); assert.equal(failed, 1); assert.match(error, /401/);
  const none = await generateOptions({ ctx: ctx(), complete: async () => { throw new Error('Could not reach the model server.'); }, count: 3, rng: seeded() });
  assert.deepEqual([none.options.length, none.failed], [0, 3]); assert.match(none.error, /Could not reach/);
});

test('two options that come back nearly identical are not both shown: the later one is rewritten with a different angle', async () => {
  const same = ['who signs off?', 'Who signs off that an update did not break anything?'];
  let first = true;
  const { complete, prompts } = fakeModel({ all: (prompt, label) => {
    if (label === 'The bad moment' || label === 'Unpopular opinion') return reply(same);   // both angles give the same email
    return reply(BY_LABEL[label] ?? CANNED.confession);
  } });
  const { options, failed } = await generateOptions({ ctx: ctx(), complete, count: 3, rng: () => 0.3 });
  const texts = options.map(o => o.body);
  assert.equal(new Set(texts).size, texts.length, 'no duplicates on screen');
  for (let i = 0; i < options.length; i++) for (let j = i + 1; j < options.length; j++) assert.ok(!tooSimilar(options[i], options[j]));
  assert.ok(prompts.some(p => p.includes('Already written for this person')), 'the replacement was told what already exists');
  assert.equal(first, true); assert.ok(failed >= 0);
});

test('"more like this" writes variations of the liked email, each nudged a different way', async () => {
  const liked = { subject: 'who signs off?', body: 'Who signs off that an update did not break anything?' };
  const answers = ['Who approves it when an update lands? Anyone?', 'Does somebody own the sign-off after each release?', 'After a release, whose name goes on the all-clear?', 'Who gets to say a release is safe?', 'Who clears a release before everyone else uses it?', 'Is there a single person who calls a release fine?'];
  let i = 0;
  const { complete, prompts } = fakeModel({ all: () => reply(['sign-off', answers[i++ % answers.length]]) });
  const { options } = await generateOptions({ ctx: ctx(), complete, count: 5, like: liked, rng: seeded() });
  assert.equal(options.length, 5);
  assert.ok(prompts.every(p => p.includes('The sender liked this email:') && p.includes('who signs off?') && p.includes('not the same wording')));
  const nudges = prompts.map(p => VARIATIONS.find(v => p.includes(v.instruction))?.id);
  assert.equal(new Set(nudges).size, 5, 'a different nudge for each variation'); assert.ok(nudges.every(Boolean));
  assert.ok(options.every(o => o.style.startsWith('similar-') && /^Similar: /.test(o.styleLabel)));
  assert.ok(options.every(o => !tooSimilar(liked, o, 0.85)), 'none is a copy of the liked email');
});

test('re-rolling gives one new email on an angle that is not on screen, and tells the model what to avoid', async () => {
  const shown = [{ subject: CANNED.moment[0], body: CANNED.moment[1] }, { subject: CANNED.opinion[0], body: CANNED.opinion[1] }];
  const { complete, prompts } = fakeModel();
  const next = await rerollOption({ ctx: ctx(), complete, shownStyleIds: ['moment', 'opinion'], avoid: shown, rng: seeded() });
  assert.ok(!['moment', 'opinion'].includes(next.style));
  assert.equal(prompts.length, 1); assert.ok(prompts[0].includes('Already written for this person') && prompts[0].includes(shown[0].subject));
  assert.ok(!tooSimilar(next, shown[0]) && !tooSimilar(next, shown[1]));
  // When every angle is already on screen, any angle may be used again rather than failing.
  assert.ok(pickRerollStyle(plain, GENERAL_STYLES.map(s => s.id), seeded()).id);
});

test('re-rolling in "more like this" mode stays close to the liked email', async () => {
  const liked = { subject: 'who signs off?', body: 'Who signs off that an update did not break anything?' };
  const { complete, prompts } = fakeModel({ all: () => reply(['sign-off', 'Does anyone own the all-clear after a release?']) });
  const next = await rerollOption({ ctx: ctx(), complete, shownStyleIds: [], like: liked, avoid: [], rng: seeded() });
  assert.match(next.style, /^similar-/); assert.ok(prompts[0].includes('The sender liked this email:'));
});

test('a re-roll that keeps repeating what is on screen fails with a clear reason instead of showing a copy', async () => {
  const onScreen = { subject: CANNED.moment[0], body: CANNED.moment[1] };
  const { complete } = fakeModel({ all: () => reply(CANNED.moment) });
  await assert.rejects(rerollOption({ ctx: ctx(), complete, shownStyleIds: ['moment'], avoid: [onScreen], rng: seeded() }), /too close to an email already written/);
});

test('the retry is skipped once the deadline has passed, so a slow model cannot run past the request limit', async () => {
  let calls = 0;
  const { complete } = fakeModel({ all: () => { calls++; return reply(['we can help', 'Mando builds it. Demo?']); } });
  const { options, failed } = await generateOptions({ ctx: ctx(), complete, count: 2, rng: seeded(), deadline: 1000, now: () => 5000 });
  assert.equal(options.length, 0); assert.equal(failed, 2); assert.equal(calls, 2, 'one attempt each, no retry');
});

test('the prompt carries the sender\'s own example hooks, with the company name filled in, and the angle', () => {
  const examples = 'Subject: the Friday-night Workday surprise\nThe worst problems surface on a Friday afternoon. Has {company} ever had one of those?';
  const p = buildHookPrompt(company, contact, plain, { style: GENERAL_STYLES[0], examples });
  assert.match(p, /Style references from the sender\. Match the energy and structure, never the wording:/);
  assert.match(p, /Has Acme ever had one of those\?/); assert.ok(!p.includes('{company}'));
  assert.match(p, /Angle for this email: The bad moment\./);
  assert.ok(!buildHookPrompt(company, contact, plain).includes('Style references'), 'no references when there are none');
});

test('the hooks the sender likes pass every rule, so the validator allows their style', () => {
  const ctxA = { fact: 'Acme runs Workday.', companyName: 'Acme' };
  const friday = parseHookDraft(JSON.stringify({ subject: 'the Friday-night Workday surprise', body: 'The worst Workday release problems tend to surface on a Friday afternoon, when payroll or approvals suddenly behave differently. Has Acme ever had one of those?' }), ctxA, { requireQuestion: true });
  assert.equal(countSentences(friday.body), 2);
  const opinion = parseHookDraft(JSON.stringify({ subject: 'unpopular opinion about Workday release notes', body: 'My take is that Workday release notes tell you what changed, not what it will break. Am I wrong, or does your team read them the same way?' }), ctxA, { requireQuestion: true });
  assert.equal(countSentences(opinion.body), 2);
});

test('similarity: the same words score high, different emails score low, and nothing divides by zero', () => {
  const a = { subject: 'who signs off?', body: 'Who signs off that an update did not break anything?' };
  assert.equal(similarity(a, a), 1);
  assert.ok(similarity(a, { subject: CANNED.bet[0], body: CANNED.bet[1] }) < 0.2);
  assert.equal(similarity({ subject: '', body: '' }, a), 0);
});

test('your two example hooks are the defaults on the customization page and reach the prompt, and older saved settings pick them up', () => {
  assert.match(defaultSettings.hook_examples, /Subject: the Friday-night Workday surprise/);
  assert.match(defaultSettings.hook_examples, /Subject: unpopular opinion about Workday release notes/);
  // A settings row saved before this field existed still loads, with the defaults filled in.
  const older = resolveSettings({ sign_off: 'Pat' });
  assert.equal(older.error, undefined); assert.equal(older.settings.hook_examples, defaultSettings.hook_examples);
  const p = buildHookPrompt(company, contact, plain, { style: GENERAL_STYLES[1], examples: older.settings.hook_examples });
  assert.match(p, /unpopular opinion about Workday release notes/);
  assert.match(p, /Has Acme ever had one of those\?/, 'the {company} placeholder becomes the real company name');
  assert.equal(resolveSettings({ hook_examples: 'x'.repeat(5000) }).error !== undefined, true, 'a runaway value is rejected, not stored');
});
