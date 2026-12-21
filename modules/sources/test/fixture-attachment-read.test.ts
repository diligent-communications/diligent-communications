// The disposable attachment fixture, through the Host's own composition of
// parts and the ordinary operation door. One bound agent may read one exact
// original, at one part and revision, until it expires; every other call is
// refused, and nothing of a file is returned when the source or the access
// changed before it landed. The synthetic mailbox and file are invented, and
// the provider is the inert pretend Gmail: nothing is sent anywhere.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { bytesOfLetters, fileOf, isOperation } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { openAccess } from '../../access/src/access.ts';
import type { Credentials } from '../../access/src/access.ts';
import { partsWork } from '../../host/src/parts.ts';
import { madeUp } from '../../host/test/helpers/local-install.ts';
import { toolOf, toolList } from '../../mcp/src/tools.ts';
import { openDoor } from '../../operations/src/door.ts';
import { findOperation, operationList } from '../../operations/src/list.ts';
import type { Store } from '../../store/src/store.ts';
import { fixtureAttachmentReadOperation, fixtureAttachmentReadWork, fixtureScope } from '../src/fixture-attachment-read.ts';
import type { FixtureAttachmentScope } from '../src/fixture-attachment-read.ts';
import { gmailReader } from '../src/reader.ts';
import { noticeWrite } from '../src/sources.ts';
import { mailSetUp, newSub } from './helpers/mail-install.ts';
import type { MailSetup } from './helpers/mail-install.ts';

const readName = fixtureAttachmentReadOperation.name;
const message = 'fixtureoriginal';
const providerId = 'fixture-original';
const otherSource = 'fixtureotheroriginal';
const otherProvider = 'fixture-other-original';
const missingSource = 'fixturemissing';
const textSource = 'fixturetext';
const part = '1';
// Every byte is one a text answer may not carry as it is: NUL, a line feed, a
// carriage return, DEL, and two above ASCII, and 255.
const bytes = Uint8Array.of(0, 1, 2, 10, 13, 127, 128, 255, 20);
const otherBytes = Uint8Array.of(9, 8, 7, 0, 255);
const encoded = Buffer.from(bytes).toString('base64url');
const otherEncoded = Buffer.from(otherBytes).toString('base64url');
const revision = createHash('sha256').update(bytes).digest('hex');
const request = { message, part, revision };
const asAgent = (token: string): Credentials => ({ token, session: null });
const nobody: Credentials = { token: null, session: null };

let it: MailSetup;
let owner: Credentials;
let designated: Credentials;
let peer: Credentials;
let scope: FixtureAttachmentScope;

function localDoor(store: Store, binding: FixtureAttachmentScope | null, setupCode?: string) {
  const access = openAccess({ store, setupCode });
  const connections = it.connectionsOn(store);
  const door = openDoor({
    store, operations: [...operationList, fixtureAttachmentReadOperation],
    work: {
      ...partsWork(store, access, gmailReader(connections), connections),
      ...fixtureAttachmentReadWork(store, connections, binding),
    },
  });
  return { door, access };
}

async function call(name: string, input: unknown, credentials: Credentials, binding: FixtureAttachmentScope | null = scope, store = it.store) {
  const { door, access } = localDoor(store, binding);
  const { caller, seen, standing } = await access.identify(credentials);
  const fields = findOperation(name)?.request_id ? { request_id: crypto.randomUUID(), ...(input as object) } : input;
  return (await door.run(caller, name, fields, seen, standing)).answer;
}

function refused(answer: Answer, result: string) {
  assert.equal(answer.result, result);
  assert.deepEqual(Object.keys(answer).sort(), ['description', 'result']);
  assert.equal(fileOf(answer), undefined);
}

function file(size = bytes.length) {
  return { partId: part, filename: 'fictional.bin', mimeType: 'application/octet-stream', body: { attachmentId: 'fixture-file', size } };
}

// The pretend Gmail's answer for the two invented messages: each holds one
// file, at its own part, with its own bytes.
function serves(_seen: unknown, url: URL) {
  const path = url.pathname;
  const original = path.endsWith(`/messages/${providerId}`);
  const other = path.endsWith(`/messages/${otherProvider}`);
  if (original || other) {
    return { status: 200, body: { id: original ? providerId : otherProvider, payload: { parts: [file(original ? bytes.length : otherBytes.length)] } } };
  }
  if (path.endsWith(`/messages/${providerId}/attachments/fixture-file`)) return { status: 200, body: { data: encoded } };
  if (path.endsWith(`/messages/${otherProvider}/attachments/fixture-file`)) return { status: 200, body: { data: otherEncoded } };
  throw new Error('Unexpected fixture provider request');
}

before(async () => {
  it = await mailSetUp();
  const setupCode = madeUp('setup-code');
  const { door, access } = localDoor(it.store, null, setupCode);
  const signed = await door.run({ kind: 'nobody' }, 'password_set', { code: setupCode, password: madeUp('password') });
  assert.equal(signed.answer.result, 'set');
  assert.ok(signed.session && 'begin' in signed.session);
  owner = { session: signed.session.begin, token: null };
  async function create(name: string) {
    const agent = await call('agent_create', { level: 'prepare', name }, owner, null);
    assert.equal(agent.result, 'created');
    return asAgent(String(agent.token));
  }
  designated = await create('Designated fixture agent');
  peer = await create('Other Prepare fixture agent');
  const { caller } = await access.identify(designated);
  assert.equal(caller.kind, 'agent');
  const account = await it.connect(newSub());
  scope = { agent: caller.id, message, account, provider_id: providerId, part, revision, expires_at: '2099-01-01T00:00:00.000Z' };
  const at = new Date().toISOString();
  const seed = (id: string, provider_id: string, kind: 'mail' | 'text') => noticeWrite({
    id, kind, account, provider_id, thread: null, happened_at: at, noticed_at: at, hints: [], reachable: 'yes',
    outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null,
  });
  assert.equal(await it.store.land([seed(message, providerId, 'mail'), seed(otherSource, otherProvider, 'mail'), seed(textSource, 'fixture-text', 'text')]), 'landed');
});

after(async () => it?.close());

test('the binding is exactly one scope, and the operation is not in the production registry', () => {
  assert.ok(isOperation(fixtureAttachmentReadOperation));
  assert.equal(findOperation(readName), undefined);
  assert.ok(!toolList().some(({ name }) => name === readName));
  assert.deepEqual(toolOf(fixtureAttachmentReadOperation).inputSchema.required, ['message', 'part', 'revision']);
  assert.deepEqual(fixtureScope(scope), scope);
  assert.equal(fixtureScope(null), null);
  assert.equal(fixtureScope({ ...scope, extra: 'no' }), null);
  assert.equal(fixtureScope({ ...scope, revision: revision.toUpperCase() }), null);
  assert.equal(fixtureScope({ ...scope, expires_at: 'not a time' }), null);
  assert.equal(fixtureScope({ ...scope, provider_id: '' }), null);
  assert.equal(fixtureScope({ ...scope, part: 'x'.repeat(201) }), null);
});

test('only the identified fixture agent can request the bound message, part and revision, with exact binary bytes', async () => {
  const before = it.sent();
  refused(await call(readName, request, nobody), 'not_signed_in');
  refused(await call(readName, request, peer), 'not_allowed');
  refused(await call(readName, request, owner), 'not_allowed');
  refused(await call(readName, request, designated, null), 'not_allowed');
  refused(await call(readName, { ...request, agent: scope.agent }, peer), 'invalid_input');
  refused(await call(readName, { ...request, message: otherSource }, designated), 'not_allowed');
  refused(await call(readName, { ...request, part: '2' }, designated), 'not_allowed');
  refused(await call(readName, { ...request, revision: '0'.repeat(64) }, designated), 'stale_revision');
  refused(await call(readName, { ...request, revision: 'not a revision' }, designated), 'invalid_input');
  refused(await call(readName, request, designated, { ...scope, provider_id: 'wrong-binding' }), 'not_allowed');
  refused(await call('attachment_get', { account: scope.account, message: providerId, part }, designated), 'not_allowed');
  assert.equal(it.sent(), before);

  it.gmailBehaves(serves);
  try {
    const answered = await call(readName, request, designated);
    assert.equal(answered.result, 'original');
    assert.deepEqual([answered.encoding, answered.data, answered.size, answered.revision], ['base64url', encoded, bytes.length, revision]);
    assert.deepEqual(bytesOfLetters(String(answered.data)), bytes);
    assert.equal(fileOf(answered), undefined);

    // The same original is the owner's ordinary Source path, and the other
    // message's file is read as itself: the bytes read back are the ones the
    // message named holds, never another's.
    const saved = await call('attachment_get', { account: scope.account, message: providerId, part }, owner);
    assert.equal(saved.result, 'file');
    assert.deepEqual(bytesOfLetters(await new Response(fileOf(saved)!.letters).text()), bytes);
    const other = await call('attachment_get', { account: scope.account, message: otherProvider, part }, owner);
    assert.equal(other.result, 'file');
    assert.deepEqual(bytesOfLetters(await new Response(fileOf(other)!.letters).text()), otherBytes);
  } finally { it.gmailBehaves(() => 'answer'); }
});

test('expired, unbound local content, unsupported content and permissions fail before provider reads', async () => {
  const before = it.sent();
  refused(await call(readName, request, designated, { ...scope, expires_at: '2000-01-01T00:00:00.000Z' }), 'expired');
  refused(await call(readName, { ...request, message: missingSource }, designated, { ...scope, message: missingSource }), 'missing');
  refused(await call(readName, { ...request, message: textSource }, designated, { ...scope, message: textSource }), 'unsupported');
  assert.equal((await call('settings_set', { handover_level: 'reference' }, owner)).result, 'changed');
  try {
    refused(await call(readName, request, designated), 'not_allowed');
  } finally {
    assert.equal((await call('settings_set', { handover_level: 'full' }, owner)).result, 'changed');
  }
  assert.equal((await call('agent_set', { agent: scope.agent, on: false }, owner)).result, 'changed');
  try {
    refused(await call(readName, request, designated), 'switched_off');
  } finally {
    assert.equal((await call('agent_set', { agent: scope.agent, on: true }, owner)).result, 'changed');
  }
  refused(await call(readName, request, asAgent(madeUp('bad-token'))), 'not_signed_in');
  assert.equal(it.sent(), before);
});

test('provider disappearance, refusals, different bytes and oversized or incomplete content release no bytes', async () => {
  const absent = { status: 200, body: { id: providerId, payload: { parts: [] } } };
  const metadata = { status: 200, body: { id: providerId, payload: { parts: [file()] } } };
  const oversized = { status: 200, body: { id: providerId, payload: { parts: [file(4097)] } } };
  const domainDenied = { status: 403, body: { error: { code: 403, errors: [{ reason: 'domainPolicy' }] } } };
  const changed = Buffer.from(bytes.map((byte) => byte ^ 0xff)).toString('base64url');
  try {
    // The message is not there, or is there but names no file: the source
    // is not available, and no bytes are made up from its metadata.
    for (const [answer, expected] of [[{ status: 404 }, 'missing'], [absent, 'missing'], [oversized, 'unsupported'],
      [domainDenied, 'not_allowed'], [{ status: 503 }, 'unavailable']] as const) {
      const start = it.gmail.requests.length;
      it.gmailBehaves(() => answer);
      refused(await call(readName, request, designated), expected);
      const sent = it.gmail.requests.slice(start);
      assert.ok(sent.length > 0);
      assert.ok(sent.every(({ url }) => new URL(url).pathname.endsWith(`/messages/${providerId}`)));
    }

    for (const [data, expected] of [[changed, 'stale_revision'], [encoded.slice(0, -1), 'unavailable']] as const) {
      it.gmailBehaves((_seen, url) => url.pathname.includes('/attachments/')
        ? { status: 200, body: { data } } : metadata);
      refused(await call(readName, request, designated), expected);
    }
  } finally { it.gmailBehaves(() => 'answer'); }
});

test('a source lost after the provider read clashes at the door before the bytes can leave', async () => {
  let retired = false;
  const interposed: Store = { ...it.store, async land(writes) {
    if (!retired && writes.some(({ sql }) => sql.includes('store_guard') && sql.includes('sources_messages'))) {
      assert.equal(await it.store.land([{ sql: "UPDATE sources_messages SET reachable = 'gone' WHERE id = ?", values: [message] }]), 'landed');
      retired = true;
    }
    return it.store.land(writes);
  } };
  it.gmailBehaves((_seen, url) => url.pathname.includes('/attachments/')
    ? { status: 200, body: { data: encoded } }
    : { status: 200, body: { id: providerId, payload: { parts: [file()] } } });
  try {
    refused(await call(readName, request, designated, scope, interposed), 'missing');
    assert.ok(retired);
  } finally { it.gmailBehaves(() => 'answer'); }
});
