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

// What one request to Google's token address came to. `answered` holds the
// fields of Google's answer, which the caller reads only for what it needs.
// `rejected` is Google's own refusal of the sign-in or of the set-up.
// `not_reachable` is everything else: no answer, an answer that could not be
// read, or a failure on Google's side. `refused_address` is a request that was
// not sent, or an answer that asked to be sent elsewhere.
export type TokenAnswer =
  | { kind: 'answered'; fields: Record<string, unknown> }
  | { kind: 'rejected' }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' };

export type Google = {
  // The address of the sign-in page with these values, or null when this
  // program has no way to reach Google.
  signInPage(values: URLSearchParams): string | null;
  // Sends one form to the token address.
  token(form: Readonly<Record<string, string>>): Promise<TokenAnswer>;
};

// The errors with which Google refuses a sign-in or a set-up, as its OAuth
// pages name them. Any other failure changes nothing.
const REJECTIONS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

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

// Reads an answer's body up to the limit and no further, or null.
async function readCapped(response: Response, limit: number): Promise<string | null> {
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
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
      await reader.cancel().catch(() => undefined);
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
// test hands it a function that records and never sends.
export function googleSignIn(send: Send): Google {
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
      let response: Response;
      try {
        response = await send(
          new Request(address.href, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
            body: new URLSearchParams(form).toString(),
            // A redirect is never followed, so nothing is sent to another address.
            redirect: 'manual',
          }),
        );
      } catch {
        return { kind: 'not_reachable' };
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: 'refused_address' };
      }
      const text = await readCapped(response, ANSWER_LIMIT).catch(() => null);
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
        return { kind: 'answered', fields };
      }
      if ((response.status === 400 || response.status === 401) && typeof fields.error === 'string' && REJECTIONS.has(fields.error)) {
        return { kind: 'rejected' };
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
