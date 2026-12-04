// The matter end of a project link, read from brief's own table. This is what
// brief hands Links when the program wires project links: brief knows its
// matters, and Links reads no other part. Test code only, until brief's own
// source gives the same three.
import { stillTrue } from '../../../store/src/store.ts';
import type { Store } from '../../../store/src/store.ts';
import type { MatterEnd, MatterEnds } from '../../src/projects.ts';

export function briefMatterEnds(store: Store): MatterEnds {
  return {
    async matter(id) {
      const [found] = await store.rows<MatterEnd>('SELECT id, title FROM brief_matters WHERE id = ?', id);
      return found;
    },
    async matters(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) {
        return [];
      }
      return store.rows<MatterEnd>('SELECT id, title FROM brief_matters WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(unique));
    },
    stillMatter: (id) => stillTrue('SELECT 1 FROM brief_matters WHERE id = ?', [id]),
  };
}
