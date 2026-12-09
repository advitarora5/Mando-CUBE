import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHookPrompt, cleanFact, composeHookEmail, countSentences, firstNameOf, looksInternal, parseHookDraft, pickHook } from '../src/domain/outreach/hook-draft.ts';

const now = Date.parse('2026-11-19T12:00:00Z');
const company = (over = {}) => ({ name: 'Acme', industry: 'Retail', workday_signal_date: null, why_now: null, ...over });
const contact = (over = {}) => ({ name: 'Jane Doe', title: 'HRIS Director', mutual_connection: null, ...over });
const ctx = { fact: 'Acme runs Workday.', companyName: 'Acme' };
const reply = (subject, body) => JSON.stringify({ subject, body });

test('a recorded connection always wins and is used word for word', () => {
  const hook = pickHook(company({ workday_signal_date: '2026-11-01', why_now: 'Went live recently.' }), contact({ mutual_connection: '  Both know   Sam Lee from Workday Rising  ' }), now);
  assert.deepEqual(hook, { kind: 'connection', fact: 'Both know Sam Lee from Workday Rising' });
});

test('without a connection the hook is a real Workday fact: a recent go-live, then the stored why-now, then just "runs Workday"', () => {
  assert.deepEqual(pickHook(company({ workday_signal_date: '2026-11-01', why_now: 'x' }), contact(), now), { kind: 'workday', fact: 'Acme went live on Workday 18 days ago (2026-11-01).' });
  assert.deepEqual(pickHook(company({ workday_signal_date: '2025-01-01', why_now: 'Hiring for  Workday\nroles.' }), contact(), now), { kind: 'workday', fact: 'Hiring for Workday roles.' });
  assert.equal(pickHook(company({ workday_signal_date: '2027-01-01' }), contact(), now).fact, 'Acme runs Workday.', 'a future date is not a go-live');
  assert.deepEqual(pickHook(company(), contact({ mutual_connection: '   ' }), now), { kind: 'workday', fact: 'Acme runs Workday.' });
});

test('sentences are counted so the three-sentence limit can be enforced', () => {
  assert.equal(countSentences('One. Two? Three!'), 3);
  assert.equal(countSentences('Just one sentence here'), 1);
  assert.equal(countSentences('  One.\n\nTwo.  '), 2);
  assert.equal(countSentences('...'), 0);
});

test('a good hook email passes and is cleaned', () => {
  const out = parseHookDraft(reply('  "quick question about Workday"  ', 'Most Workday teams hide this problem. Is it on your radar at Acme?'), ctx);
  assert.deepEqual(out, { subject: 'quick question about Workday', body: 'Most Workday teams hide this problem. Is it on your radar at Acme?' });
  assert.deepEqual(parseHookDraft('Sure!\n' + reply('a thing', 'Short one.'), ctx), { subject: 'a thing', body: 'Short one.' }, 'tolerates text around the JSON');
});

test('more than three sentences, or too many words, is rejected', () => {
  assert.throws(() => parseHookDraft(reply('hi there', 'One. Two. Three. Four.'), ctx), /4 sentences; the limit is 3/);
  assert.throws(() => parseHookDraft(reply('hi there', 'word '.repeat(60).trim() + '.'), ctx), /60 words; the limit is 55/);
  assert.doesNotThrow(() => parseHookDraft(reply('hi there', 'One. Two? Three.'), ctx));
});

test('the sender is never named, in the subject or the body', () => {
  assert.throws(() => parseHookDraft(reply('hi there', 'We at Mando can help.'), ctx), /names the sender's company/);
  assert.throws(() => parseHookDraft(reply('MANDO question', 'Short.'), ctx), /names the sender's company/);
});

test('subjects that fake a reply thread, shout or exclaim are rejected', () => {
  assert.throws(() => parseHookDraft(reply('Re: our chat', 'Short.'), ctx), /fakes a reply thread/);
  assert.throws(() => parseHookDraft(reply('fwd: this', 'Short.'), ctx), /fakes a reply thread/);
  assert.equal(parseHookDraft(reply('you will not believe this', 'Short.'), ctx).subject, 'you will not believe this', 'curiosity wording is fine as long as it is true');
  assert.throws(() => parseHookDraft(reply('one two three four five six seven', 'Short.'), ctx), /7 words; the limit is 6/);
  assert.throws(() => parseHookDraft(reply('open now!', 'Short.'), ctx), /exclamation mark/);
  assert.throws(() => parseHookDraft(reply('THIS IS URGENT NOW', 'Short.'), ctx), /all capitals/);
});

test('pretending to know the reader or a past conversation is rejected', () => {
  for (const body of ['Following up on our call.', 'Great speaking with you last week.', 'As we discussed, it matters.', 'We spoke about this before.']) {
    assert.throws(() => parseHookDraft(reply('hi there', body), ctx), /pretends a prior conversation/, body);
  }
});

test('numbers that are not in the facts are rejected, numbers that are in the facts are allowed', () => {
  assert.throws(() => parseHookDraft(reply('hi there', 'Teams like yours lose 40% of their time. Sound familiar?'), ctx), /not in the facts \(40\)/);
  const withFact = { fact: 'Acme went live on Workday 18 days ago (2026-11-01).', companyName: 'Acme' };
  assert.doesNotThrow(() => parseHookDraft(reply('18 days in', 'You went live 18 days ago. How is it going?'), withFact));
});

test('a reply that is not usable JSON is reported', () => {
  assert.throws(() => parseHookDraft('no json here', ctx), /did not return a subject and body/);
  assert.throws(() => parseHookDraft(reply('', 'body'), ctx), /did not return a subject and body/);
});

test('the email is composed with a greeting, the body and the sign-off', () => {
  assert.equal(composeHookEmail({ firstName: 'Jane', body: 'Short one. Question?', signOff: 'Adi' }), 'Hi Jane,\n\nShort one. Question?\n\nAdi');
});

test('the prompt carries the facts and the rules, and says which kind of hook it is', () => {
  const connection = buildHookPrompt(company(), contact(), { kind: 'connection', fact: 'Both know Sam Lee.' });
  assert.match(connection, /Jane Doe, HRIS Director/); assert.match(connection, /recorded connection between the reader and our team\): Both know Sam Lee\./);
  assert.match(connection, /at most 3 sentences/); assert.match(connection, /Do not name any company or product you represent/); assert.match(connection, /Never invent a connection/);
  const workday = buildHookPrompt(company(), contact(), { kind: 'workday', fact: 'Acme runs Workday.' });
  assert.match(workday, /a fact about their Workday situation\): Acme runs Workday\./);
});

test('greetings drop titles and use the given name for family-name-first Vietnamese names', () => {
  assert.equal(firstNameOf('Jane Doe'), 'Jane');
  assert.equal(firstNameOf('Dr. Mohd Syukri Ahmad Sudari'), 'Mohd');
  assert.equal(firstNameOf('Prof Anna Lee'), 'Anna');
  assert.equal(firstNameOf('Nguyen Thi Thanh Huong'), 'Huong');
  assert.equal(firstNameOf('Tran Minh Anh'), 'Anh');
  assert.equal(firstNameOf('Le Roy'), 'Le', 'two-part names are left alone');
  assert.equal(firstNameOf('Jacqueline van Gerwen'), 'Jacqueline');
  assert.equal(firstNameOf('  Madonna  '), 'Madonna');
  assert.equal(firstNameOf('Dr.'), 'there');
  assert.equal(firstNameOf(''), 'there');
});

test('stored text that reads like internal research notes is never used as a fact', () => {
  const internal = [
    'Confirmed ongoing Workday operation supports an operational testing opportunity; a recent urgent milestone is unconfirmed. A current Mando purchasing commitment and warm introduction remain unconfirmed. Next action: Confirm the contact.',
    'Assessment reviewed October 12, 2026 under the settled team rubric: Authority 25/25, Reachability 10/25; total 66/100, displayed tier Maybe.',
    'Apollo supports a verified non-catch-all named work email.',
    'Authority is strong but evidence is thin.',
  ];
  for (const text of internal) {
    assert.equal(looksInternal(text), true, text.slice(0, 40));
    assert.deepEqual(pickHook(company({ why_now: text }), contact(), now), { kind: 'workday', fact: 'Acme runs Workday.' }, 'falls back to the plain fact');
  }
  for (const text of ['Went live on Workday in August and is hiring two Workday analysts.', 'Hiring for Workday roles.', 'The HRIS team is rolling out Workday Recruiting.']) {
    assert.equal(looksInternal(text), false, text);
    assert.equal(pickHook(company({ why_now: text }), contact(), now).fact, text);
  }
});

test('the usable sentence is pulled out of research notes, and the notes themselves are dropped', () => {
  const tail = ' Confirm the accountable owner, current professional route and buying constraints.';
  assert.equal(cleanFact('Johnson Electric reported ongoing Workday expansion in December2025.' + tail), 'Johnson Electric reported ongoing Workday expansion in December 2025.');
  assert.equal(cleanFact('WSU launched Workday Accounting Center in April2026, supporting an expansion testing opportunity.' + tail), 'WSU launched Workday Accounting Center in April 2026.');
  assert.equal(cleanFact('GEA Group operates Workday, supporting ongoing release testing; no recent trigger is established.' + tail), 'GEA Group operates Workday.');
  assert.equal(cleanFact('Confirmed ongoing Workday operation supports an operational testing opportunity. A current Mando purchasing commitment remains unconfirmed.'), null);
  assert.equal(cleanFact('Next action: confirm the contact.'), null);
  assert.equal(cleanFact(''), null);
  assert.equal(pickHook(company({ name: 'WSU', why_now: 'WSU launched Workday Accounting Center in April2026, supporting an expansion testing opportunity.' + tail }), contact(), now).fact, 'WSU launched Workday Accounting Center in April 2026.');
  assert.equal(pickHook(company({ why_now: 'Next action: confirm the contact.' }), contact(), now).fact, 'Acme runs Workday.');
  for (const text of ['Confirm the accountable owner, current professional route and buying constraints.', 'no recent trigger is established', 'testing opportunity', 'warm introduction remains open']) assert.equal(looksInternal(text), true, text);
});

test('only a clean first sentence about Workday counts; revenue, review results, job-posting deadlines and garbled text do not', () => {
  const tail = ' Confirm the accountable owner.';
  for (const text of [
    'Latest qualification review 2026-10-14T01:27:52Z: Maybe.' + tail,
    'revenue USD1,445.306m versus USD1,252.608m.' + tail,
    'Employer Workday team vacancy has June1,2026 application deadline.' + tail,
    'Employer-authored archived posting WD222822 gives June 11-July 20, 2026 dates and Workday recruiting requirement.',
    'Dated August21,2026 CEO interview describes Workday rollout scheduled for lateSeptember.',
  ]) assert.equal(cleanFact(text), null, text.slice(0, 50));
  // Not first: a usable sentence that comes after revenue notes is not pulled forward.
  assert.equal(cleanFact('revenue USD1m versus USD2m. Johnson Electric reported ongoing Workday expansion in December2025.'), null);
  for (const text of ['Latest qualification review 2026-10-14T01:27:52Z: Maybe.', 'revenue EUR19,503m versus EUR17,763m.']) assert.equal(pickHook(company({ why_now: text }), contact(), now).fact, 'Acme runs Workday.');
});
