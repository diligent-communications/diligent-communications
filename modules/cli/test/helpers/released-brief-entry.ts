import { loadMadeUpBrief } from '../../../brief/test/helpers/made-up.ts';
import { PART_TABLES } from '../../../host/src/parts.ts';
import { openStore } from '../../../store/src/store.ts';

// Last schema step for each part in the released comparison (8bfdedb8).
const releasedEnds = new Map([
  ['store', 4], ['operations', 2], ['access', 7], ['brief', 10], ['links', 4], ['people', 3],
  ['sources', 35], ['sorting', 8], ['connections', 4], ['effects', 11], ['plans', 4], ['links_projects', 3],
]);
const releasedTables = PART_TABLES.flatMap(({ part, steps }) => {
  const end = releasedEnds.get(part);
  if (end === undefined) return [];
  if (steps.length < end) throw new Error(`Missing released schema steps for ${part}.`);
  return [{ part, steps: steps.slice(0, end) }];
});
if (releasedTables.length !== releasedEnds.size) throw new Error('Missing a released part.');

// A test-only Worker prepares the database through Wrangler's real binding.
// The candidate Worker is started separately after this worker is stopped.
export default {
  async fetch(request, { DB }): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/_test_seed_brief') return new Response(null, { status: 404 });
    const now = new Date();
    await openStore(DB, releasedTables, now);
    // People step 3 had only the base table write, without the directory view.
    const brief = await loadMadeUpBrief(DB, 'you', now, (person, at) => ({
      sql: 'INSERT INTO people (id, name, confirmed, made_at) VALUES (?, ?, ?, ?)',
      values: [person.id, person.name, person.confirmed, at.toISOString()],
    }));
    return Response.json({ matter: brief.matters.registration });
  },
} satisfies ExportedHandler<{ DB: D1Database }>;
