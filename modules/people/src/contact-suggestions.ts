// Contact suggestions (slice S9, its core): an agent or a capture device
// suggests a person with the numbers and mail addresses it saw, and the owner
// accepts or dismisses each one. A suggestion by itself changes no person, no
// way to reach anyone and no link. Accepting writes through the same writes as
// the owner's own `person_add` and `person_reach_add`, and never gives a phone
// number already held to a second person (the owner's decision, "One person
// per number", item 370 e13256). Agents may suggest (the owner's decision,
// "Allow agent suggestions", the same item).
//
// These are the seam's functions. The operations that open them through the
// door (a suggest marked for `contacts_in`, and an accept and a dismiss at the
// owner's level), the review screen, the phone's import and merging people
// are later pieces.
import type { Person } from '../../../contracts/person.ts';
import { reachKey, reachKindOf } from '../../../contracts/reach.ts';
import type { Reach, ReachKind } from '../../../contracts/reach.ts';
import type { Write } from '../../../contracts/operation.ts';
import { isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { holdersOf, newPersonId, peopleByIds, peopleByReach, personWrite, reachWrite } from './people.ts';
import type { Match } from './people.ts';

// The most numbers and addresses one suggestion carries.
export const SUGGESTION_VALUE_LIMIT = 20;

export type SuggestionState = 'pending' | 'accepted' | 'dismissed';

// One number or address as suggested: as it was written, and its identity.
export type SuggestedReach = { kind: ReachKind; shown: string; key: string };

// A suggestion as the owner sees it. `reach` is empty once it is decided: the
// values are not kept past the decision, so a number taken off a person later
// is in no table. `person` is who it went to, once accepted.
export type Suggestion = {
  id: string;
  made_by: Who;
  name: string;
  reach: SuggestedReach[];
  state: SuggestionState;
  person: string | null;
  made_person: boolean;
  made_at: string;
  decided_at: string | null;
};

// Every answer names its result, says it in words, and holds no more than the
// suggestion's own ID, its state and the people concerned.
export type Receipt = { result: string; description: string; suggestion?: Suggestion; person?: Person; holders?: Person[]; added?: string[] };

type Row = Omit<Suggestion, 'reach' | 'made_person'> & { reach: string; made_person: number };

const COLUMNS = 'id, made_by, name, reach, state, person, made_person, made_at, decided_at';

function fromRow(row: Row): Suggestion {
  return { ...row, reach: JSON.parse(row.reach) as SuggestedReach[], made_person: row.made_person === 1 };
}

export async function suggestionById(store: Store, id: string): Promise<Suggestion | null> {
  const [row] = await store.rows<Row>(`SELECT ${COLUMNS} FROM people_suggestions WHERE id = ?`, id);
  return row === undefined ? null : fromRow(row);
}

// The suggestions waiting for the owner, oldest first.
export async function pendingSuggestions(store: Store): Promise<Suggestion[]> {
  return (await store.rows<Row>(`SELECT ${COLUMNS} FROM people_suggestions WHERE state = 'pending' ORDER BY made_at, id`)).map(fromRow);
}

// "Same as (person)?": for each of a waiting suggestion's values, the people
// who already hold that identity, by `person_find`'s own query. It adds
// nothing to how a match is found.
export async function suggestionMatches(store: Store, suggestion: Suggestion): Promise<Match[]> {
  return peopleByReach(
    store,
    suggestion.reach.map((one) => one.shown),
  );
}

// The same suggester suggesting the same name with the same identities while
// one waits is the same suggestion.
function fingerprintOf(by: Who, name: string, keys: readonly string[]): string {
  return JSON.stringify([by, name.trim().toLowerCase(), [...new Set(keys)].sort()]);
}

// Suggest a contact. Writes only the suggestion: nothing becomes a person and
// no person gains a number until the owner accepts it.
export async function suggestContact(store: Store, input: { by: Who; name: string; values: readonly string[] }, now: Date): Promise<Receipt> {
  const name = input.name.trim();
  if (!isWho(input.by)) {
    return { result: 'invalid_input', description: 'A suggestion must say who made it.' };
  }
  if (name.length < 1 || name.length > 100) {
    return { result: 'invalid_input', description: 'A suggested name is 1 to 100 characters.' };
  }
  if (input.values.length < 1 || input.values.length > SUGGESTION_VALUE_LIMIT) {
    return { result: 'invalid_input', description: `A suggestion carries 1 to ${SUGGESTION_VALUE_LIMIT} numbers or addresses.` };
  }
  const reach: SuggestedReach[] = [];
  for (const value of input.values) {
    const shown = value.trim();
    const key = reachKey(shown);
    if (key === '') {
      return { result: 'invalid_input', description: 'One of the values is not a phone number or a mail address.' };
    }
    if (!reach.some((one) => one.key === key)) {
      reach.push({ kind: reachKindOf(key), shown, key });
    }
  }
  const fingerprint = fingerprintOf(input.by, name, reach.map((one) => one.key));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const [waiting] = await store.rows<Row>(`SELECT ${COLUMNS} FROM people_suggestions WHERE fingerprint = ? AND state = 'pending'`, fingerprint);
    if (waiting !== undefined) {
      return { result: 'already_suggested', description: 'The same suggestion is already waiting for the owner. Nothing changed.', suggestion: fromRow(waiting) };
    }
    const suggestion: Suggestion = { id: newPersonId(), made_by: input.by, name, reach, state: 'pending', person: null, made_person: false, made_at: now.toISOString(), decided_at: null };
    const landed = await store.land([
      {
        sql: 'INSERT INTO people_suggestions (id, made_by, name, reach, fingerprint, state, person, made_person, made_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, NULL)',
        values: [suggestion.id, suggestion.made_by, name, JSON.stringify(reach), fingerprint, 'pending', suggestion.made_at],
      },
    ]);
    if (landed === 'landed') {
      return { result: 'suggested', description: 'The suggestion waits for the owner. No person or number changed.', suggestion };
    }
  }
  return { result: 'unavailable', description: 'The suggestion could not be saved just now. Nothing changed.' };
}

// What deciding needs to know about a suggestion that is no longer waiting.
function decided(suggestion: Suggestion): Receipt {
  const how = suggestion.state === 'accepted' ? 'accepted' : 'dismissed';
  return { result: 'already_decided', description: `This suggestion was already ${how}. Nothing changed.`, suggestion };
}

// The writes that close a waiting suggestion, guarded so that two decisions
// at once never both land: the second finds it no longer waiting.
function closeWrites(id: string, state: 'accepted' | 'dismissed', person: string | null, madePerson: boolean, now: Date): Write[] {
  return [
    stillTrue(`SELECT 1 FROM people_suggestions WHERE id = ? AND state = 'pending'`, [id]),
    {
      sql: `UPDATE people_suggestions SET state = ?, person = ?, made_person = ?, decided_at = ?, reach = '[]', fingerprint = id WHERE id = ? AND state = 'pending'`,
      values: [state, person, madePerson ? 1 : 0, now.toISOString(), id],
    },
  ];
}

export type AcceptTo = { kind: 'new' } | { kind: 'person'; person: string };

// One accept, read and planned but not landed: either a receipt with nothing
// to write, or the writes and the receipt they give once they land. Exported
// so that a test can read two accepts before either lands.
export async function planAccept(store: Store, id: string, to: AcceptTo, now: Date): Promise<{ receipt: Receipt; writes: Write[] }> {
  const suggestion = await suggestionById(store, id);
  if (suggestion === null) {
    return { receipt: { result: 'unknown_suggestion', description: 'No suggestion has that ID.' }, writes: [] };
  }
  if (suggestion.state !== 'pending') {
    return { receipt: decided(suggestion), writes: [] };
  }
  let person: Person;
  const writes: Write[] = [];
  if (to.kind === 'new') {
    person = { id: newPersonId(), name: suggestion.name, confirmed: 'yes' };
    writes.push(personWrite(person, now));
  } else {
    const [existing] = await peopleByIds(store, [to.person]);
    if (existing === undefined) {
      return { receipt: { result: 'unknown_person', description: 'No person has that ID. Nothing changed.', suggestion }, writes: [] };
    }
    person = existing;
    writes.push(stillTrue('SELECT 1 FROM people WHERE id = ?', [person.id]));
  }
  // A phone number held by someone else stops the whole accept: it is never
  // moved, and never given to a second person. The owner chooses, and the
  // suggestion waits.
  const added: Reach[] = [];
  const holders: string[] = [];
  for (const one of suggestion.reach) {
    const holding = await holdersOf(store, one.key);
    if (holding.some((holder) => holder.person === person.id)) {
      continue;
    }
    if (one.kind === 'phone' && holding.length > 0) {
      holders.push(holding[0]!.person);
      continue;
    }
    added.push({ id: newPersonId(), person: person.id, kind: one.kind, shown: one.shown, key: one.key });
  }
  if (holders.length > 0) {
    const named = await peopleByIds(store, holders);
    const names = named.map((holder) => `"${holder.name}"`).join(', ');
    return {
      receipt: {
        result: 'number_taken',
        description: `A phone number in this suggestion already belongs to ${names || 'another person'}. Nothing changed, and the suggestion still waits. Take the number off them first, or dismiss the suggestion.`,
        suggestion,
        holders: named,
      },
      writes: [],
    };
  }
  for (const reach of added) {
    writes.push(reachWrite(reach, 'you', now));
    writes.push({ sql: 'INSERT INTO people_suggestion_reach (suggestion, reach) VALUES (?, ?)', values: [id, reach.id] });
  }
  writes.push(...closeWrites(id, 'accepted', person.id, to.kind === 'new', now));
  const after: Suggestion = { ...suggestion, reach: [], state: 'accepted', person: person.id, made_person: to.kind === 'new', decided_at: now.toISOString() };
  const kept = suggestion.reach.length - added.length;
  return {
    receipt: {
      result: 'accepted',
      description: `${to.kind === 'new' ? `"${person.name}" was added` : `The suggestion went to "${person.name}"`}, with ${added.length} new ${added.length === 1 ? 'way' : 'ways'} to reach them${kept > 0 ? ` (${kept} they already had)` : ''}.`,
      suggestion: after,
      person,
      added: added.map((reach) => reach.id),
    },
    writes,
  };
}

// The owner accepts a waiting suggestion, as a new person or onto one already
// on record. A clash (the suggestion decided meanwhile, or the number given to
// someone else meanwhile) is read again once and answered as it then stands.
export async function acceptSuggestion(store: Store, id: string, to: AcceptTo, now: Date): Promise<Receipt> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const plan = await planAccept(store, id, to, now);
    if (plan.writes.length === 0) {
      return plan.receipt;
    }
    if ((await store.land(plan.writes)) === 'landed') {
      return plan.receipt;
    }
  }
  return { result: 'unavailable', description: 'The accept could not be saved just now. Nothing changed.' };
}

// The owner dismisses a waiting suggestion. Nothing else changes, and its
// values are not kept.
export async function dismissSuggestion(store: Store, id: string, now: Date): Promise<Receipt> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const suggestion = await suggestionById(store, id);
    if (suggestion === null) {
      return { result: 'unknown_suggestion', description: 'No suggestion has that ID.' };
    }
    if (suggestion.state !== 'pending') {
      return decided(suggestion);
    }
    if ((await store.land(closeWrites(id, 'dismissed', null, false, now))) === 'landed') {
      return { result: 'dismissed', description: 'The suggestion was dismissed. No person or number changed.', suggestion: { ...suggestion, reach: [], state: 'dismissed', decided_at: now.toISOString() } };
    }
  }
  return { result: 'unavailable', description: 'The dismissal could not be saved just now. Nothing changed.' };
}

// Which ways to reach a person an accepted suggestion added, for a later,
// reviewed undo. A row taken off the person since is left out.
export async function reachAddedBy(store: Store, id: string): Promise<Reach[]> {
  return store.rows<Reach>(
    'SELECT r.id AS id, r.person AS person, r.kind AS kind, r.shown AS shown, r.key AS key FROM people_suggestion_reach s JOIN people_reach r ON r.id = s.reach WHERE s.suggestion = ? ORDER BY r.made_at, r.id',
    id,
  );
}
