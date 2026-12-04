import type { HistoryLine } from '../../../contracts/matter.ts';
import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isUtcTime } from '../../../contracts/record-fields.ts';
import { isId, isWho, whoOf } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';

// A Brief matter's link to a project. It is kept in a table of its own beside
// `links`, so the message and person links, their table and its steps stay as
// they are. A matter is on one project at most at a time; a project has any
// number of matters. A link is never deleted: taking a matter off its project
// marks the link removed and keeps the row. A rename or a close of the
// project leaves the link as it is, on the same ID.
export const projectLinksTables: Tables = {
  part: 'links_projects',
  steps: [
    `CREATE TABLE links_projects (
      id TEXT PRIMARY KEY,
      matter TEXT NOT NULL,
      project TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active', 'removed')),
      made_by TEXT NOT NULL,
      made_at TEXT NOT NULL,
      removed_by TEXT,
      removed_at TEXT,
      CHECK ((state = 'removed') = (removed_by IS NOT NULL AND removed_at IS NOT NULL)),
      CHECK ((removed_by IS NULL) = (removed_at IS NULL))
    ) STRICT`,
    "CREATE UNIQUE INDEX links_projects_matter_in_force ON links_projects (matter) WHERE state = 'active'",
    'CREATE INDEX links_projects_by_project ON links_projects (project, state)',
  ],
};

export type ProjectLink = {
  id: string;
  matter: string;
  project: string;
  state: 'active' | 'removed';
  made_by: Who;
  made_at: string;
  removed_by: Who | null;
  removed_at: string | null;
};

// The two ends, as the parts that own them give them. Links reads no other
// part: the program hands these in. Brief gives the matter end and Plans the
// project end.
export type MatterEnd = { id: string; title: string };
export type ProjectEnd = { id: string; name: string; state: 'open' | 'closed' };

export type MatterEnds = {
  // One matter, or nothing when no matter has that ID.
  matter(id: string): Promise<MatterEnd | undefined>;
  // The matters with these IDs, in one query, leaving out an ID none has.
  matters(ids: readonly string[]): Promise<MatterEnd[]>;
  // A write that makes the landing clash unless the matter is still there.
  stillMatter(id: string): Write;
};

export type ProjectEnds = {
  // One project, open or closed, or nothing when no project has that ID. A
  // goal's ID is no project.
  project(id: string): Promise<ProjectEnd | undefined>;
  // The projects with these IDs, in one query, leaving out an ID none has.
  projects(ids: readonly string[]): Promise<ProjectEnd[]>;
  // A write that makes the landing clash unless the project is still open.
  stillOpenProject(id: string): Write;
};

const COLUMNS = 'id, matter, project, state, made_by, made_at, removed_by, removed_at';

export function isProjectLink(value: unknown): value is ProjectLink {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const link = value as Record<string, unknown>;
  const removed = link.state === 'removed';
  return (
    isId(link.id) &&
    isId(link.matter) &&
    isId(link.project) &&
    (link.state === 'active' || removed) &&
    isWho(link.made_by) &&
    isUtcTime(link.made_at) &&
    (removed ? isWho(link.removed_by) && isUtcTime(link.removed_at) : link.removed_by === null && link.removed_at === null)
  );
}

// The write that adds one project link. A value that is not exactly one is
// refused here, before it can be written.
export function projectLinkWrite(link: ProjectLink): Write {
  if (!isProjectLink(link)) {
    throw new TypeError('A project link must be exactly: id, matter, project, state, made_by, made_at, removed_by, removed_at.');
  }
  return {
    sql: `INSERT INTO links_projects (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    values: [link.id, link.matter, link.project, link.state, link.made_by, link.made_at, link.removed_by, link.removed_at],
  };
}

export function newProjectLinkId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function projectLinkById(store: Store, id: string): Promise<ProjectLink | undefined> {
  const [found] = await store.rows<ProjectLink>(`SELECT ${COLUMNS} FROM links_projects WHERE id = ?`, id);
  return found;
}

// The project link in force of one matter, if it has one.
export async function projectOfMatter(store: Store, matter: string): Promise<ProjectLink | undefined> {
  const [found] = await store.rows<ProjectLink>(`SELECT ${COLUMNS} FROM links_projects WHERE matter = ? AND state = 'active'`, matter);
  return found;
}

// Every project link of one matter, removed ones included, oldest first, for
// the matter's history.
export async function projectLinksOfMatter(store: Store, matter: string): Promise<ProjectLink[]> {
  return store.rows<ProjectLink>(`SELECT ${COLUMNS} FROM links_projects WHERE matter = ? ORDER BY made_at, rowid`, matter);
}

// The matters in force on one project, oldest link first. One query.
export async function mattersOfProject(store: Store, project: string): Promise<ProjectLink[]> {
  return store.rows<ProjectLink>(`SELECT ${COLUMNS} FROM links_projects WHERE project = ? AND state = 'active' ORDER BY made_at, rowid`, project);
}

// The project links in force of these matters, for the Brief's rows. One
// query however many there are: their IDs go as one value.
export async function projectsOfMatters(store: Store, matters: readonly string[]): Promise<ProjectLink[]> {
  const unique = [...new Set(matters)];
  if (unique.length === 0) {
    return [];
  }
  return store.rows<ProjectLink>(
    `SELECT ${COLUMNS} FROM links_projects WHERE state = 'active' AND matter IN (SELECT value FROM json_each(?)) ORDER BY made_at, rowid`,
    JSON.stringify(unique),
  );
}

function unchanged(link: ProjectLink): Write {
  return stillTrue('SELECT 1 FROM links_projects WHERE id = ? AND state = ?', [link.id, link.state]);
}

function removeWrite(link: ProjectLink, who: Who, at: string): Write {
  return { sql: "UPDATE links_projects SET state = 'removed', removed_by = ?, removed_at = ? WHERE id = ?", values: [who, at, link.id] };
}

// The dated lines a matter's project links add to its history. `names` are
// the projects' names as they are now, so a renamed project reads by its new
// name; one not given reads as "a project".
export function projectLinkHistory(links: readonly ProjectLink[], names: ReadonlyMap<string, string>): HistoryLine[] {
  const lines: HistoryLine[] = [];
  for (const link of links) {
    const name = names.get(link.project);
    const project = name === undefined ? 'a project' : `the project "${name}"`;
    lines.push({ at: link.made_at, who: link.made_by, what: `This matter was linked to ${project}.` });
    if (link.removed_by !== null && link.removed_at !== null) {
      lines.push({ at: link.removed_at, who: link.removed_by, what: `This matter was taken off ${project}.` });
    }
  }
  return lines;
}

// What a matter's history reads of its project links: every link the matter
// has had, removed ones included, each project by the name it has now, or as
// "a project" when no project has that ID. One query for the links and one for
// their projects. Brief takes this from the program, so it reads no Links or
// Plans table of its own.
export type ProjectHistoryOf = (matter: string) => Promise<HistoryLine[]>;

export function projectLinkHistoryOf(store: Store, projects: Pick<ProjectEnds, 'projects'>): ProjectHistoryOf {
  return async (matter) => {
    const links = await projectLinksOfMatter(store, matter);
    if (links.length === 0) {
      return [];
    }
    const named = await projects.projects([...new Set(links.map((link) => link.project))]);
    return projectLinkHistory(links, new Map(named.map((project) => [project.id, project.name])));
  };
}

const matterField = { kind: 'text', meaning: 'The ID of the matter.', required: true, max: 64 } as const;
const projectField = { kind: 'text', meaning: 'The ID of the project.', required: true, max: 64 } as const;
// The link the caller last read the matter on, so a choice made on an old
// reading moves nothing. Left out, the matter is put on the project whatever
// it is on now.
const fromField = {
  kind: 'text',
  meaning: 'The ID of the project link in force when the matter was read, or none when it was on no project. When the matter is otherwise now, nothing changes and the answer is changed_since with the link in force now.',
  required: false,
  min: 1,
  max: 64,
} as const;
const NO_LINK = 'none';

// The operations of a matter's project link, as the operations list will show
// them. The person links and takes off; anyone who may read reads.
export const projectLinkOperations: readonly Operation[] = [
  {
    name: 'link_set_project',
    part: 'links',
    meaning: "Put a matter on an open project. A project the matter was on is replaced, and that link is marked removed and kept.",
    level: 'you',
    changes: true,
    request_id: true,
    input: { matter: matterField, project: projectField, from: fromField },
    results: {
      project_set: 'The matter is on the project.',
      already_so: 'The matter was already on that project.',
      unknown_matter: 'No matter has that ID.',
      unknown_project: 'No project has that ID.',
      project_closed: 'The project is closed.',
    },
  },
  {
    name: 'link_remove_project',
    part: 'links',
    meaning: 'Take a matter off its project. The link is marked removed and kept.',
    level: 'you',
    changes: true,
    request_id: true,
    input: { link: { kind: 'text', meaning: 'The ID of the project link.', required: true, max: 64 } },
    results: {
      removed: 'The project link was marked removed.',
      already_so: 'The project link was already removed.',
      unknown_link: 'No project link has that ID.',
    },
  },
  {
    name: 'link_matter_project',
    part: 'links',
    meaning: 'The project a matter is on, as the project now is.',
    level: 'read',
    changes: false,
    request_id: false,
    input: { matter: matterField },
    results: {
      project: 'The matter is on this project.',
      no_project: 'The matter is on no project.',
      unknown_matter: 'No matter has that ID.',
    },
  },
  {
    name: 'link_project_matters',
    part: 'links',
    meaning: 'The matters on a project, open or closed, each by its ID and title, to open again with its Source.',
    level: 'read',
    changes: false,
    request_id: false,
    input: { project: projectField },
    results: {
      matters: 'The matters on the project, oldest link first.',
      unknown_project: 'No project has that ID.',
    },
  },
];

export function projectLinkWork(store: Store, ends: { matters: MatterEnds; projects: ProjectEnds }): Readonly<Record<string, Work>> {
  const unknownMatter: Outcome = { answer: { result: 'unknown_matter', description: 'No matter has that ID.' } };
  const unknownProject: Outcome = { answer: { result: 'unknown_project', description: 'No project has that ID.' } };

  return {
    async link_set_project({ caller, input, now }) {
      const matter = await ends.matters.matter(String(input.matter));
      if (matter === undefined) {
        return unknownMatter;
      }
      const on = `matter:${matter.id}`;
      const project = await ends.projects.project(String(input.project));
      if (project === undefined) {
        return { ...unknownProject, on };
      }
      const current = await projectOfMatter(store, matter.id);
      // Read on another link, or on none: nothing changes, and the caller is
      // given the link in force now. The landing below holds the same reading,
      // so a link changed after this read refuses it, and the door reads again.
      if (input.from !== undefined && String(input.from) !== (current?.id ?? NO_LINK)) {
        const fresh = current === undefined ? undefined : await ends.projects.project(current.project);
        const where = current === undefined ? 'on no project' : fresh === undefined ? 'on a project' : `on the project "${fresh.name}"`;
        return {
          on,
          answer: { result: 'changed_since', description: `Someone changed this first. The matter "${matter.title}" is now ${where}.`, link: current ?? null, project: fresh ?? null },
        };
      }
      if (current?.project === project.id) {
        return { on, answer: { result: 'already_so', description: `The matter "${matter.title}" is already on the project "${project.name}".`, link: current, project } };
      }
      if (project.state === 'closed') {
        return { on, answer: { result: 'project_closed', description: `The project "${project.name}" is closed.`, project } };
      }
      const who = whoOf(caller)!;
      const at = now.toISOString();
      const link: ProjectLink = { id: newProjectLinkId(), matter: matter.id, project: project.id, state: 'active', made_by: who, made_at: at, removed_by: null, removed_at: null };
      // Both ends must still be there, the project still open, and a link the
      // matter had still in force, as the landing lands. The index on matters
      // in force refuses a second link landed in between.
      const writes: Write[] = [
        ends.matters.stillMatter(matter.id),
        ends.projects.stillOpenProject(project.id),
        ...(current === undefined ? [] : [unchanged(current), removeWrite(current, who, at)]),
        projectLinkWrite(link),
      ];
      const replaced = current === undefined ? null : { ...current, state: 'removed' as const, removed_by: who, removed_at: at };
      return {
        on,
        answer: { result: 'project_set', description: `The matter "${matter.title}" is on the project "${project.name}".`, link, project, replaced },
        writes,
      };
    },

    async link_remove_project({ caller, input, now }) {
      const link = await projectLinkById(store, String(input.link));
      if (link === undefined) {
        return { answer: { result: 'unknown_link', description: 'No project link has that ID.' } };
      }
      const on = `matter:${link.matter}`;
      if (link.state === 'removed') {
        return { on, answer: { result: 'already_so', description: 'That project link was already removed.', link } };
      }
      const who = whoOf(caller)!;
      const at = now.toISOString();
      const removed: ProjectLink = { ...link, state: 'removed', removed_by: who, removed_at: at };
      return {
        on,
        answer: { result: 'removed', description: 'The matter was taken off the project. The link is kept.', link: removed },
        writes: [unchanged(link), removeWrite(link, who, at)],
      };
    },

    async link_matter_project({ input }) {
      const matter = await ends.matters.matter(String(input.matter));
      if (matter === undefined) {
        return unknownMatter;
      }
      const link = await projectOfMatter(store, matter.id);
      const project = link === undefined ? undefined : await ends.projects.project(link.project);
      if (link === undefined || project === undefined) {
        return { answer: { result: 'no_project', description: `The matter "${matter.title}" is on no project.`, matter } };
      }
      return { answer: { result: 'project', description: `The matter "${matter.title}" is on the project "${project.name}".`, matter, link, project } };
    },

    async link_project_matters({ input }) {
      const project = await ends.projects.project(String(input.project));
      if (project === undefined) {
        return unknownProject;
      }
      const links = await mattersOfProject(store, project.id);
      const titles = new Map((await ends.matters.matters(links.map((link) => link.matter))).map((matter) => [matter.id, matter.title]));
      const matters = links.flatMap((link) => {
        const title = titles.get(link.matter);
        return title === undefined ? [] : [{ id: link.matter, title, link: link.id }];
      });
      return { answer: { result: 'matters', description: `${matters.length} matters on the project "${project.name}".`, project, matters } };
    },
  };
}
