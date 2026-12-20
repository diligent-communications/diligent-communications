import type { CallDirection } from '../../../contracts/kept-words.ts';
import type { Operation, Work } from '../../../contracts/operation.ts';
import { isId } from '../../../contracts/who.ts';
import type { Store } from '../../store/src/store.ts';
import { MAX_REVISION } from './call-add.ts';
import { LIVE_CALL, messageById, stillReturnableCalls } from './sources.ts';

const PAGE = 30;
const idField = { kind: 'text', max: 64 } as const;

export const callReadOperations = [
  {
    name: 'call_list', part: 'sources', meaning: 'List retained calls newest first, with a short transcript preview.',
    level: 'prepare', changes: false, request_id: false,
    input: { before: { ...idField, required: false, meaning: 'The next page cursor from the previous answer.' } },
    results: { listed: 'The retained calls on this page.' },
  },
  {
    name: 'call_get', part: 'sources', meaning: 'Read one call and its current retained transcript.',
    level: 'prepare', changes: false, request_id: false,
    input: {
      message: { ...idField, required: true, meaning: "Diligent's source ID for the call." },
      revision: { kind: 'count', required: false, min: 0, max: MAX_REVISION, meaning: 'The exact revision checked by source_open, when opening a checked original.' },
    },
    results: {
      call: 'The retained call.', gone: 'The call is no longer available.', unknown_call: 'No call has that ID.',
      revision_changed: 'The checked transcript changed. Check the original again.',
    },
  },
] as const satisfies readonly Operation[];

type Matter = { id: string; title: string };
type CallRow = {
  message: string;
  line: string;
  happened_at: string;
  direction: CallDirection;
  via: 'missed' | 'voicemail' | null;
  with: string;
  number: string;
  duration_seconds: number | null;
  revision: number;
};

const COLUMNS = `m.id AS message, m.account AS line, m.happened_at, w.direction, json_extract(m.hints, '$[1]') AS via,
  w."with", w.sender AS number, c.duration_seconds, c.revision`;
const FROM = `FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id JOIN sources_calls AS c ON c.message = m.id`;

export function callReadWork(store: Store, linkedMatters: (ids: readonly string[]) => Promise<ReadonlyMap<string, Matter>>): Record<string, Work> {
  return {
    async call_list({ input }) {
      const before = input.before;
      if (before !== undefined && !isId(before)) return { answer: { result: 'invalid_input', description: 'Use the page cursor from call_list.' } };
      const cursor = before === undefined ? '' : 'AND (m.happened_at, m.id) < (SELECT happened_at, id FROM sources_messages WHERE id = ? AND kind = \'call\')';
      const rows = await store.rows<CallRow & { preview: string }>(
        `SELECT ${COLUMNS}, substr(w.words, 1, 200) AS preview ${FROM}
         WHERE ${LIVE_CALL} ${cursor} ORDER BY m.happened_at DESC, m.id DESC LIMIT ?`,
        ...(before === undefined ? [PAGE + 1] : [before, PAGE + 1]),
      );
      const page = rows.slice(0, PAGE);
      const matters = await linkedMatters(page.map(({ message }) => message));
      return {
        answer: {
          result: 'listed', description: 'The retained calls on this page.',
          calls: page.map((row) => ({ ...row, matter: matters.get(row.message) ?? null })),
          next: rows.length > PAGE ? page.at(-1)!.message : null,
        },
        ...(page.length === 0 ? {} : { finalCheck: stillReturnableCalls(new Map(page.map((row) => [row.message, row]))) }),
      };
    },
    async call_get({ input }) {
      if (!isId(input.message)) return { answer: { result: 'invalid_input', description: 'Give a call source ID.' } };
      const id = input.message;
      const [row] = await store.rows<CallRow & { provider_id: string; words: string; words_by: string }>(
        `SELECT ${COLUMNS}, m.provider_id, w.words, w.words_by ${FROM} WHERE m.id = ? AND ${LIVE_CALL}`, id,
      );
      if (row === undefined) {
        const existing = await messageById(store, id);
        return existing?.kind === 'call'
          ? { answer: { result: 'gone', description: 'The call is no longer available.' } }
          : { answer: { result: 'unknown_call', description: 'No call has that ID.' } };
      }
      if (input.revision !== undefined && row.revision !== input.revision) {
        return { answer: { result: 'revision_changed', description: 'The checked transcript changed. Check the original again.' } };
      }
      const matter = (await linkedMatters([id])).get(id) ?? null;
      return {
        answer: { result: 'call', description: 'The retained call.', call: { ...row, matter } },
        finalCheck: stillReturnableCalls(new Map([[id, row]])),
      };
    },
  };
}
