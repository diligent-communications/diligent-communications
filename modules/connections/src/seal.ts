import { Buffer } from 'node:buffer';

// How an outside sign-in and a Google set-up are kept: sealed with AES-256-GCM
// from the runtime's own Web Crypto, under the key in the install's secret
// `SIGN_IN_KEY`. The key is never in the database.

// The key is 32 random bytes, written as base64url: 43 characters.
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const FORM = 'v1';

// The key from the install's secret, or null when there is none or it is not
// 32 bytes written as base64url. Without it nothing can be sealed or opened.
export async function readKey(secret: string | undefined): Promise<CryptoKey | null> {
  if (typeof secret !== 'string' || !KEY_TEXT.test(secret)) {
    return null;
  }
  const bytes = Buffer.from(secret, 'base64url');
  if (bytes.length !== KEY_BYTES) {
    return null;
  }
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// Seals `text`. `where` names the table, row and column the sealed value is
// kept in. It is sealed in with the text, so a value moved to another row or
// column does not open there.
export async function seal(key: CryptoKey, text: string, where: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(where) },
    key,
    new TextEncoder().encode(text),
  );
  return [FORM, Buffer.from(iv).toString('base64url'), Buffer.from(sealed).toString('base64url')].join('.');
}

// Opens a sealed value, or gives null when it does not open: another key,
// another place, or a value that was changed.
export async function unseal(key: CryptoKey, sealed: string, where: string): Promise<string | null> {
  const [form, iv, body, ...rest] = sealed.split('.');
  if (form !== FORM || iv === undefined || body === undefined || rest.length > 0) {
    return null;
  }
  try {
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Buffer.from(iv, 'base64url'), additionalData: new TextEncoder().encode(where) },
      key,
      Buffer.from(body, 'base64url'),
    );
    return new TextDecoder().decode(opened);
  } catch {
    return null;
  }
}

// A new random value, written as base64url: a one-time value or a PKCE verifier.
export function randomValue(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url');
}

// The SHA-256 fingerprint of a value, as hex, and as base64url for PKCE.
export async function sha256(text: string): Promise<Buffer> {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}
