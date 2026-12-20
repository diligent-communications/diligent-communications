// Contact suggestions (slice S9, its core): an agent or a capture device
// suggests a person with the numbers and mail addresses it saw, and the owner
// accepts or dismisses each one. A suggestion by itself changes no person, no
// way to reach anyone and no link. Accepting writes through the same writes as
// the owner's own `person_add` and `person_reach_add`, and never gives a phone
// number already held to a second person (the owner's decision, "One person
// per number", item 370 e13256). Agents may suggest (the owner's decision,
// "Allow agent suggestions", the same item).
//
// The operations below open them through the door: an agent at Prepare
// suggests, and only the owner lists, accepts and dismisses, on the review
// screen under Settings > People or by the same operations from the command
// line or an agent connection at the owner's level. A paired phone suggests
// through `contact_suggest_in`, the same suggestion opened to a capture device
// through its `contacts_in` door (slice P6, its server side): the device mark
// is only ever on an operation at the owner's level, so it is an operation of
// its own beside the agents' one, and both make the same suggestion. Undoing
// an accept and merging people are later pieces.
import type { Person } from '../../../contracts/person.ts';
import { REACH_SHOWN_LIMIT, reachKey, reachKindOf } from '../../../contracts/reach.ts';
import type { Reach, ReachKind } from '../../../contracts/reach.ts';
import type { Answer, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isWho, whoOf } from '../../../contracts/who.ts';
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

// Suggest a contact: read and planned, not landed. Either a receipt with
// nothing to write, or the one write, of the suggestion only, and the receipt
// it gives once it lands: nothing becomes a person and no person gains a
// number until the owner accepts it. The door lands it with its activity
// line; a suggestion of the same fingerprint landing first makes it clash,
// and read again it is the waiting one. Every plan here is landed by the door
// alone, which runs it again after a clash.
export async function planSuggest(store: Store, input: { by: Who; name: string; values: readonly string[]; googleRevision?: string }, now: Date): Promise<{ receipt: Receipt; writes: Write[] }> {
  const name = input.name.trim();
  if (!isWho(input.by)) {
    return { receipt: { result: 'invalid_input', description: 'A suggestion must say who made it.' }, writes: [] };
  }
  if (name.length < 1 || name.length > 100) {
    return { receipt: { result: 'invalid_input', description: 'A suggested name is 1 to 100 characters.' }, writes: [] };
  }
  if (input.values.length < 1 || input.values.length > SUGGESTION_VALUE_LIMIT) {
    return { receipt: { result: 'invalid_input', description: `A suggestion carries 1 to ${SUGGESTION_VALUE_LIMIT} numbers or addresses.` }, writes: [] };
  }
  const reach: SuggestedReach[] = [];
  for (const value of input.values) {
    const shown = value.trim();
    const key = reachKey(shown);
    if (key === '') {
      return { receipt: { result: 'invalid_input', description: 'One of the values is not a phone number or a mail address.' }, writes: [] };
    }
    if (!reach.some((one) => one.key === key)) {
      reach.push({ kind: reachKindOf(key), shown, key });
    }
  }
  const fingerprint = input.googleRevision ?? fingerprintOf(input.by, name, reach.map((one) => one.key));
  const [waiting] = await store.rows<Row>(`SELECT ${COLUMNS} FROM people_suggestions WHERE fingerprint = ? AND state = 'pending'`, fingerprint);
  if (waiting !== undefined) {
    return { receipt: { result: 'already_suggested', description: 'The same suggestion is already waiting for the owner. Nothing changed.', suggestion: fromRow(waiting) }, writes: [] };
  }
  const suggestion: Suggestion = { id: newPersonId(), made_by: input.by, name, reach, state: 'pending', person: null, made_person: false, made_at: now.toISOString(), decided_at: null };
  return {
    receipt: { result: 'suggested', description: 'The suggestion waits for the owner. No person or number changed.', suggestion },
    writes: [
      {
        sql: 'INSERT INTO people_suggestions (id, made_by, name, reach, fingerprint, state, person, made_person, made_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, NULL)',
        values: [suggestion.id, suggestion.made_by, name, JSON.stringify(reach), fingerprint, 'pending', suggestion.made_at],
      },
    ],
  };
}

// What deciding needs to know about a suggestion that is no longer waiting.
function decided(suggestion: Suggestion): Receipt {
  const how = suggestion.state === 'accepted' ? 'accepted' : 'dismissed';
  return { result: 'already_decided', description: `This suggestion was already ${how}. Nothing changed.`, suggestion };
}

// The writes that close a waiting suggestion, guarded so that two decisions
// at once never both land: the second finds it no longer waiting.
function closeWrites(suggestion: Suggestion, state: 'accepted' | 'dismissed', person: string | null, madePerson: boolean, now: Date): Write[] {
  const { id, made_by } = suggestion;
  return [
    stillTrue(`SELECT 1 FROM people_suggestions WHERE id = ? AND state = 'pending'`, [id]),
    ...(made_by === 'diligent' ? [{
      sql: "UPDATE people_suggestions SET name = 'Google Contacts', reach = '[]' WHERE id = ? AND state = 'pending'",
      values: [id],
    }] : []),
    {
      sql: `UPDATE people_suggestions SET state = ?, person = ?, made_person = ?, decided_at = ?, reach = '[]', fingerprint = id WHERE id = ? AND state = 'pending'`,
      values: [state, person, madePerson ? 1 : 0, now.toISOString(), id],
    },
  ];
}

export type AcceptTo = { kind: 'new' } | { kind: 'person'; person: string };

// The owner accepts a waiting suggestion, as a new person or onto one already
// on record: read and planned, not landed. Either a receipt with nothing to
// write, or the writes and the receipt they give once they land. A clash (the
// suggestion decided meanwhile, or the number given to someone else
// meanwhile) is read again by the door and answered as it then stands.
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
  writes.push(...closeWrites(suggestion, 'accepted', person.id, to.kind === 'new', now));
  const after: Suggestion = { ...suggestion, reach: [], state: 'accepted', person: person.id, made_person: to.kind === 'new', decided_at: now.toISOString() };
  const kept = suggestion.reach.length - added.length;
  const accepted = suggestion.made_by === 'diligent'
    ? (to.kind === 'new' ? 'A new person was added' : 'The suggestion went to the selected person')
    : (to.kind === 'new' ? `"${person.name}" was added` : `The suggestion went to "${person.name}"`);
  return {
    receipt: {
      result: 'accepted',
      description: `${accepted}, with ${added.length} new ${added.length === 1 ? 'way' : 'ways'} to reach them${kept > 0 ? ` (${kept} they already had)` : ''}.`,
      suggestion: after,
      person,
      added: added.map((reach) => reach.id),
    },
    writes,
  };
}

// The owner dismisses a waiting suggestion: read and planned, not landed.
// Nothing else changes, and its values are not kept.
export async function planDismiss(store: Store, id: string, now: Date): Promise<{ receipt: Receipt; writes: Write[] }> {
  const suggestion = await suggestionById(store, id);
  if (suggestion === null) {
    return { receipt: { result: 'unknown_suggestion', description: 'No suggestion has that ID.' }, writes: [] };
  }
  if (suggestion.state !== 'pending') {
    return { receipt: decided(suggestion), writes: [] };
  }
  return {
    receipt: { result: 'dismissed', description: 'The suggestion was dismissed. No person or number changed.', suggestion: { ...suggestion, reach: [], state: 'dismissed', decided_at: now.toISOString() } },
    writes: closeWrites(suggestion, 'dismissed', null, false, now),
  };
}

// Which ways to reach a person an accepted suggestion added, for a later,
// reviewed undo. A row taken off the person since is left out.
export async function reachAddedBy(store: Store, id: string): Promise<Reach[]> {
  return store.rows<Reach>(
    'SELECT r.id AS id, r.person AS person, r.kind AS kind, r.shown AS shown, r.key AS key FROM people_suggestion_reach s JOIN people_reach r ON r.id = s.reach WHERE s.suggestion = ? ORDER BY r.made_at, r.id',
    id,
  );
}

// ---------------------------------------------------------------------------
// The operations, through the door. Every answer leaves a suggestion's numbers
// and addresses out, except the owner's own list of what waits: so no kept
// answer and no activity line holds a value, and a decided suggestion's
// values are in no table.

const SUGGESTION_INPUT = { kind: 'text', meaning: 'The ID of the suggestion, from contact_suggestion_list.', required: true, max: 64 } as const;

// What a suggestion is made of, the same for an agent, the owner and a device.
const SUGGEST_INPUT = {
  name: { kind: 'text', meaning: "The person's name, as seen.", required: true, max: 100 },
  reach: {
    kind: 'text',
    meaning: `1 to ${SUGGESTION_VALUE_LIMIT} phone numbers or mail addresses, one to a line.`,
    required: true,
    max: SUGGESTION_VALUE_LIMIT * (REACH_SHOWN_LIMIT + 1),
    lines: 'many',
  },
} as const;

const SUGGEST_RESULTS = {
  suggested: 'The suggestion waits for the owner. No person or number changed.',
  already_suggested: 'The same suggestion is already waiting for the owner. Nothing changed.',
} as const;

export const suggestionOperations: readonly Operation[] = [
  {
    name: 'contact_suggest',
    part: 'people',
    meaning:
      'Suggest a contact for the owner to review: a name with the phone numbers and mail addresses seen for them, one to a line. Nothing changes until the owner accepts it: no person, number or link is made. It takes no request ID, so the values are in no kept answer; the same suggestion while one waits answers already_suggested.',
    level: 'prepare',
    changes: true,
    request_id: false,
    input: SUGGEST_INPUT,
    results: SUGGEST_RESULTS,
  },
  {
    name: 'contact_suggest_in',
    part: 'people',
    meaning:
      "A paired phone suggests one of its contacts for the owner to review, through the device's contacts door: a name with its phone numbers and mail addresses, one to a line. It is contact_suggest opened to a capture device: nothing changes until the owner accepts it, it takes no request ID, so the values are in no kept answer, and the same suggestion while one waits answers already_suggested.",
    level: 'you',
    changes: true,
    request_id: false,
    device: true,
    door: 'contacts_in',
    input: SUGGEST_INPUT,
    results: {
      ...SUGGEST_RESULTS,
      door_off: "This device's contacts door is off, so nothing was suggested.",
    },
  },
  {
    name: 'contact_suggestion_list',
    part: 'people',
    meaning: 'The contact suggestions waiting for the owner, oldest first: who suggested each, the name, each number or address as suggested, and who on record already holds it.',
    level: 'you',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The suggestions waiting, oldest first.' },
  },
  {
    name: 'contact_suggestion_accept',
    part: 'people',
    meaning:
      'Accept a waiting suggestion as a new, confirmed person, or onto a person on record, whose name stays as it is. Only the numbers and addresses the person lacks are added. A phone number someone else holds is never moved or given to a second person: the accept changes nothing and names the holder.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      suggestion: SUGGESTION_INPUT,
      to: { kind: 'choice', meaning: 'new_person to add a new person, or person to add to the person given.', required: true, choices: ['new_person', 'person'] },
      person: { kind: 'text', meaning: 'With to=person: the ID of the person on record.', required: false, max: 64 },
    },
    results: {
      accepted: 'The suggestion was accepted: the person and what was added to them are named.',
      number_taken: 'A phone number in it already belongs to another person, who is named. Nothing changed, and the suggestion still waits.',
      already_decided: 'The suggestion was already accepted or dismissed. Nothing changed.',
      unknown_suggestion: 'No suggestion has that ID.',
      unknown_person: 'No person has that ID. Nothing changed.',
    },
    not_kept: ['number_taken'],
  },
  {
    name: 'contact_suggestion_dismiss',
    part: 'people',
    meaning: 'Dismiss a waiting suggestion. No person, number or link changes, and its numbers and addresses are not kept.',
    level: 'you',
    changes: true,
    request_id: true,
    input: { suggestion: SUGGESTION_INPUT },
    results: {
      dismissed: 'The suggestion was dismissed. No person or number changed.',
      already_decided: 'The suggestion was already accepted or dismissed. Nothing changed.',
      unknown_suggestion: 'No suggestion has that ID.',
    },
  },
];

// A suggestion in an answer of a change: everything but its values.
function withoutValues(suggestion: Suggestion): Omit<Suggestion, 'reach'> {
  const { reach: _values, ...rest } = suggestion;
  // Decision replies can be kept for replay. The provider's proposed name
  // belongs in the pending review, or on a new person the owner accepted.
  return rest.made_by === 'diligent' ? { ...rest, name: 'Google Contacts' } : rest;
}

function answerOf(receipt: Receipt): Answer {
  const { suggestion, person, ...rest } = receipt;
  const acceptedPerson = person === undefined || suggestion?.made_by !== 'diligent'
    ? person
    : { id: person.id, confirmed: person.confirmed };
  return {
    ...rest,
    ...(acceptedPerson === undefined ? {} : { person: acceptedPerson }),
    ...(suggestion === undefined ? {} : { suggestion: withoutValues(suggestion) }),
  };
}

// A waiting suggestion as the owner's list shows it: each value with the
// people who already hold it, oldest first.
export type ListedSuggestion = Omit<Suggestion, 'reach' | 'state' | 'person' | 'made_person' | 'decided_at'> & {
  reach: (SuggestedReach & { holders: Person[] })[];
};

export async function listedSuggestions(store: Store): Promise<ListedSuggestion[]> {
  const pending = await pendingSuggestions(store);
  // One read of who holds what, however many suggestions wait.
  const matches = await peopleByReach(
    store,
    pending.flatMap((suggestion) => suggestion.reach.map((one) => one.shown)),
  );
  const holders = new Map(matches.map((match) => [match.key, match.people]));
  return pending.map(({ id, made_by, name, made_at, reach }) => ({
    id,
    made_by,
    name,
    made_at,
    reach: reach.map((one) => ({ ...one, holders: holders.get(one.key) ?? [] })),
  }));
}

// The activity line names the suggestion, when there is one, and nothing of its values.
function onSuggestion(receipt: Receipt): { on?: string } {
  return receipt.suggestion === undefined ? {} : { on: `suggestion:${receipt.suggestion.id}` };
}

function invalid(about: string): Outcome {
  return { answer: { result: 'invalid_input', description: `The input is not what this operation takes. ${about}` } };
}

export function suggestionWork(store: Store): Readonly<Record<string, Work>> {
  // An agent's, the owner's and a device's suggestion are one work: the
  // suggestion is recorded as its caller's, so the same caller's same
  // suggestion while it waits is the waiting one.
  const suggest: Work = async ({ caller, input, now }) => {
    const by = whoOf(caller);
    if (by === null) {
      return invalid('A suggestion must say who made it.');
    }
    const plan = await planSuggest(store, { by, name: String(input.name), values: String(input.reach).split('\n') }, now);
    if (plan.receipt.result === 'invalid_input') {
      return invalid(plan.receipt.description);
    }
    return { ...onSuggestion(plan.receipt), answer: answerOf(plan.receipt), writes: plan.writes };
  };
  return {
    contact_suggest: suggest,
    contact_suggest_in: suggest,

    async contact_suggestion_list() {
      const suggestions = await listedSuggestions(store);
      return { answer: { result: 'listed', description: `${suggestions.length} ${suggestions.length === 1 ? 'suggestion waits' : 'suggestions wait'} for you.`, suggestions } };
    },

    async contact_suggestion_accept({ input, now }) {
      const id = String(input.suggestion);
      const person = input.person === undefined ? undefined : String(input.person);
      if ((input.to === 'person') !== (person !== undefined)) {
        return invalid('`person` is given with to=person, and only then.');
      }
      const plan = await planAccept(store, id, person === undefined ? { kind: 'new' } : { kind: 'person', person }, now);
      return { ...onSuggestion(plan.receipt), answer: answerOf(plan.receipt), writes: plan.writes };
    },

    async contact_suggestion_dismiss({ input, now }) {
      const id = String(input.suggestion);
      const plan = await planDismiss(store, id, now);
      return { ...onSuggestion(plan.receipt), answer: answerOf(plan.receipt), writes: plan.writes };
    },
  };
}
