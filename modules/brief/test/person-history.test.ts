import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import type { Matter } from '../../../contracts/matter.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { Reachable, SourceKind } from '../../../contracts/source-message.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { post } from '../../host/test/helpers/ways.ts';
import { linkWrite } from '../../links/src/links.ts';
import { personWrite } from '../../people/src/people.ts';
import { noticeWrite } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { briefWork, newMatterWrites } from '../src/brief.ts';
import { startBriefInstall } from './helpers/brief-install.ts';
import type { BriefInstall } from './helpers/brief-install.ts';

const person = 'historyperson';
const other = 'historyother';
const empty = 'historyempty';
const done = 'historydone';
const destination = 'historydestination';
const bare = 'historybare';
const missingMatter = 'historymissingmatter';
const mail = 'historymailz';
const gone = 'historymaila';
const call = 'historycall';
const unlinkedMail = 'historyunlinkedmail';
const missing = 'historymissing';
const unavailable = 'historyunavailable';
const account = 'historyaccount';
const at = new Date();
const event = new Date(at.getTime() - 60_000).toISOString();
const secretWords = 'Fixture body contents';
const secretParty = '+1 360 555 0148';
const secretQuote = 'Fixture private quote';
const secretProvider = 'fixture-private-provider';
const secretTitle = 'Fixture matter summary';

let it: BriefInstall;
let store: Store;
let text: string;
let line: string;
let regularCall: string;
let voicemail: string;
let device: Record<string, string>;

function assignment(id: string, matter: string, person: string, fields: Partial<Link> = {}): Link {
  return {
    id, kind: 'person', matter, person, message: null, state: 'active', made_by: 'you', made_at: at.toISOString(),
    accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: null, sender: null, sent_at: null, ...fields,
  };
}

function messageLink(id: string, matter: string, message: string): Link {
  return {
    id, kind: 'message', matter, message, person: null, state: 'active', made_by: 'you', made_at: at.toISOString(),
    accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: secretQuote, sender: secretParty, sent_at: event,
  };
}

function source(id: string, kind: SourceKind, reachable: Reachable, hints: string[] = []) {
  return noticeWrite({
    id, kind, account, reachable, provider_id: `${secretProvider}-${id}`, thread: null, hints,
    happened_at: event, noticed_at: at.toISOString(), outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null,
  });
}

before(async () => {
  it = await startBriefInstall();
  store = await openStore((await it.install.database()) as unknown as D1Database, PART_TABLES);
  const paired = await it.onScreen.call('capture_pair_start', { name: 'Fixture history phone', kind: 'phone' });
  const { answer } = await post(it.install, 'capture_pair_finish', { code: paired.code });
  assert.equal(answer.result, 'paired');
  device = { authorization: `Bearer ${String(answer.token)}` };
  line = String(answer.line);
  const added = await it.onScreen.call('text_add', {
    line, happened_at: event, with: secretParty, sender: secretParty, direction: 'in', via: 'sms',
    words: secretWords, provider_id: secretProvider, thread: 'fixture-private-thread', attachments: 0,
  });
  assert.equal(added.result, 'added');
  text = String(added.message);
  const callFields = { line, happened_at: event, with: secretParty, number: secretParty, direction: 'in', words: secretWords, words_by: 'Fixture transcript' };
  const ordinary = await it.onScreen.call('call_add', { ...callFields, provider_id: 'fixtureordinarycall' });
  const recorded = await it.onScreen.call('call_add', { ...callFields, provider_id: 'fixturevoicemailcall', via: 'voicemail' });
  assert.equal(ordinary.result, 'added');
  assert.equal(recorded.result, 'added');
  regularCall = String(ordinary.message);
  voicemail = String(recorded.message);

  const fixture = await it.onScreen.call('matter_get', { matter: it.brief.matters.permit });
  const base = fixture.matter as Matter;
  const matters = [
    { ...base, id: done, title: 'Fixture resolved matter', state: 'done' },
    { ...base, id: destination, title: 'Fixture destination', state: 'open' },
    { ...base, id: bare, title: 'Fixture without a message', state: 'open' },
  ] as const;
  const links = [
    assignment('historyassign', done, person), assignment('historyshared', done, 'historypeer'),
    assignment('historyassignother', destination, other), assignment('historybarelink', bare, person),
    assignment('historypartiallink', missingMatter, person),
    assignment('historyproposal', destination, person, { state: 'proposed', made_by: 'agent:fixture' }),
    assignment('historyremoved', done, empty, { state: 'removed', removed_by: 'you', removed_at: at.toISOString() }),
    assignment('historyunaccepted', bare, empty, { made_by: 'agent:fixture' }),
    messageLink('historymaillink', done, mail), messageLink('historygonelink', done, gone),
    messageLink('historycalllink', done, call), messageLink('historytextlink', done, text),
    messageLink('historymissinglink', done, missing), messageLink('historyunavailablelink', missingMatter, unavailable),
    messageLink('historyordinarycalllink', done, regularCall), messageLink('historyvoicemaillink', done, voicemail),
  ];
  assert.equal(await store.land([
    ...[person, other, empty, 'historypeer'].map((id) => personWrite({ id, name: 'Fixture history person', confirmed: id === person ? 'no' : 'yes' }, at)),
    ...matters.flatMap((matter) => newMatterWrites({ ...matter, summary: secretTitle }, 'you', at)),
    source(mail, 'mail', 'yes', ['fixture', 'voicemail']), source(gone, 'mail', 'gone'), source(call, 'call', 'yes'),
    source(unavailable, 'mail', 'not_reachable'), source(unlinkedMail, 'mail', 'yes', ['fixture', 'voicemail']),
    ...links.map(linkWrite),
  ]), 'landed');
});

after(async () => {
  await it?.close();
});

type Row = {
  matter: { id: string; title: string | null; state: string | null };
  message: string | null;
  at: string;
  shared: boolean;
  source: { kind: string | null; account: string | null; via?: 'voicemail'; status: string; open: string | null } | null;
};

function rows(answer: Answer): Row[] {
  assert.equal(answer.result, 'listed');
  assert.equal(answer.coverage, 'linked_history');
  return answer.history as Row[];
}

test('HTTP owner, CLI and both MCP forms give the same bounded metadata and retain every source boundary', async () => {
  const before = await it.activity();
  const reply = await it.onScreen.call('person_history', { person });
  assert.deepEqual(await it.atCommandLine.call('person_history', { person }), reply);
  assert.deepEqual(await it.reader.call('person_history', { person }), reply);
  assert.deepEqual(await it.preparer.call('person_history', { person }), reply);
  assert.deepEqual(reply.person, { id: person, confirmed: 'no' });
  assert.deepEqual(Object.keys(reply).sort(), ['coverage', 'description', 'history', 'next', 'person', 'result']);
  const listed = rows(reply);
  const byMessage = new Map(listed.map((row) => [row.message, row]));
  assert.equal(listed.length, 9);
  assert.equal(reply.next, null);
  assert.deepEqual(byMessage.get(mail), {
    matter: { id: done, title: 'Fixture resolved matter', state: 'done' }, message: mail,
    at: event, shared: true, source: { kind: 'mail', account, status: 'check_on_demand', open: 'source_open' },
  });
  assert.deepEqual(byMessage.get(gone)?.source, { kind: 'mail', account, status: 'gone', open: null });
  assert.deepEqual(byMessage.get(call)?.source, { kind: 'call', account, status: 'gone', open: null });
  assert.deepEqual(byMessage.get(regularCall)?.source, { kind: 'call', account: line, status: 'check_on_demand', open: 'source_open' });
  assert.deepEqual(byMessage.get(voicemail)?.source, { kind: 'call', account: line, via: 'voicemail', status: 'check_on_demand', open: 'source_open' });
  assert.equal(byMessage.has(unlinkedMail), false);
  assert.deepEqual(byMessage.get(text)?.source, { kind: 'text', account: line, status: 'check_on_demand', open: 'source_open' });
  assert.deepEqual(byMessage.get(missing)?.source, { kind: null, account: null, status: 'missing', open: null });
  assert.deepEqual(byMessage.get(unavailable), {
    matter: { id: missingMatter, title: null, state: null }, message: unavailable,
    at: event, shared: false, source: { kind: 'mail', account, status: 'not_reachable', open: 'source_open' },
  });
  assert.deepEqual(byMessage.get(null), {
    matter: { id: bare, title: 'Fixture without a message', state: 'open' }, message: null, at: at.toISOString(), shared: false, source: null,
  });
  const encoded = JSON.stringify(reply);
  for (const privateValue of [secretWords, secretParty, secretQuote, secretProvider, secretTitle, 'Fixture history person', 'historypeer', 'fixture-private-thread', 'fixtureordinarycall', 'fixturevoicemailcall', 'Fixture transcript', '"hints"']) {
    assert.ok(!encoded.includes(privateValue), privateValue);
  }
  assert.deepEqual(await it.activity(), before);
  const open = await it.reader.call('source_open', { message: text });
  assert.equal(open.result, 'open_this');
  assert.equal(open.address, `/#/texts/${line}/${text}`);
  assert.equal((await it.reader.call('text_thread', { line, message: text })).result, 'not_allowed');
  for (const message of [regularCall, voicemail]) {
    const opened = await it.reader.call('source_open', { message });
    assert.equal(opened.result, 'open_this');
    assert.equal(opened.address, `/#/calls/${message}?revision=1`);
    assert.equal((await it.reader.call('call_get', { message })).result, 'not_allowed');
  }

  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'reference' })).result, 'changed');
  try {
    const ref = rows(await it.reader.call('person_history', { person }));
    assert.deepEqual(ref.find((row) => row.message === mail)?.source, { kind: 'mail', account, status: 'reference_level', open: null });
    assert.deepEqual(ref.find((row) => row.message === text)?.source, byMessage.get(text)?.source);
    assert.equal((await it.reader.call('source_open', { message: mail })).result, 'reference_level');
    assert.deepEqual(await it.onScreen.call('person_history', { person }), reply);
  } finally {
    assert.equal((await it.onScreen.call('settings_set', { handover_level: 'full' })).result, 'changed');
  }
});

test('cursor scope, empty and unknown people, and access denials are explicit', async () => {
  const callHistory = (input: Record<string, unknown>) => it.onScreen.call('person_history', input);
  const first = await callHistory({ person, size: 2 });
  assert.equal(typeof first.next, 'string');
  assert.deepEqual(await it.reader.call('person_history', { person, size: 2 }), first);
  const all = rows(await callHistory({ person }));
  assert.ok(all.findIndex((row) => row.message === mail) < all.findIndex((row) => row.message === gone));
  const seen = rows(first).slice();
  let cursor = first.next;
  for (let page = 1; page <= 4; page += 1) {
    assert.equal(typeof cursor, 'string');
    const answer = await callHistory({ person, size: 2, page: cursor });
    seen.push(...rows(answer));
    cursor = answer.next;
  }
  assert.deepEqual(seen, all);
  assert.equal(cursor, null);

  for (const input of [
    { person: other, size: 2, page: first.next }, { person, size: 3, page: first.next }, { person, page: first.next },
    { person, size: 2, page: '{}' }, { person, size: 2, page: 'a'.repeat(201) },
    { person, size: 2, page: JSON.stringify([person, 2, '2026-02-30T00:00:00.000Z', 'message:fixture']) },
    { person, size: 2, page: JSON.stringify([person, 2, event, 'other:fixture']) },
    { person: 'not a person id' }, { person, size: 0 }, { person, size: 101 }, { person, size: 1.5 }, { person, size: '2' },
  ]) {
    assert.equal((await callHistory(input)).result, 'invalid_input');
  }
  const unknown = await callHistory({ person: 'historyunknown' });
  assert.equal(unknown.result, 'unknown_person');
  assert.deepEqual(Object.keys(unknown).sort(), ['description', 'result']);
  const noLinks = await callHistory({ person: empty });
  assert.deepEqual(rows(noLinks), []);
  assert.deepEqual(noLinks.person, { id: empty, confirmed: 'yes' });
  for (const [headers, result] of [[{}, 'not_signed_in'], [device, 'not_allowed']] as const) {
    const { answer } = await post(it.install, 'person_history', { person }, headers);
    assert.equal(answer.result, result);
    assert.deepEqual(Object.keys(answer).sort(), ['description', 'result']);
  }
});

test('fresh reads follow moves and removal and enrichment uses a fixed number of batched queries', async () => {
  const count = async (size: number) => {
    const before = store.queries!();
    const outcome = await briefWork(store).person_history!({ caller: { kind: 'you', session: 'fixture' }, input: { person, size }, now: at });
    assert.equal(outcome.writes, undefined);
    assert.equal(outcome.finalCheck, undefined);
    return { queries: store.queries!() - before, returned: rows(outcome.answer).length };
  };
  assert.deepEqual(await count(2), { queries: 5, returned: 2 });
  assert.deepEqual(await count(100), { queries: 5, returned: 9 });

  const history = async (id: string) => rows(await it.reader.call('person_history', { person: id }));
  assert.ok(!(await history(other)).some(({ message }) => message === mail));
  assert.equal((await it.onScreen.call('link_move_message', { link: 'historymaillink', to: destination })).result, 'moved');
  assert.ok(!(await history(person)).some(({ message }) => message === mail));
  assert.deepEqual(await history(other), [{
    matter: { id: destination, title: 'Fixture destination', state: 'open' }, message: mail, at: event,
    shared: false, source: { kind: 'mail', account, status: 'check_on_demand', open: 'source_open' },
  }]);
  assert.equal((await it.onScreen.call('link_remove_person', { link: 'historyassignother' })).result, 'removed');
  assert.deepEqual(await history(other), []);
  assert.ok(!(await history(person)).some(({ message }) => message === mail));
  assert.equal((await it.onScreen.call('link_remove_person', { link: 'historyassign' })).result, 'removed');
  assert.ok((await history(person)).every(({ matter }) => matter.id !== done));
});

test('the default and maximum page sizes bound a bigger history and the last page keeps the same order', async () => {
  const id = 'historymany';
  const matter = 'historymanymatter';
  const messages = Array.from({ length: 102 }, (_, index) => `historyitem${String(index).padStart(3, '0')}`);
  assert.equal(await store.land([
    personWrite({ id, name: 'Fixture long history', confirmed: 'yes' }, at),
    linkWrite(assignment('historymanyassignment', matter, id)),
    ...messages.map((message, index) => linkWrite(messageLink(`historymanylink${index}`, matter, message))),
  ]), 'landed');
  const newestFirst = messages.toReversed();
  const ids = (answer: Answer) => rows(answer).map(({ message }) => message);
  assert.deepEqual(ids(await it.reader.call('person_history', { person: id })), newestFirst.slice(0, 30));
  const largest = await it.reader.call('person_history', { person: id, size: 100 });
  assert.deepEqual(ids(largest), newestFirst.slice(0, 100));
  assert.equal(typeof largest.next, 'string');
  const tail = await it.reader.call('person_history', { person: id, size: 100, page: largest.next });
  assert.deepEqual(ids(tail), newestFirst.slice(100));
  assert.equal(tail.next, null);
});
