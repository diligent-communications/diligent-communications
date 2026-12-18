import type { Write } from '../../../contracts/operation.ts';
import { isReach } from '../../../contracts/reach.ts';
import { smsNumberOf } from '../../../contracts/sms-send.ts';
import { isId } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

type SavedSmsPhone = Readonly<{
  person: string;
  method: string;
  shown: string;
  number: string;
  savedAt: string;
  suggestion: Readonly<{ id: string; madeBy: string }> | null;
}>;

type Listed = Readonly<{ status: 'listed'; person: string; choices: readonly SavedSmsPhone[] }>;
type SavedSmsPhones = Listed | { status: 'missing_person' } | { status: 'incomplete' };
type Selection = Pick<SavedSmsPhone, 'person' | 'method' | 'number'>;
type SuggestionRow = [id: string, state: string | null, person: string | null, madeBy: string | null];
type MethodRow = [id: string, key: string, shown: string, savedAt: string, suggestions: SuggestionRow[]] | null;

const MAX_METHODS = 100;

// Bound the indexed range by person and key before looking at provenance.
// Null entries count against the bound without reading mail into the result.
// A method added by an accept has one association. A second detects ambiguity.
const SAVED_EVIDENCE = `SELECT (
    SELECT json_group_array(CASE WHEN r.kind = 'phone' AND r.made_by = 'you' THEN
      json_array(r.id, r.key, r.shown, r.made_at, (
        SELECT json_group_array(json_array(suggestion, state, person, made_by)) FROM (
          SELECT added.suggestion, s.state, s.person, s.made_by
          FROM people_suggestion_reach AS added
          LEFT JOIN people_suggestions AS s ON s.id = added.suggestion
          WHERE added.reach = r.id LIMIT 2
        )
      )) END ORDER BY r.key)
    FROM (SELECT id, key, kind, shown, made_at, made_by FROM people_reach
          WHERE person = p.id ORDER BY key LIMIT ${MAX_METHODS + 1}) AS r
  ) AS evidence FROM people AS p WHERE p.id = ?`;

async function read(store: Store, person: string): Promise<{ result: SavedSmsPhones; evidence?: string }> {
  if (!isId(person)) return { result: { status: 'missing_person' } };
  const [row] = await store.rows<{ evidence: string }>(SAVED_EVIDENCE, person);
  if (row === undefined) return { result: { status: 'missing_person' } };
  const methods = JSON.parse(row.evidence) as MethodRow[];
  if (methods.length > MAX_METHODS) return { result: { status: 'incomplete' } };

  const choices: SavedSmsPhone[] = [];
  for (const method of methods) {
    if (method === null) continue;
    const [id, key, shown, savedAt, suggestions] = method;
    const number = smsNumberOf(shown);
    if (number === null || key !== `e164:${number}` || !isReach({ id, person, kind: 'phone', shown, key })) continue;
    if (suggestions.length > 1) continue;
    const [accepted] = suggestions;
    let suggestion: SavedSmsPhone['suggestion'] = null;
    if (accepted !== undefined) {
      const [id, state, holder, madeBy] = accepted;
      if (state !== 'accepted' || holder !== person || madeBy === null) continue;
      suggestion = { id, madeBy };
    }
    choices.push({ person, method: id, shown, number, savedAt, suggestion });
  }
  return { result: { status: 'listed', person, choices }, evidence: row.evidence };
}

// The Brief caller provides the exact person ID and enforces owner access.
export async function savedSmsPhones(store: Store, person: string): Promise<SavedSmsPhones> {
  return (await read(store, person)).result;
}

function sameChoice(before: SavedSmsPhone, after: SavedSmsPhone): boolean {
  return before.person === after.person && before.method === after.method && before.number === after.number &&
    before.shown === after.shown && before.savedAt === after.savedAt &&
    before.suggestion?.id === after.suggestion?.id && before.suggestion?.madeBy === after.suggestion?.madeBy;
}

// Re-read the reviewed choices and the exact selection. End the caller's
// landing with finalCheck so a conflicting write rolls the whole action back.
export async function recheckSavedSmsPhone(store: Store, reviewed: Listed, selected: Selection):
    Promise<{ choice: SavedSmsPhone; finalCheck: Write } | null> {
  const { person, method, number } = selected;
  if (person !== reviewed.person) return null;
  const { result, evidence } = await read(store, person);
  if (result.status !== 'listed' || evidence === undefined || result.choices.length !== reviewed.choices.length ||
      !result.choices.every((choice, index) => sameChoice(reviewed.choices[index]!, choice))) return null;

  const choice = result.choices.find((current) => current.method === method && current.number === number);
  return choice === undefined ? null : {
    choice,
    finalCheck: stillTrue(`SELECT 1 FROM (${SAVED_EVIDENCE}) WHERE evidence = ?`, [person, evidence]),
  };
}
