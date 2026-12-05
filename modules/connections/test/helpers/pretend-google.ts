// A pretend Google sign-in, for tests and for looking at the screen, with
// the pretend Gmail beside it.
//
// It is a plain function: it never sends a request and never listens. A test
// hands it to the parts it opens in its own process. The test-only entry file
// beside it hands it to the program inside the local runtime, where its "Google
// page" is a path on the install itself and sends the browser back only to
// the install's own return address. Every value it gives out carries a marker
// of its kind, for a test to search the whole install for.
//
// This file is test code: no program code imports it. It imports nothing that
// needs Node.js, because the test-only entry file runs it inside the runtime.
import { googleSignIn } from '../../src/google.ts';
import type { Google, TokenAnswer } from '../../src/google.ts';
import { pretendGmail } from './pretend-gmail.ts';
import type { PretendGmail } from './pretend-gmail.ts';

// The markers each kind of pretend value carries.
export const MARKS = {
  code: 'PRETENDCODEMARK',
  lasting: 'PRETENDLASTINGMARK',
  short: 'PRETENDSHORTMARK',
  idToken: 'PRETENDIDTOKENMARK',
} as const;

// The path of the pretend Google page on a test install.
export const PRETEND_PAGE = '/pretend-google/allow';

export const GMAIL_READ = 'https://www.googleapis.com/auth/gmail.readonly';

// Invented Google accounts, by the lasting IDs the pretend Google gives them.
export const PRETEND_ACCOUNTS = { work: '104729000000000000001', home: '104729000000000000002', shapes: '104729000000000000003', drafts: '104729000000000000004', agentReads: '104729000000000000005' } as const;

// The address the pretend Google gives each pretend account, unless a test
// gives another. All are invented, on domains kept for examples.
export const PRETEND_ADDRESSES: Readonly<Record<string, string>> = {
  [PRETEND_ACCOUNTS.work]: 'office@harbour-joinery.example',
  [PRETEND_ACCOUNTS.home]: 'robin.ashdown@mailbox.example',
  [PRETEND_ACCOUNTS.shapes]: 'yard@thornfield-supply.example',
  [PRETEND_ACCOUNTS.drafts]: 'drafts@example.test',
  [PRETEND_ACCOUNTS.agentReads]: 'mailbox@example.test',
};

// A made-up Google set-up. The secret carries a marker the test chooses.
export function pretendSetup(mark: string): { client_id: string; client_secret: string } {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { client_id: `1234567890-pretend${random}.apps.googleusercontent.com`, client_secret: `pretend-secret-${mark}` };
}

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64url(text: string): string {
  const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function randomPart(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(12)));
}

async function challengeOf(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

// What the pretend Google's code holds: who signed in and their address, for
// which set-up and return address, what was granted, the PKCE challenge, and
// the nonce the start sent.
type Granted = {
  sub: string;
  email: string | null;
  client_id: string;
  redirect_uri: string;
  scope: string;
  challenge: string;
  nonce: string | null;
  // Claims of the ID token a test changes or takes out (with null).
  claims: Record<string, unknown>;
};

// What the person does on the pretend Google page, given the address
// `account_connect_start` returned: sign in as one of the pretend accounts
// and allow (by default everything asked), or decline. A test may have the
// pretend Google give another address or none, another nonce or none, or
// change any other claim of its ID token. It gives the values Google's return
// carries, as a browser would bring them back.
export function pretendAllow(
  address: string,
  choice: { as: string; grant?: string; email?: string | null; nonce?: string | null; claims?: Record<string, unknown> } | 'decline',
): { state: string; code?: string } {
  const values = new URL(address).searchParams;
  const state = values.get('state') ?? '';
  if (choice === 'decline') {
    return { state };
  }
  const granted: Granted = {
    sub: choice.as,
    email: choice.email === undefined ? (PRETEND_ADDRESSES[choice.as] ?? null) : choice.email,
    nonce: choice.nonce === undefined ? values.get('nonce') : choice.nonce,
    client_id: values.get('client_id') ?? '',
    redirect_uri: values.get('redirect_uri') ?? '',
    scope: choice.grant ?? values.get('scope') ?? '',
    challenge: values.get('code_challenge') ?? '',
    claims: choice.claims ?? {},
  };
  const code = `pretend-code.${MARKS.code}.${base64url(new TextEncoder().encode(JSON.stringify(granted)))}.${randomPart()}`;
  return { state, code };
}

// How the pretend Google answers one request to its token address. A test
// may return a promise it settles later, to hold the answer.
// `reject_setup` refuses the set-up, and `{ fields }` answers with exactly those fields.
export type Behaviour = 'answer' | 'reject' | 'reject_setup' | 'not_reachable' | 'redirect' | { fields: Record<string, unknown> };

export type PretendGoogle = Google & {
  // Every form sent to the pretend token address, in order.
  forms: Readonly<Record<string, string>>[];
  // The pretend Gmail its mail requests go to.
  gmail: PretendGmail;
};

// A short-lived sign-in for one pretend account. It names the account, so the
// pretend Gmail knows whose mailbox a request is for.
function shortFor(sub: string): string {
  return `pretend-short.${sub}.${MARKS.short}.${randomPart()}`;
}

// What each lasting sign-in the pretend Google gave was granted, shared by
// every pretend Google as Google is one, so its renewals answer that, as
// Google's do. A lasting sign-in none gave renews as Gmail reading only.
const lastingScopes = new Map<string, string>();

// What a lasting sign-in the pretend Google gave was granted, or null for one
// it did not give: for a test entry that answers one kind of renewal its own way.
export function pretendLastingScope(lasting: string): string | null {
  return lastingScopes.get(lasting) ?? null;
}

// The pretend Google. Its sign-in page is the pretend page on the install the
// return address names. `behave` decides each answer of its token address: by
// default every request is answered. Mail requests go to `gmail`, a pretend
// Gmail of its own unless one is given, through the real Gmail client, which
// waits `waitMs` for each answer (10 seconds unless given).
export function pretendGoogle(
  options: { behave?: (form: Readonly<Record<string, string>>) => Behaviour | Promise<Behaviour>; gmail?: PretendGmail; waitMs?: number } = {},
): PretendGoogle {
  const forms: Readonly<Record<string, string>>[] = [];
  const behave = options.behave ?? (() => 'answer');
  const gmail = options.gmail ?? pretendGmail();
  const mailClient = options.waitMs === undefined ? googleSignIn(gmail.send) : googleSignIn(gmail.send, options.waitMs);

  function idToken(granted: Granted): string {
    const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: 'none' })));
    // A real expiry, an hour from now, as Google gives.
    const claims: Record<string, unknown> = { iss: 'https://accounts.google.com', aud: granted.client_id, sub: granted.sub, exp: Math.floor(Date.now() / 1000) + 3600 };
    if (granted.email !== null && granted.scope.split(' ').includes('email')) {
      claims.email = granted.email;
    }
    if (granted.nonce !== null) {
      claims.nonce = granted.nonce;
    }
    for (const [name, value] of Object.entries(granted.claims)) {
      if (value === null) {
        delete claims[name];
      } else {
        claims[name] = value;
      }
    }
    const payload = base64url(new TextEncoder().encode(JSON.stringify(claims)));
    return `${header}.${payload}.${MARKS.idToken}${randomPart()}`;
  }

  async function answerTo(form: Readonly<Record<string, string>>): Promise<TokenAnswer> {
    if (form.grant_type === 'authorization_code') {
      const [prefix, , encoded] = (form.code ?? '').split('.');
      if (prefix !== 'pretend-code' || encoded === undefined) {
        return { kind: 'rejected' };
      }
      const granted = JSON.parse(fromBase64url(encoded)) as Granted;
      if (granted.client_id !== form.client_id || granted.redirect_uri !== form.redirect_uri || granted.challenge !== (await challengeOf(form.code_verifier ?? ''))) {
        return { kind: 'rejected' };
      }
      const lasting = `pretend-lasting.${granted.sub}.${MARKS.lasting}.${randomPart()}`;
      lastingScopes.set(lasting, granted.scope);
      const fields: Record<string, unknown> = {
        access_token: shortFor(granted.sub),
        expires_in: 3599,
        refresh_token: lasting,
        scope: granted.scope,
        token_type: 'Bearer',
      };
      if (granted.scope.split(' ').includes('openid')) {
        fields.id_token = idToken(granted);
      }
      return { kind: 'answered', fields };
    }
    if (form.grant_type === 'refresh_token' && (form.refresh_token ?? '').startsWith('pretend-lasting.')) {
      const sub = (form.refresh_token ?? '').split('.')[1] ?? '';
      return { kind: 'answered', fields: { access_token: shortFor(sub), expires_in: 3599, scope: lastingScopes.get(form.refresh_token ?? '') ?? GMAIL_READ, token_type: 'Bearer' } };
    }
    return { kind: 'rejected' };
  }

  return {
    forms,
    gmail,
    observe(record) {
      const observed = mailClient.observe!(record);
      return { ...this, mail: observed.mail, batch: observed.batch };
    },
    mail: (bearer, request) => mailClient.mail(bearer, request),
    batch: (bearer, requests) => mailClient.batch(bearer, requests),
    signInPage(values) {
      const back = new URL(values.get('redirect_uri') ?? '');
      const page = new URL(PRETEND_PAGE, back.origin);
      page.search = values.toString();
      return page.href;
    },
    async token(form) {
      forms.push({ ...form });
      const behaviour = await behave(form);
      if (typeof behaviour === 'object') {
        return { kind: 'answered', fields: behaviour.fields };
      }
      if (behaviour === 'reject') {
        return { kind: 'rejected' };
      }
      if (behaviour === 'reject_setup') {
        return { kind: 'setup_refused' };
      }
      if (behaviour === 'not_reachable') {
        return { kind: 'not_reachable' };
      }
      if (behaviour === 'redirect') {
        return { kind: 'refused_address' };
      }
      return answerTo(form);
    },
  };
}

// The pretend Google page, as the test-only entry serves it on a test install.
// With no choice yet it lists the two pretend accounts and a way to decline,
// as plain links. With a choice it sends the browser back to the install's own
// return address, on the same origin as the page, and nowhere else.
export function pretendPage(url: URL, returnPath: string): Response {
  const back = new URL(url.searchParams.get('redirect_uri') ?? '/', url.origin);
  if (back.origin !== url.origin || back.pathname !== returnPath) {
    return new Response('The pretend Google page sends the browser back to this install only.\n', { status: 400 });
  }
  const as = url.searchParams.get('as');
  const choice = url.searchParams.get('choice');
  if (as === null && choice === null) {
    const link = (label: string, extra: Record<string, string>): string => {
      const target = new URL(url.href);
      for (const [name, value] of Object.entries(extra)) {
        target.searchParams.set(name, value);
      }
      return `<li><a href="${target.pathname}${target.search.replaceAll('&', '&amp;')}">${label}</a></li>`;
    };
    const page = [
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pretend Google</title></head><body>',
      '<h1>Pretend Google</h1><p>This page stands in for Google on a test install. Nothing here is Google.</p><ul>',
      link('Allow, signed in as the pretend work account', { as: PRETEND_ACCOUNTS.work }),
      link('Allow, signed in as the pretend home account', { as: PRETEND_ACCOUNTS.home }),
      link('Decline', { choice: 'decline' }),
      '</ul></body></html>',
    ].join('');
    return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'" } });
  }
  const returned = pretendAllow(url.href, as === null ? 'decline' : { as });
  back.search = new URLSearchParams(returned).toString();
  return new Response(null, { status: 303, headers: { location: back.href, 'cache-control': 'no-store' } });
}
