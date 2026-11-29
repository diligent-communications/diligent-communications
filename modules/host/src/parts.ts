// The parts the program is made of: each part's tables, and the work behind
// each operation. Stated once, for the running program and for tests that
// open the door themselves.
import type { Access } from '../../access/src/access.ts';
import { accessTables } from '../../access/src/access.ts';
import { briefTables, briefWork } from '../../brief/src/brief.ts';
import { connectionsTables, openConnections } from '../../connections/src/connections.ts';
import type { Connections } from '../../connections/src/connections.ts';
import { noGoogleYet } from '../../connections/src/google.ts';
import { linksTables, linksWork } from '../../links/src/links.ts';
import { operationsTables } from '../../operations/src/door.ts';
import { peopleTables, peopleWork } from '../../people/src/people.ts';
import { sortingTables, sortingWork } from '../../sorting/src/sorting.ts';
import { sourcesWork } from '../../sources/src/operations.ts';
import { sourcesTables } from '../../sources/src/sources.ts';
import { storeTables, storeWork } from '../../store/src/activity.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import type { Work } from '../../../contracts/operation.ts';
import type { Reader } from '../../../contracts/source-message.ts';

export const PART_TABLES: readonly Tables[] = [storeTables, operationsTables, accessTables, briefTables, linksTables, peopleTables, sourcesTables, sortingTables, connectionsTables];

// The work of every listed operation, with access's own as given. `reader`
// is what reads one message's words at its source, for sorting. Connections
// are as given too. A test that gives none has connections with no key and no
// way to reach Google, so they connect nothing.
export function partsWork(
  store: Store,
  access: Access,
  reader: Reader,
  connections: Connections = openConnections({ store, key: null, google: noGoogleYet, returnTo: null }),
): Readonly<Record<string, Work>> {
  return {
    ...access.work,
    ...storeWork(store),
    ...briefWork(store),
    ...linksWork(store),
    ...peopleWork(store),
    ...sortingWork(store, reader),
    ...connections.work,
    ...sourcesWork(store, connections),
  };
}
