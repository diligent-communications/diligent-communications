import { openAccess } from '../../access/src/access.ts';
import { googleCalendar, googleCalendarClient } from '../../connections/src/calendar.ts';
import { openConnections } from '../../connections/src/connections.ts';
import type { Connections } from '../../connections/src/connections.ts';
import { githubIssues } from '../../connections/src/github.ts';
import type { GitHubIssueBindings, GitHubIssues } from '../../connections/src/github.ts';
import { googleContacts, noContactsPage } from '../../connections/src/google-contacts.ts';
import type { ContactsPage } from '../../connections/src/google-contacts.ts';
import { googleSignIn, noGoogleYet } from '../../connections/src/google.ts';
import type { Google } from '../../connections/src/google.ts';
import { readKey } from '../../connections/src/seal.ts';
import { AGENT_CONNECTION_PATH } from '../../mcp/src/address.ts';
import { answerAgent } from '../../mcp/src/connection.ts';
import { toolsCalledIn } from '../../mcp/src/tools.ts';
import { openDoor, refusal } from '../../operations/src/door.ts';
import type { Ran } from '../../operations/src/door.ts';
import { operationList } from '../../operations/src/list.ts';
import { scheduledMailCheck } from '../../sources/src/mail-check.ts';
import { pruneCalls } from '../../sources/src/call-add.ts';
import { prunePreparedReplies } from '../../effects/src/prepared.ts';
import { eraseAllRecovery, eraseRecoveryForMailbox, RECOVERY_UNAVAILABLE, replyRecovery, replyRecoveryOperations } from '../../effects/src/reply-recovery.ts';
import { productionSmsFor } from '../../effects/src/sms-host.ts';
import type { LocalSms } from '../../effects/src/sms-preview.ts';
import { sweepTextActions } from '../../effects/src/text-actions.ts';
import { gmailReader } from '../../sources/src/reader.ts';
import type { CallReader } from '../../sources/src/reader.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { FILE_FRAME_TYPE, fileFrameEnd, fileOf } from '../../../contracts/operation.ts';
import type { Answer, FileLetters, Operation, Work, Write } from '../../../contracts/operation.ts';
import { isRecord } from '../../../contracts/record-fields.ts';
import type { Reader } from '../../../contracts/source-message.ts';
import { OPERATION_PATH, RETURN_PATH, SESSION_COOKIE, THIS_PC } from './addresses.ts';
import { BODY_LIMIT, readBody } from './body.ts';
import { LOCAL_SMS_INSPECT, LOCAL_SMS_REPLACE, SMS_INSPECT, SMS_REPLACE, localSmsOperations, localSmsReplacementSession, localSmsWork, smsCustodyOperations } from './local-sms.ts';
import { PART_TABLES, noCalendarFor, partsKeptChecks, partsWork } from './parts.ts';
import type { CalendarFor } from './parts.ts';
import { trialTallies } from './trial-tallies.ts';

// The session cookie outlives the session's own idle limit, which access
// keeps. 400 days is the longest a browser keeps a cookie.
const COOKIE_SECONDS = 400 * 86_400;
const VIEW_SESSION_HEADER = 'x-diligent-view-session';
const SMS_VIEW_READS = new Set(['whoami', 'matter_get', 'text_thread', 'call_get', 'call_list',
  'text_send_preview', 'text_send_status', 'text_send_origin', 'text_send_attempt_status']);
type SmsFor = (store: Awaited<ReturnType<typeof openStore>>, env: Env) => LocalSms | undefined | Promise<LocalSms | undefined>;

async function smsViewSession(session: string): Promise<string> {
  const bytes = new TextEncoder().encode(`diligent-sms-view:${session}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const TOO_LARGE = `The body must be at most ${BODY_LIMIT.toLocaleString('en-US')} bytes.`;

function json(status: number, answer: Answer, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(answer), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

// The token a request presents, an agent's or a capture device's, or null
// when it presents none. A request that carries an `Authorization` header at
// all presents a token and is judged by that header alone: `Bearer` in any
// case, then one token. A header that cannot be read that way presents a
// token no install made, so the request is never judged by a session cookie
// it also carries.
const NO_SUCH_TOKEN = '';

function bearer(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (header === null) {
    return null;
  }
  return /^Bearer ([^\s]+)$/i.exec(header)?.[1] ?? NO_SUCH_TOKEN;
}

function sessionCookie(request: Request): string | null {
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, ...value] = pair.trim().split('=');
    if (name === SESSION_COOKIE) {
      return value.join('=');
    }
  }
  return null;
}

// The cookie that begins or ends a session on the calling device. It is
// hidden from page scripts, never sent with a request another site started,
// and sent only over HTTPS except on the PC's own address.
function cookieHeader(session: NonNullable<Ran['session']>, url: URL): string {
  const value = 'begin' in session ? session.begin : '';
  const age = 'begin' in session ? COOKIE_SECONDS : 0;
  const secure = THIS_PC.includes(url.hostname) ? '' : '; Secure';
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${secure}`;
}

// A browser says where a request started. A request another site started is
// refused before anything else looks at it. A caller that is not a browser,
// such as the command line or an agent, sends neither header.
function fromAnotherSite(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  return (origin !== null && origin !== url.origin) || (site !== null && site !== 'same-origin' && site !== 'none');
}

async function readInput(request: Request): Promise<unknown> {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return undefined;
  }
  const text = await readBody(request);
  if (text === null) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The results Google's return can come to. The screen is sent on with one of
// these names, and with no other words.
const RETURNS = new Set(['connected', 'refused', 'invalid_input']);

// Whether a request is Google's return: this path, by GET.
const CONTACTS_RETURN = `${RETURN_PATH}/contacts`;

function isGoogleReturn(request: Request, url: URL): boolean {
  return (url.pathname === RETURN_PATH || url.pathname === CONTACTS_RETURN) && request.method === 'GET';
}

// How every return ends, whatever it came to: the browser is sent on to the
// screen's list of accounts with a name from a fixed set, which takes the
// code out of the address bar.
function returned(result: string, contacts: boolean): Response {
  const location = contacts
    ? `/#/settings?part=people&contacts=${result === 'contacts_connected' ? 'connected' : result === 'refused' ? 'refused' : 'unavailable'}`
    : `/#/accounts?returned=${RETURNS.has(result) ? result : 'unavailable'}`;
  return new Response(null, {
    status: 303,
    headers: {
      location,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

type InstallEnv = Env & GitHubIssueBindings;
type GitHubFor = (env: GitHubIssueBindings) => GitHubIssues | null;
type ContactsFor = (connections: Connections, key: CryptoKey | null) => ContactsPage;

// An operation a test entry adds beside the shared catalog, and the work
// behind it. The running program adds none: no setting, variable, header or
// input can. What a test entry adds is served by the same door, on the
// operation address and on the agent connection alike.
export type AddedOperations = {
  operations: readonly Operation[];
  work: (store: Store, connections: Connections, env: InstallEnv) => Readonly<Record<string, Work>>;
};

const recoveryInputs = {
  mail_send: {
    recovery_words: { kind: 'text', min: 0, max: 40_000, lines: 'many', keep_space: true, required: false, meaning: 'Newer unsent reply words.' },
    recovery_patch: { kind: 'text', max: 40_000, required: false, meaning: 'Separable edits to the checked quote.' },
    recovery_quote: { kind: 'choice', choices: ['omitted'], required: false, meaning: 'Edited quote could not be separated reliably.' },
  },
  draft_save: {
    recovery_receipt: { kind: 'text', max: 100, required: false, meaning: 'The receipt of the sent reply with kept edits.' },
  },
} as const satisfies Record<string, Operation['input']>;

function withReplyRecovery(operation: Operation): Operation {
  if (operation.name !== 'mail_send' && operation.name !== 'draft_save') return operation;
  return { ...operation, input: { ...operation.input, ...recoveryInputs[operation.name] },
    ...(operation.name === 'draft_save' ? { results: { ...operation.results, recovery_unavailable: RECOVERY_UNAVAILABLE },
      not_kept: [...(operation.not_kept ?? []), 'recovery_unavailable'] } : {}) };
}

const screenReplyOperations = [...operationList.map(withReplyRecovery), ...replyRecoveryOperations];

async function answer(request: Request, env: InstallEnv, ctx: ExecutionContext, readerFor: ReaderFor, google: Google, calendarFor: CalendarFor, githubFor: GitHubFor, smsFor: SmsFor, recoveryClock: string | undefined, contactsFor: ContactsFor, seeOperation: (name: string) => void, seeSentMessageId?: (agrees: boolean) => void, added?: AddedOperations): Promise<Response> {
  const addedOperations = added?.operations ?? [];
  const url = new URL(request.url);
  const isAgentConnection = url.pathname === AGENT_CONNECTION_PATH;
  // Google's return is a page Google's own site sends the browser to, so it
  // is the one address another site may start a request to: this path, by
  // GET, and nothing else. What proves it is the one-time value it carries.
  const isReturn = isGoogleReturn(request, url);
  const contactsReturn = isReturn && url.pathname === CONTACTS_RETURN;
  if (!isAgentConnection && !isReturn && !url.pathname.startsWith(OPERATION_PATH)) {
    return new Response('Not found.\n', { status: 404 });
  }
  const name = url.pathname.slice(OPERATION_PATH.length);
  if (isReturn) seeOperation('account_connect_finish');
  else if (!isAgentConnection) seeOperation(name);
  if (!isReturn && fromAnotherSite(request, url)) {
    return json(403, refusal('not_allowed', 'The request came from another site.'));
  }
  // A return that carries Google's `error` is refused before storage is
  // opened and before anything is sent to Google, whatever else it carries.
  if (isReturn && url.searchParams.has('error')) {
    return returned('refused', contactsReturn);
  }

  const store = await openStore(env.DB, PART_TABLES);
  const access = openAccess({ store, setupCode: env.SETUP_CODE, ownerReset: eraseAllRecovery });
  const key = await readKey(env.SIGN_IN_KEY);
  const connections = openConnections({ store, key, google, returnTo: `${url.origin}${RETURN_PATH}`,
    onDisconnect: eraseRecoveryForMailbox, sessionStanding: access.sessionStanding, contactsReturn });
  const sms = await smsFor(store, env);
  const localSms = sms?.localSimulation === true;
  const viewSession = request.headers.get(VIEW_SESSION_HEADER);
  const doorFor = (automaticDirectFeeder?: string, ownerViewGuard?: Write, ownerBrowser = false) => openDoor({
    store,
    ...(ownerBrowser || sms !== undefined || added !== undefined ? {
      operations: [
        ...(ownerBrowser ? screenReplyOperations : operationList),
        ...addedOperations,
        ...(sms === undefined ? [] : smsCustodyOperations),
        ...(localSms ? localSmsOperations : []),
      ],
    } : {}),
    work: {
      ...partsWork(store, access, readerFor(connections), connections, seeSentMessageId, calendarFor(connections), githubFor(env), automaticDirectFeeder, sms, recoveryClock, contactsFor(connections, key)),
      ...(added === undefined ? {} : added.work(store, connections, env)),
      ...(ownerBrowser ? replyRecovery(store, recoveryClock).work : {}),
      ...(sms === undefined ? {} : localSmsWork(store, sms,
        viewSession, { inspect: SMS_INSPECT, replace: SMS_REPLACE })),
      ...(localSms ? localSmsWork(store, sms!, viewSession) : {}),
    },
    ownerViewGuard,
    keptChecks: partsKeptChecks(store),
  });

  if (isReturn) {
    // The return carries no session: the session cookie is never sent with a
    // request another site started.
    const input: Record<string, string> = {};
    for (const name of ['state', 'code']) {
      const value = url.searchParams.get(name);
      if (value !== null) {
        input[name] = value;
      }
    }
    return returned((await doorFor().run({ kind: 'nobody' }, 'account_connect_finish', input)).answer.result, contactsReturn);
  }

  if (isAgentConnection) {
    // The agent connection accepts agent sign-ins only, and a request without
    // one is refused before the protocol handler reads it. A capture device's
    // token is no sign-in here: what access noted of it is dropped, so a
    // request here is never the device's first call.
    const { caller, seen, standing } = await access.identify({ session: null, token: bearer(request) });
    if (caller.kind !== 'agent') {
      return json(401, refusal('not_signed_in', 'The agent connection needs an agent sign-in on every request.'), {
        'www-authenticate': 'Bearer',
      });
    }
    // The body is read here, once, up to the one size limit, for every agent.
    // So a call a working agent could make is a call the host can read.
    const body = request.method === 'POST' ? await readBody(request) : '';
    // Every request from an agent that is switched off is refused too, the
    // handshake and the tool list included. An agent is often switched off
    // because its token may have leaked, so nothing that token sends reaches
    // the handler. The host reads the tool calls the request makes, and the
    // door refuses them as it refuses the same calls on the operation
    // address: each one that would change something leaves one line.
    const door = doorFor();
    if (!caller.on) {
      const names = body === null ? [] : toolsCalledIn(body);
      names.forEach(seeOperation);
      return json(403, await door.refuseSwitchedOff(caller, names, seen));
    }
    if (body === null) {
      return json(400, refusal('invalid_input', TOO_LARGE));
    }
    // The handler is handed the body that was read, and nothing longer.
    let read = request;
    if (request.method === 'POST') {
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      headers.delete('transfer-encoding');
      read = new Request(request.url, { method: 'POST', headers, body });
    }
    // What access noted of the agent being seen lands once, with the first call.
    const call = door.calls(caller, seen, standing);
    return answerAgent(read, env, ctx, async (name, input) => {
      seeOperation(name);
      return (await call(name, input)).answer;
    }, [...operationList, ...addedOperations]);
  }

  // Every operation is a POST to its own address, a read included, so no
  // operation can be called by following a link.
  if (request.method !== 'POST') {
    return json(405, refusal('invalid_input', 'An operation is called with POST.'), { allow: 'POST' });
  }
  const input = await readInput(request);
  if (input === undefined) {
    return json(400, refusal('invalid_input', `The input must be JSON, sent as application/json. ${TOO_LARGE}`));
  }
  const { caller, seen, standing, deviceKind } = await access.identify({ session: sessionCookie(request), token: bearer(request) });
  const localSmsOperation = name === LOCAL_SMS_INSPECT || name === LOCAL_SMS_REPLACE;
  const custodyOperation = localSmsOperation || name === SMS_INSPECT || name === SMS_REPLACE;
  if (custodyOperation && (sms === undefined || (localSmsOperation && !localSms) ||
      caller.kind !== 'you' || viewSession === null || viewSession === 'read')) {
    return json(200, refusal('not_allowed'));
  }
  if ((name === LOCAL_SMS_REPLACE || name === SMS_REPLACE) && !localSmsReplacementSession(input, viewSession)) {
    return json(200, refusal('not_allowed', 'This replacement belongs to another editor session.'));
  }
  if (sms !== undefined && name === 'text_send' && isRecord(input) && Object.hasOwn(input, 'replaces')) {
    return json(200, refusal('not_allowed', 'A replacement requires the confirmed editor record.'));
  }
  if (sms !== undefined && name === 'text_send' && viewSession === 'read') {
    return json(200, refusal('not_allowed', 'A browser reply needs its current editor session.'));
  }
  const bind = sms !== undefined && viewSession !== null && (SMS_VIEW_READS.has(name) || custodyOperation || name === 'text_send');
  const bound = bind && caller.kind === 'you' ? await smsViewSession(caller.session) : null;
  if (bind && bound === null) return json(200, refusal(caller.kind === 'nobody' ? 'not_signed_in' : 'not_allowed'));
  if (bound !== null && viewSession !== 'read' && viewSession !== bound) {
    return json(200, { result: 'session_changed', description: 'This request belongs to the earlier sign-in.' });
  }
  const ownerViewGuard = bound !== null && caller.kind === 'you' ? access.captureHealth.sessionHolds(caller.session) : undefined;
  // Only the paired feeder can attest to how its own attempt began. Keep
  // the marker in this request's Calls writer, outside operation input.
  const automaticDirectFeeder =
    (name === 'call_add' || name === 'call_words_add') &&
    caller.kind === 'device' && deviceKind === 'feeder' && caller.on && caller.doors.calls &&
    request.headers.get('Diligent-Capture-Origin') === 'automatic-direct'
      ? caller.id : undefined;
  const privateReply = replyRecoveryOperations.some((operation) => operation.name === name) ||
    (name === 'draft_save' && isRecord(input) && input.inspect_reply === 'recover') ||
    ((name === 'mail_send' || name === 'draft_save') && isRecord(input) &&
      Object.keys(recoveryInputs[name]).some((field) => Object.hasOwn(input, field)));
  if (privateReply && (caller.kind !== 'you' || request.headers.get('sec-fetch-site') !== 'same-origin')) {
    return json(200, refusal(caller.kind === 'nobody' ? 'not_signed_in' : 'not_allowed'));
  }
  const privateReplyGuard = privateReply && caller.kind === 'you' ? access.captureHealth.sessionHolds(caller.session) : ownerViewGuard;
  const ran = await doorFor(automaticDirectFeeder, privateReplyGuard, privateReply).run(caller, name, input, seen, standing);
  const file = fileOf(ran.answer);
  if (file !== undefined) {
    return fileFrame(ran.answer, file);
  }
  const headers: Record<string, string> = ran.session === undefined ? {} : { 'set-cookie': cookieHeader(ran.session, url) };
  if (localSms && caller.kind === 'you') headers['x-diligent-local-sms'] = 'simulated';
  if (bound !== null) headers[VIEW_SESSION_HEADER] = bound;
  return json(200, ran.answer, headers);
}

// A file answered as a file frame (contracts, Operation): its letters as they
// come, then, only once they have all come and their source has read as
// complete, a line break and the answer. The whole length is declared, so a
// frame that stops short, because the source failed after its last letter or
// at any point before, is a broken answer the caller can tell from a whole
// one. Nothing of the file is kept or logged here: each chunk is handed on
// as it comes, and a caller that goes away lets the source go. The answer
// is sent as text that is never shown or run, and is saved by the page that
// asked for it, never opened as a page.
function fileFrame(answer: Answer, file: FileLetters): Response {
  const end = fileFrameEnd(answer);
  // The end is added only when the letters close as complete: a source that
  // fails errors the frame instead, and a caller that goes away cancels the
  // source through the pipe.
  const frame = file.letters.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush(stream) {
        stream.enqueue(end);
      },
    }),
  );
  return new Response(frame.pipeThrough(new FixedLengthStream(file.length + end.byteLength)), {
    status: 200,
    headers: {
      'content-type': FILE_FRAME_TYPE,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-disposition': 'attachment',
      'referrer-policy': 'no-referrer',
    },
  });
}

// What makes the reader for one request, from that request's connections:
// one reader, or the reader of one call, whose passes share its budget.
export type ReaderFor = (connections: Connections) => Reader | CallReader;

// The program, built around what makes the reader of a message's words at its
// source for each request, and the way it reaches Google, its sign-in and its
// mail. Which reader and which Google a running install has is decided here in
// code, by the entry file its settings name, and by nothing an install can be
// given: no setting, variable or header chooses them. An entry that names no
// Google has none, and one that names no calendar has none: no account, so no
// calendar write.
export function program(readerFor: ReaderFor, google: Google = noGoogleYet, calendarFor: CalendarFor = noCalendarFor, githubFor: GitHubFor = () => null, smsFor: SmsFor = productionSmsFor, recoveryClock?: string, contactsFor: ContactsFor = () => noContactsPage, added?: AddedOperations): ExportedHandler<InstallEnv> {
  return {
    async fetch(request, env, ctx): Promise<Response> {
      // Cloudflare attaches the full request address to custom log rows.
      const log = !request.url.split('#', 1)[0]!.includes('?');
      const tally = trialTallies('request');
      const finish = () => {
        if (log) console.log(tally.line());
      };
      let streaming = false;
      try {
        const response = await answer(request, env, ctx, readerFor, google.observe?.(tally.google) ?? google, calendarFor, githubFor, smsFor, recoveryClock, contactsFor, tally.operation, log ? tally.sentMessageId : undefined, added);
        // The agent connection can send its headers before its tool finishes.
        if (log && response.body !== null && response.headers.get('content-type')?.includes('text/event-stream')) {
          const { writable, readable } = new TransformStream<Uint8Array, Uint8Array>();
          const streamed = new Response(readable, response);
          ctx.waitUntil(response.body.pipeTo(writable).then(finish, finish));
          streaming = true;
          return streamed;
        }
        return response;
      } catch {
        // The failure's details could hold what was sent.
        // Google's return that fails still ends the way every return does.
        const url = new URL(request.url);
        if (isGoogleReturn(request, url)) {
          return returned('unavailable', url.pathname === CONTACTS_RETURN);
        }
        return json(503, refusal('unavailable'));
      } finally {
        if (!streaming) finish();
      }
    },
    // The schedule: the settings file wakes the program every five minutes.
    // It hands the mail check the time the run was scheduled for, and decides
    // nothing itself. The check is Diligent's own work, so no caller is made,
    // nothing goes through the door.
    async scheduled(controller, env): Promise<void> {
      const tally = trialTallies('schedule');
      try {
        const store = await openStore(env.DB, PART_TABLES);
        await prunePreparedReplies(store, new Date(controller.scheduledTime));
        await sweepTextActions(store, new Date(controller.scheduledTime));
        await pruneCalls(store, new Date(controller.scheduledTime));
        await replyRecovery(store, recoveryClock).prune();
        const connections = openConnections({ store, key: await readKey(env.SIGN_IN_KEY), google: google.observe?.(tally.google) ?? google, returnTo: null });
        await scheduledMailCheck(store, connections, new Date(controller.scheduledTime), tally.schedule);
      } catch {
        // The failure's details could hold what was read.
      } finally {
        console.log(tally.line());
      }
    },
  };
}

// The real entry. Its reader reads each message from Gmail through that
// request's connections. It reaches Google, its sign-in and its mail, with the
// runtime's own fetch, and this is the only place that hands it one. Its
// calendar is the owner's primary Google Calendar, through that request's
// calendar grants alone: an account with none, a Gmail-only one included, has
// no calendar. This is the only place that hands the calendar client a way to
// send.
export default program(gmailReader, googleSignIn((request) => fetch(request)),
  (connections) => googleCalendar(connections.calendarGrants(), googleCalendarClient((request) => fetch(request))),
  (env) => githubIssues(env, (request) => fetch(request)),
  undefined, undefined,
  (connections, key) => googleContacts(connections.contactsSignIn, (request) => fetch(request), key),
);
