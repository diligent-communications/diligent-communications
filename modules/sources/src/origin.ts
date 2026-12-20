import type { BriefLineFrom } from '../../../contracts/brief-line.ts';
import type { Store } from '../../store/src/store.ts';

type Origin = BriefLineFrom & { via?: 'voicemail' };

// Where each of these messages came from: its kind, and this install's ID for
// its account or phone, by Diligent's own ID. Nothing else of the message: no
// provider ID and no word. One query however many there are: the IDs go as
// one value. A message the list does not have is left out. It writes nothing.
// Linked history can also ask for the voicemail label on a call.
export async function originOf(store: Store, ids: readonly string[], { voicemail = false } = {}): Promise<Map<string, Origin>> {
  if (ids.length === 0) {
    return new Map();
  }
  const label = voicemail ? ", CASE WHEN kind = 'call' THEN CASE json_extract(hints, '$[1]') WHEN 'voicemail' THEN 'voicemail' END END AS via" : '';
  const rows = await store.rows<{ id: string; via?: 'voicemail' | null } & BriefLineFrom>(
    `SELECT id, kind, account${label} FROM sources_messages WHERE id IN (SELECT value FROM json_each(?))`,
    JSON.stringify([...new Set(ids)]),
  );
  return new Map(rows.map(({ id, kind, account, via }) => [
    id,
    kind === 'call'
      ? { kind, account, ...(via === 'voicemail' ? { via } : {}) }
      : { kind, account },
  ]));
}
