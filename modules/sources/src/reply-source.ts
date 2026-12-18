import type { Write } from '../../../contracts/operation.ts';
import { smsNumberOf } from '../../../contracts/sms-send.ts';
import { isProviderId } from '../../../contracts/source-message.ts';
import { isId } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { LIVE_CALL, LIVE_TEXT } from './sources.ts';

type TextOrigin = Readonly<{ line: string } & (
  | { thread: string; selected?: string }
  | { thread: null; message: string }
)>;

type CallOrigin = Readonly<{ message: string; via: 'missed' | 'voicemail' | null; revision: number }>;

type Party<Source> = { status: 'party'; number: string; source: Source; finalCheck: Write };
type NoParty<Status extends string> = { status: Status; number?: never };
type TextReplySource = Party<TextOrigin & { messages: number }>
  | NoParty<'invalid_source' | 'missing_source' | 'unsupported' | 'ambiguous'>
  | (NoParty<'incomplete'> & { reason: 'unavailable' | 'limit' });
type CallReplySource = Party<CallOrigin>
  | NoParty<'invalid_source' | 'missing_source' | 'unavailable'>
  | (NoParty<'no_number'> & { reason: 'missing' | 'invalid'; source: CallOrigin; finalCheck: Write });

const SHORT_THREAD_MESSAGES = 250;
const MAX_THREAD_MESSAGES = 4_096;
const MAX_LONG_THREAD_VARIANTS = 64;
const MAX_LONG_THREAD_EVIDENCE_BYTES = 512 * 1024;
// A short thread can still examine every spelling accepted by capture, even
// if both 500-character fields use six JSON bytes per character.
const MAX_SHORT_THREAD_EVIDENCE_BYTES = 1536 * 1024;

type TextEvidence = [message: string, sms: 0 | 1, direction: string | null, party: string | null,
  sender: string | null, removeAfter: string | null];

// First take the bounded range of known source rows, including any whose
// words have expired or gone. Their absence would hide gaps in the evidence.
// The join releases only live structured fields. The extra row proves overflow.
// Count encoded bytes before combining the entries into one exact snapshot.
function textEvidence(threaded: boolean): string {
  return `WITH entries AS MATERIALIZED (
            SELECT m.id, m.happened_at, json_array(m.id, substr(m.provider_id, 1, 4) = 'sms:', w.direction,
              w."with", CASE WHEN w.direction = 'in' THEN w.sender END, w.remove_after) AS entry
            FROM (
              SELECT id, kind, provider_id, happened_at, reachable FROM sources_messages
              WHERE kind = 'text' AND account = ? AND ${threaded ? 'thread = ?' : 'thread IS NULL AND id = ?'}
              ORDER BY happened_at DESC, id DESC LIMIT ${threaded ? MAX_THREAD_MESSAGES + 1 : 1}
            ) AS m LEFT JOIN sources_words AS w ON w.message = m.id AND ${LIVE_TEXT}
          )
          SELECT CASE
            WHEN count(*) > ${MAX_THREAD_MESSAGES} OR sum(octet_length(entry) + 1) + 1 >
              CASE WHEN count(*) <= ${SHORT_THREAD_MESSAGES} THEN ${MAX_SHORT_THREAD_EVIDENCE_BYTES}
                   ELSE ${MAX_LONG_THREAD_EVIDENCE_BYTES} END THEN ''
            ELSE (SELECT '[' || coalesce(group_concat(entry ORDER BY happened_at DESC, id DESC), '') || ']' FROM entries)
          END AS evidence FROM entries`;
}

const SELECTED_TEXT = `SELECT 1 FROM sources_messages
  WHERE id = ? AND kind = 'text' AND account = ? AND thread = ?`;

const CALL_EVIDENCE = `SELECT json_array(c.revision, json_extract(m.hints, '$[1]'), w.sender, w.remove_after) AS evidence
  FROM sources_messages AS m LEFT JOIN sources_calls AS c ON c.message = m.id
  LEFT JOIN sources_words AS w ON w.message = m.id AND ${LIVE_CALL}
  WHERE m.kind = 'call' AND m.id = ?`;

// Compare the same scoped, ordered evidence at the database clock, including
// any new or lost rows. This guard is internal and belongs last in a landing.
function stillEvidence(sql: string, keys: readonly string[], evidence: string): Write {
  return stillTrue(`SELECT 1 FROM (${sql}) WHERE evidence = ?`, [...keys, evidence]);
}

export async function textReplySource(store: Store, requested: TextOrigin): Promise<TextReplySource> {
  const origin = { ...requested };
  if (!isId(origin.line)) return { status: 'invalid_source' };
  const key = origin.thread === null ? origin.message : origin.thread;
  const selected = origin.thread === null ? undefined : origin.selected;
  if ((origin.thread === null ? !isId(key) : !isProviderId(key)) || (selected !== undefined && !isId(selected))) {
    return { status: 'invalid_source' };
  }

  const sql = textEvidence(origin.thread !== null);
  const keys = [origin.line, key];
  // Check the exact original and read the bounded parties in one snapshot.
  // A missing selection skips the party scan. Retention only affects the scan.
  const read = selected === undefined
    ? store.rows<{ evidence: string }>(sql, ...keys)
    : store.rows<{ evidence: string | null }>(
        `SELECT CASE WHEN EXISTS (${SELECTED_TEXT}) THEN (${sql}) END AS evidence`, selected, ...keys, ...keys,
      );
  const { evidence } = (await read)[0]!;
  if (evidence === null) return { status: 'missing_source' };
  if (evidence === '') return { status: 'incomplete', reason: 'limit' };
  const rows = JSON.parse(evidence) as TextEvidence[];
  if (rows.length === 0) return { status: 'missing_source' };
  if (rows.some(([, , , party]) => party === null)) return { status: 'incomplete', reason: 'unavailable' };

  let number: string | undefined;
  const variants = new Map<string, string>();
  for (const [, sms, direction, party, sender] of rows) {
    // MMS has no stored participant roster. An incoming sender corroborates
    // the other-party field when present. The outgoing sender is not a peer.
    if (sms !== 1 || (direction !== 'in' && direction !== 'out')) return { status: 'unsupported' };
    const variant = JSON.stringify([direction, party, sender]);
    let peer = variants.get(variant);
    if (peer === undefined) {
      const normalized = smsNumberOf(party);
      const from = sender === null || sender === '' ? normalized : smsNumberOf(sender);
      if (normalized === null || from === null) return { status: 'unsupported' };
      if (from !== normalized || (number !== undefined && number !== normalized)) return { status: 'ambiguous' };
      if (rows.length > SHORT_THREAD_MESSAGES && variants.size === MAX_LONG_THREAD_VARIANTS) {
        return { status: 'incomplete', reason: 'limit' };
      }
      variants.set(variant, normalized);
      peer = normalized;
    }
    number = peer;
  }
  // A proven party includes the whole thread, so its guard already covers the selected ID.
  return { status: 'party', number: number!, source: { ...origin, messages: rows.length }, finalCheck: stillEvidence(sql, keys, evidence) };
}

export async function callReplySource(store: Store, message: string): Promise<CallReplySource> {
  if (!isId(message)) return { status: 'invalid_source' };
  const [row] = await store.rows<{ evidence: string }>(CALL_EVIDENCE, message);
  if (row === undefined) return { status: 'missing_source' };
  const [revision, via, reported] = JSON.parse(row.evidence) as [number | null, CallOrigin['via'], string | null, string | null];
  if (revision === null || reported === null) return { status: 'unavailable' };
  const source = { message, via, revision };
  const finalCheck = stillEvidence(CALL_EVIDENCE, [message], row.evidence);
  const number = smsNumberOf(reported);
  return number === null
    ? { status: 'no_number', reason: reported === '' ? 'missing' : 'invalid', source, finalCheck }
    : { status: 'party', number, source, finalCheck };
}
