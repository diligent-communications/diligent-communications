import type { Write } from '../../../contracts/operation.ts';
import { isRecord } from '../../../contracts/record-fields.ts';
import { seal, unseal } from './seal.ts';

export const CONTACTS_READONLY = 'https://www.googleapis.com/auth/contacts.readonly';
export const CONTACTS_SCOPES = ['openid', 'email', CONTACTS_READONLY] as const;
export const CONTACTS_PAGE_SIZE = 10;
export const CONTACTS_TICKET_LIMIT = 4096;

// Google can spell the email scope out in its token response.
const allowedScopes = new Set<string>([...CONTACTS_SCOPES, 'https://www.googleapis.com/auth/userinfo.email']);
export function hasContactsScope(scopes: string[]): boolean {
  return scopes.includes(CONTACTS_READONLY) && scopes.every((scope) => allowedScopes.has(scope));
}

export type ContactsSignIn =
  | { kind: 'not_granted' | 'not_reachable'; writes?: Write[] }
  | { kind: 'ready'; source: string; generation: string; bearer: string; stillGranted(): Promise<boolean>; check: Write };

type Reviewed = { revision: string; eligible: string[] };
type Ticket = { generation: string; token: string; until: number; offset: number; total: number | null; reviewed?: Reviewed };
type PageFailure = 'not_granted' | 'not_reachable' | 'access_refused' | 'page_expired' | 'malformed_page';
type Page = {
  kind: 'page';
  source: string;
  generation: string;
  rows: unknown[];
  partial: boolean;
  reviewed?: Reviewed;
  check: Write;
  preview(reviewed: Reviewed): Promise<string>;
  next: string | null;
};

export type ContactsPage = (input: {
  session: string; now: Date; ticket?: string; staging: boolean; expected?: string;
}) => Promise<Page | { kind: PageFailure; writes?: Write[] }>;
export const noContactsPage: ContactsPage = async () => ({ kind: 'not_granted' });

const ENDPOINT = 'https://people.googleapis.com/v1/people/me/connections';
const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const PAGE_BYTES = 256 * 1024;
const PREVIEW_TIME = 10 * 60_000;

async function readPage(response: Response): Promise<unknown> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        try {
          return JSON.parse(text + decoder.decode());
        } catch {
          return null;
        }
      }
      bytes += value.byteLength;
      if (bytes > PAGE_BYTES) return null;
      try {
        text += decoder.decode(value, { stream: true });
      } catch {
        return null;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// One provider page per owner operation. A preview ticket binds that page and
// its reviewed revision to the owner session and the exact Contacts grant.
export function googleContacts(
  signIn: (expected?: string) => Promise<ContactsSignIn>,
  send: (request: Request) => Promise<Response>,
  key: CryptoKey | null,
): ContactsPage {
  if (key === null) return noContactsPage;
  return async ({ session, now, ticket, staging, expected }) => {
    const where = `google-contacts-page:v2:${session}`;
    let held: Ticket | undefined;
    if (ticket !== undefined) {
      const opened = await unseal(key, ticket, where);
      if (opened === null) return { kind: 'page_expired' };
      held = JSON.parse(opened) as Ticket;
      if (held.until <= now.getTime() || (held.reviewed !== undefined) !== staging) return { kind: 'page_expired' };
    } else if (staging) {
      return { kind: 'page_expired' };
    }
    const grant = await signIn(held?.generation ?? expected);
    if (grant.kind !== 'ready') return grant;
    const token = held?.token ?? '';
    const url = new URL(ENDPOINT);
    url.searchParams.set('personFields', 'names,emailAddresses,phoneNumbers');
    url.searchParams.set('sources', 'READ_SOURCE_TYPE_CONTACT');
    url.searchParams.set('pageSize', String(CONTACTS_PAGE_SIZE));
    url.searchParams.set('sortOrder', 'LAST_MODIFIED_DESCENDING');
    if (token !== '') url.searchParams.set('pageToken', token);
    let body: unknown;
    try {
      const response = await send(new Request(url, {
        method: 'GET',
        redirect: 'manual',
        headers: { authorization: `Bearer ${grant.bearer}` },
        signal: AbortSignal.timeout(10_000),
      }));
      if (!response.ok) {
        await response.body?.cancel();
        return { kind: response.status === 401 || response.status === 403 ? 'access_refused' : 'not_reachable' };
      }
      body = await readPage(response);
    } catch {
      return { kind: 'not_reachable' };
    }
    if (!(await grant.stillGranted())) return { kind: 'not_granted' };
    if (!isRecord(body)) return { kind: 'malformed_page' };
    const { connections, nextPageToken, totalItems } = body;
    if (totalItems !== undefined && (typeof totalItems !== 'number' || !Number.isSafeInteger(totalItems) || totalItems < 0)) {
      return { kind: 'malformed_page' };
    }
    const offset = held?.offset ?? 0;
    const priorTotal = held?.total ?? null;
    const noCursor = nextPageToken === undefined || nextPageToken === '';
    // An omitted repeated field can be empty when the reported total is
    // exactly the count already seen and there is no further cursor.
    const rows = connections === undefined && totalItems === offset && noCursor ? [] : connections;
    if (!Array.isArray(rows) || rows.length > CONTACTS_PAGE_SIZE) return { kind: 'malformed_page' };
    const total = totalItems === undefined ? priorTotal : Math.max(priorTotal ?? 0, totalItems);
    const seen = offset + rows.length;
    const next = rows.length > 0 && typeof nextPageToken === 'string' && TOKEN.test(nextPageToken) && nextPageToken !== token ? nextPageToken : null;
    const partial = next === null && (!noCursor || (total !== null && total > seen));
    const until = now.getTime() + PREVIEW_TIME;
    const makeTicket = (token: string, offset: number, total: number | null, reviewed?: Reviewed) =>
      seal(key, JSON.stringify({ generation: grant.generation, token, until, offset, total, reviewed }), where);
    return {
      kind: 'page',
      source: grant.source,
      generation: grant.generation,
      rows,
      partial,
      reviewed: held?.reviewed,
      check: grant.check,
      preview: (reviewed) => makeTicket(token, offset, priorTotal, reviewed),
      next: next === null ? null : await makeTicket(next, seen, total),
    };
  };
}
