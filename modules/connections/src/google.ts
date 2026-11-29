// How the program reaches Google's sign-in. The program reaches Google only
// through a `Google` the entry file hands it, so which one an install has is
// decided in code and by nothing an install can be given. The real one is
// `googleSignIn`. It sends to one address, fixed below, over HTTPS, refuses a
// redirect, and never passes on what Google wrote.

// Google's sign-in page, where the person allows the permission, and the
// address a sign-in is fetched and renewed at. Nothing else is ever sent to.
export const SIGN_IN_PAGE = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_ADDRESS = 'https://oauth2.googleapis.com/token';

// The most of Google's answer that is read. Anything longer is not read on.
export const ANSWER_LIMIT = 16_384;

// How long one request to Google's token address may take, its answer
// included, in milliseconds (a proposal). After that it is not reachable.
export const TOKEN_WAIT_MS = 10_000;

// What one request to Google's token address came to. `answered` holds the
// fields of Google's answer, which the caller reads only for what it needs.
// `rejected` is Google's refusal of the sign-in or the code itself
// (`invalid_grant`). `setup_refused` is Google's refusal of the person's Google
// set-up (`invalid_client`, `unauthorized_client`), which says nothing of the
// sign-in. `not_reachable` is everything else: no answer in time, an answer
// that could not be read, or a failure on Google's side. `refused_address` is
// a request that was not sent, or an answer that asked to be sent elsewhere.
export type TokenAnswer =
  | { kind: 'answered'; fields: Record<string, unknown> }
  | { kind: 'rejected' }
  | { kind: 'setup_refused' }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' };

export type Google = {
  // The address of the sign-in page with these values, or null when this
  // program has no way to reach Google.
  signInPage(values: URLSearchParams): string | null;
  // Sends one form to the token address.
  token(form: Readonly<Record<string, string>>): Promise<TokenAnswer>;
};

// The fields of a good answer that the callers use. No other is handed on.
const USED_FIELDS = ['access_token', 'token_type', 'expires_in', 'refresh_token', 'id_token', 'scope'] as const;

// The errors with which Google refuses a set-up, as the OAuth rules name them.
// `invalid_grant` alone refuses the sign-in. Any other failure changes nothing.
const SETUP_REFUSALS = new Set(['invalid_client', 'unauthorized_client']);

// The address as a URL, only when it is exactly one of `allowed`: HTTPS, no
// user name or password, no port, and no query beyond what is added later.
export function onGoogle(address: string, allowed: readonly string[]): URL | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  return allowed.includes(`${url.origin}${url.pathname}`) ? url : null;
}

export type Send = (request: Request) => Promise<Response>;

// Reads an answer's body up to the limit and no further, or null. When the
// wait runs out, the read stops.
async function readCapped(response: Response, limit: number, signal: AbortSignal): Promise<string | null> {
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined), { once: true });
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    received += value.byteLength;
    if (received > limit) {
      // The rest is let go without waiting for it to be.
      void reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

function isFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Google, as a real install reaches it. `send` is how a request is sent. It has
// no default: only the real entry file hands it the runtime's own fetch, and a
// test hands it a function that records and never sends. `waitMs` is how long
// one request may take; a test may give a shorter wait.
export function googleSignIn(send: Send, waitMs: number = TOKEN_WAIT_MS): Google {
  return {
    signInPage(values) {
      const page = onGoogle(SIGN_IN_PAGE, [SIGN_IN_PAGE]);
      if (page === null) {
        return null;
      }
      page.search = values.toString();
      return page.href;
    },
    async token(form) {
      const address = onGoogle(TOKEN_ADDRESS, [TOKEN_ADDRESS]);
      if (address === null) {
        return { kind: 'refused_address' };
      }
      // The request and the reading of its answer stop when the wait runs out.
      // Once it has, the answer is not reachable, whatever was read: nothing
      // read before or after the stop is parsed.
      const signal = AbortSignal.timeout(waitMs);
      const ranOut = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
      ranOut.catch(() => undefined);
      let response: Response;
      try {
        response = await Promise.race([
          send(
            new Request(address.href, {
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
              body: new URLSearchParams(form).toString(),
              // A redirect is never followed, so nothing is sent to another address.
              redirect: 'manual',
              signal,
            }),
          ),
          ranOut,
        ]);
      } catch {
        return { kind: 'not_reachable' };
      }
      if (response.status >= 300 && response.status < 400) {
        // The answer is let go without waiting for it to be, so a body whose
        // cancel never settles cannot hold the call past its wait.
        void response.body?.cancel().catch(() => undefined);
        return { kind: 'refused_address' };
      }
      const text = await Promise.race([readCapped(response, ANSWER_LIMIT, signal), ranOut]).catch(() => null);
      if (signal.aborted) {
        return { kind: 'not_reachable' };
      }
      let fields: unknown = null;
      try {
        fields = text === null ? null : JSON.parse(text);
      } catch {
        fields = null;
      }
      if (!isFields(fields)) {
        return { kind: 'not_reachable' };
      }
      if (response.status === 200) {
        // Only the fields the callers use are handed on, so no other words of
        // Google's go anywhere.
        const used: Record<string, unknown> = {};
        for (const name of USED_FIELDS) {
          if (Object.hasOwn(fields, name)) {
            used[name] = fields[name];
          }
        }
        return { kind: 'answered', fields: used };
      }
      if ((response.status === 400 || response.status === 401) && fields.error === 'invalid_grant') {
        return { kind: 'rejected' };
      }
      if ((response.status === 400 || response.status === 401) && typeof fields.error === 'string' && SETUP_REFUSALS.has(fields.error)) {
        return { kind: 'setup_refused' };
      }
      return { kind: 'not_reachable' };
    },
  };
}

// The program's Google until an entry file names one: it builds no address and
// reaches nothing.
export const noGoogleYet: Google = {
  signInPage: () => null,
  token: async () => ({ kind: 'not_reachable' }),
};
