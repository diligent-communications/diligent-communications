import type { BriefLineFrom } from '../../../contracts/brief-line.ts';
import type { Store } from '../../store/src/store.ts';

// Where each of these messages came from: its kind, and this install's ID for
// its account or phone, by Diligent's own ID. Nothing else of the message: no
// provider ID and no word. One query however many there are: the IDs go as
// one value. A message the list does not have is left out. It writes nothing.
export async function originOf(store: Store, ids: readonly string[]): Promise<Map<string, BriefLineFrom>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await store.rows<{ id: string } & BriefLineFrom>(
    'SELECT id, kind, account FROM sources_messages WHERE id IN (SELECT value FROM json_each(?))',
    JSON.stringify([...new Set(ids)]),
  );
  return new Map(rows.map(({ id, kind, account }) => [id, { kind, account }]));
}
