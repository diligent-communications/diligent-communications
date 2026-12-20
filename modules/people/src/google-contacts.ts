import type { Operation, Work, Write } from '../../../contracts/operation.ts';
import { reachKey, REACH_SHOWN_LIMIT } from '../../../contracts/reach.ts';
import { isRecord } from '../../../contracts/record-fields.ts';
import type { OwnerSession } from '../../access/src/access.ts';
import { CONTACTS_TICKET_LIMIT } from '../../connections/src/google-contacts.ts';
import type { ContactsPage } from '../../connections/src/google-contacts.ts';
import { sha256 } from '../../connections/src/seal.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { planSuggest, SUGGESTION_VALUE_LIMIT } from './contact-suggestions.ts';
import type { SuggestionState } from './contact-suggestions.ts';
import { peopleByReach } from './people.ts';

const pageFailures = {
  not_granted: 'Connect Google Contacts to read it, or start a new preview after reconnecting.',
  not_reachable: 'Google Contacts could not return this page. Retry the read.',
  access_refused: 'Google refused this Contacts read. Check access in Google and reconnect if needed.',
  page_expired: 'This Contacts preview or page has expired. Start a new preview.',
  malformed_page: 'Google returned an unreadable Contacts page. Retry this page or start a new preview.',
};
const ticketInput = { kind: 'text', max: CONTACTS_TICKET_LIMIT, secret: true } as const;

export const googleContactsOperations: readonly Operation[] = [
  {
    name: 'contacts_preview',
    part: 'people',
    meaning: 'Read one page of Google Contacts and preview exact existing People matches and review status. Nothing is staged.',
    level: 'you',
    changes: false,
    bookkeeping: true,
    request_id: false,
    input: { next: { ...ticketInput, required: false, meaning: 'The next page ticket from an earlier preview.' } },
    results: { contacts_preview: 'A bounded page of contacts, with preview and continuation tickets when available.', ...pageFailures },
  },
  {
    name: 'contacts_stage',
    part: 'people',
    meaning: 'Stage eligible contacts from a reviewed page into the existing contact suggestions. Each suggestion still needs its own owner decision.',
    level: 'you',
    changes: true,
    request_id: false,
    input: { preview: { ...ticketInput, required: true, meaning: 'The staging ticket returned with the page you reviewed.' } },
    results: { contacts_staged: 'The staged and previously reviewed counts.', page_changed: 'The page changed. Preview it again.', ...pageFailures },
  },
];

const RESOURCE = /^people\/[A-Za-z0-9_-]{1,192}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

type Row = { identity: string; name: string; values: string[]; keys: string[] };

function contactOf(person: unknown): Row | null {
  if (!isRecord(person) || typeof person.resourceName !== 'string' || !RESOURCE.test(person.resourceName)) return null;
  if (!Array.isArray(person.names)) return null;
  const names = person.names.filter(isRecord);
  const best = names.find((one) => isRecord(one.metadata) && one.metadata.primary === true) ?? names[0];
  const name = typeof best?.displayName === 'string' ? best.displayName.trim() : '';
  if (name.length < 1 || name.length > 100 || CONTROL.test(name)) return null;
  const values = new Map<string, string>();
  for (const [kind, fields] of [['mail', person.emailAddresses], ['phone', person.phoneNumbers]] as const) {
    if (fields === undefined) continue;
    if (!Array.isArray(fields)) return null;
    for (const field of fields) {
      if (!isRecord(field) || typeof field.value !== 'string') return null;
      const raw = kind === 'phone' && typeof field.canonicalForm === 'string' ? field.canonicalForm : field.value;
      const value = raw.trim();
      const key = reachKey(value);
      const valid = kind === 'mail' ? key.startsWith('mail:') : /^(e164:|dial:|short:)/.test(key);
      if (!valid || value.length > REACH_SHOWN_LIMIT || CONTROL.test(value)) return null;
      if (!values.has(key)) values.set(key, value);
    }
  }
  if (values.size === 0 || values.size > SUGGESTION_VALUE_LIMIT) return null;
  return { identity: person.resourceName, name, values: [...values.values()], keys: [...values.keys()] };
}

async function revisionRows(raw: unknown[], source: string) {
  const seen = new Map<string, number>();
  for (const item of raw) {
    if (isRecord(item) && typeof item.resourceName === 'string') {
      seen.set(item.resourceName, (seen.get(item.resourceName) ?? 0) + 1);
    }
  }
  const rows = raw.map(contactOf).filter((row): row is Row => row !== null && seen.get(row.identity) === 1);
  return Promise.all(rows.map(async ({ identity, name, values, keys }) => {
    const row = (await sha256(JSON.stringify([source, identity]))).toString('hex');
    const revision = (await sha256(JSON.stringify([row, name.toLowerCase(), [...keys].sort()]))).toString('hex');
    return { row, revision, name, values, keys };
  }));
}

const holdsPending = `SELECT 1 FROM people_google_contact_revisions r JOIN people_suggestions s ON s.id = r.suggestion
  WHERE r.source = ? AND r.row_key = ? AND s.state = 'pending'`;

export function googleContactsWork(store: Store, read: ContactsPage, sessionStanding: OwnerSession): Record<string, Work> {
  // The door reuses the validated input and run ID after a landing clash.
  // A first-page retry must not silently read a replacement grant.
  const pinned = new WeakMap<object, { run: string; generation: string }>();
  const work = (staging: boolean): Work => async ({ caller, input, now, run }) => {
    if (caller.kind !== 'you') return { answer: { result: 'not_allowed', description: 'Only the owner may read or stage Contacts.' } };
    const owner = sessionStanding(caller.session);
    if (!(await owner.holds())) return {
      answer: { result: 'not_signed_in', description: 'Your session ended. Sign in again to use Google Contacts.' },
      session: { end: true },
    };
    const ticket = (staging ? input.preview : input.next) as string | undefined;
    const prior = pinned.get(input);
    const page = await read({ session: caller.session, now, ticket, staging, expected: prior?.run === run ? prior?.generation : undefined });
    if (page.kind !== 'page') return {
      answer: { result: page.kind, description: pageFailures[page.kind] },
      writes: [owner.check, ...(page.writes ?? [])],
    };
    if (run !== undefined) pinned.set(input, { run, generation: page.generation });
    const checks = [owner.check, page.check];
    const rows = await revisionRows(page.rows, page.source);
    const skipped = page.rows.length - rows.length;
    const revision = (await sha256(JSON.stringify([rows, skipped, page.partial]))).toString('hex');
    if (staging && page.reviewed?.revision !== revision) {
      return { answer: { result: 'page_changed', description: 'Google changed this page after the preview. Preview it again before staging.' }, writes: checks };
    }
    const history = await store.rows<{ row_key: string; revision: string; state: SuggestionState }>(
      `SELECT r.row_key, r.revision, s.state FROM people_google_contact_revisions r JOIN people_suggestions s ON s.id = r.suggestion
       WHERE r.source = ? AND r.row_key IN (SELECT value FROM json_each(?))
       AND (r.revision IN (SELECT value FROM json_each(?)) OR s.state = 'pending')`,
      page.source, JSON.stringify(rows.map((row) => row.row)), JSON.stringify(rows.map((row) => row.revision)),
    );
    const reviewed = rows.map((row) => ({
      ...row,
      disposition: history.find((one) => one.revision === row.revision)?.state ??
        (history.some((one) => one.row_key === row.row) ? 'earlier_pending' : 'available'),
    }));
    const eligible = reviewed.filter((row) => row.disposition === 'available');
    if (!staging) {
      const matches = await peopleByReach(store, rows.flatMap((row) => row.values));
      const people = new Map(matches.map((match) => [match.key, match.people]));
      const contacts = reviewed.map(({ name, values, keys, disposition }) => {
        const holders = [...new Map(keys.flatMap((key) => (people.get(key) ?? []).map((person) => [person.id, person] as const))).values()];
        const match = holders.length > 1 ? 'ambiguous' : holders.length === 1 ? 'exact' : 'unmatched';
        return { name, values, disposition, match, holders };
      });
      return { answer: {
        result: 'contacts_preview',
        description: `${eligible.length} of ${rows.length} contacts on this page can be staged for review.`,
        contacts, skipped, partial: page.partial, next: page.next,
        preview: eligible.length === 0 ? null : await page.preview({ revision, eligible: eligible.map((row) => row.revision) }),
      }, writes: checks };
    }
    const authorized = new Set(page.reviewed!.eligible);
    if (eligible.some((row) => !authorized.has(row.revision))) {
      return { answer: { result: 'page_changed', description: 'More contacts became eligible after this preview. Preview this page again before staging.' }, writes: checks };
    }
    const writes: Write[] = [...checks];
    for (const row of reviewed) {
      if (authorized.has(row.revision)) continue;
      writes.push(stillTrue(
        `SELECT 1 FROM people_google_contact_revisions r JOIN people_suggestions s ON s.id = r.suggestion
         WHERE r.source = ? AND r.row_key = ? AND (r.revision = ? OR s.state = 'pending')`,
        [page.source, row.row, row.revision],
      ));
    }
    for (const row of eligible) {
      const plan = await planSuggest(store, { by: 'diligent', name: row.name, values: row.values, googleRevision: row.revision }, now);
      if (plan.receipt.result !== 'suggested' || plan.receipt.suggestion === undefined) {
        return { answer: { result: 'page_changed', description: 'A Contacts suggestion changed while staging. Preview this page again.' }, writes: checks };
      }
      writes.push(
        stillTrue(`SELECT 1 WHERE NOT EXISTS (${holdsPending})`, [page.source, row.row]),
        ...plan.writes,
        { sql: 'INSERT INTO people_google_contact_revisions (source, row_key, revision, suggestion) VALUES (?, ?, ?, ?)',
          values: [page.source, row.row, row.revision, plan.receipt.suggestion.id] },
      );
    }
    return {
      answer: {
        result: 'contacts_staged',
        description: `Staged ${eligible.length} for review. ${rows.length - eligible.length} already had a suggestion or decision.`,
        staged: eligible.length,
        previously_reviewed: rows.length - eligible.length,
      },
      writes,
    };
  };
  return { contacts_preview: work(false), contacts_stage: work(true) };
}
