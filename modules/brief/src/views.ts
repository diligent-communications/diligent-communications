// The person's saved views of the Brief and their own fields on matters, with
// the values each matter holds. Every change here is the person's.
import { FIELD_LIMITS, asciiLower, isChoiceName, isFieldValue } from '../../../contracts/field.ts';
import type { Field, FieldChoice, FieldType } from '../../../contracts/field.ts';
import { isHistoryLine } from '../../../contracts/matter.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import type { Outcome, Work, Write } from '../../../contracts/operation.ts';
import { VIEW_LIMITS, isViewLayout } from '../../../contracts/view.ts';
import type { View, ViewLayout } from '../../../contracts/view.ts';
import { whoOf } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

// The grid's own columns a saved view may name, those it may sort by, and
// those it may group by. They are written out here, as the screen's grid has
// them, and the screen's test holds the two lists to each other.
export const VIEW_COLUMNS = ['matter', 'person', 'from', 'wait', 'lane', 'timing', 'owes', 'next', 'done', 'source'] as const;
export const VIEW_SORTS = ['matter', 'person', 'from', 'wait', 'lane', 'owes'] as const;
export const VIEW_GROUPS = ['lane', 'owes', 'person', 'from'] as const;

// A new ID for a view or a field: 16 lowercase hex digits from the runtime's
// own random generator.
function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function invalid(about: string, on?: string): Outcome {
  return { ...(on === undefined ? {} : { on }), answer: { result: 'invalid_input', description: `The input is not what this operation takes. ${about}` } };
}

// ---------------------------------------------------------------------------
// Fields and values.

type FieldRow = { id: string; version: number; name: string; type: FieldType; choices: string; archived: number };
const FIELD_ROW = 'id, version, name, type, choices, archived';

function fieldOf(row: FieldRow): Field {
  return { id: row.id, version: row.version, name: row.name, type: row.type, choices: JSON.parse(row.choices) as FieldChoice[], archived: row.archived === 1 };
}

// The values the matters hold in the fields that are not removed, by matter
// and then by field, in one read with the matters' IDs as one value. A matter
// with no value has no entry. A value of a removed field is kept and not shown.
export async function liveValuesOf(store: Store, matters: readonly string[]): Promise<Record<string, Record<string, string>>> {
  const rows = await store.rows<{ matter: string; field: string; value: string }>(
    'SELECT matter, field, value FROM brief_field_values WHERE matter IN (SELECT value FROM json_each(?1)) AND field IN (SELECT id FROM brief_fields WHERE archived = 0) ORDER BY matter, field',
    JSON.stringify(matters),
  );
  const values: Record<string, Record<string, string>> = {};
  for (const row of rows) {
    (values[row.matter] ??= {})[row.field] = row.value;
  }
  return values;
}

// The fields in use and the values the matters named hold in them, as two
// columns a read of the Brief or of a matter already makes adds to what it
// selects, so they cost no read of their own: `fields` and `field_values`,
// each JSON. `ids` is the SQL parameter that holds the matters' IDs as one
// JSON value.
export function fieldsAndValuesColumns(ids: string): string {
  return [
    `(SELECT json_group_array(json_object('id', id, 'version', version, 'name', name, 'type', type, 'choices', json(choices), 'archived', archived)) FROM (SELECT ${FIELD_ROW} FROM brief_fields WHERE archived = 0 ORDER BY made_at, id)) AS fields`,
    `(SELECT json_group_array(json_array(matter, field, value)) FROM (SELECT matter, field, value FROM brief_field_values WHERE matter IN (SELECT value FROM json_each(${ids})) AND field IN (SELECT id FROM brief_fields WHERE archived = 0) ORDER BY matter, field)) AS field_values`,
  ].join(', ');
}

// What those two columns hold: the fields, and the values by matter and then
// by field. A matter with none has no entry.
export function fieldsAndValuesOf(row: { fields: string; field_values: string }): { fields: Field[]; values: Record<string, Record<string, string>> } {
  const fields = (JSON.parse(row.fields) as (Omit<Field, 'archived'> & { archived: number })[]).map((field) => ({ ...field, archived: field.archived === 1 }));
  const values: Record<string, Record<string, string>> = {};
  for (const [matter, field, value] of JSON.parse(row.field_values) as [string, string, string][]) {
    (values[matter] ??= {})[field] = value;
  }
  return { fields, values };
}

// The lines of a list of choices, one choice to a line, checked: at most 20,
// each 1 to 40 characters, no two alike in the case of A to Z.
function choiceLines(text: string): string[] | null {
  const lines = text.split('\n');
  if (lines.length > FIELD_LIMITS.choices || !lines.every(isChoiceName) || new Set(lines.map(asciiLower)).size !== lines.length) {
    return null;
  }
  return lines;
}

const CHOICES_RULE = `\`choices\` must be 1 to ${FIELD_LIMITS.choices} lines, one choice to a line, each 1 to ${FIELD_LIMITS.choice} characters, no two alike.`;

const VALUE_RULES: Record<FieldType, string> = {
  text: `\`value\` must be 1 to ${FIELD_LIMITS.value} characters on one line, or empty.`,
  number: '`value` must be a number, such as 1200 or -3.25, with at most 13 digits before the point and 4 after it, or empty.',
  date: '`value` must be a real date written YYYY-MM-DD, or empty.',
  choice: '`value` must be the ID of one of the field\'s choices, such as c1, or empty.',
};

// The history line for a value set or cleared on a matter. A choice is named,
// not given by its ID.
function valueLine(field: Field, value: string): string {
  if (value === '') {
    return `The field "${field.name}" was cleared.`;
  }
  const shown = field.type === 'choice' ? field.choices.find((choice) => choice.id === value)!.name : value;
  return `The field "${field.name}" was set to ${shown}.`;
}

// ---------------------------------------------------------------------------
// Saved views.

type ViewRow = { id: string; version: number; name: string; layout: string; removed_at: string | null };
const VIEW_ROW = 'id, version, name, layout, removed_at';

function viewOf(row: ViewRow): View {
  return { id: row.id, version: row.version, name: row.name, layout: JSON.parse(row.layout) as ViewLayout };
}

type Checked = { layout: ViewLayout; text: string; guards: Write[] } | { problem: string };

// Whether JSON text names one key twice in one object. JSON.parse keeps only
// the last of them, so a layout could hide a member that is not allowed
// behind one that is. The text has parsed already, so it is valid JSON.
export function hasDuplicateKeys(text: string): boolean {
  const open: (Set<string> | null)[] = [];
  let expectKey = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char === '{') {
      open.push(new Set());
      expectKey = true;
    } else if (char === '[') {
      open.push(null);
    } else if (char === '}' || char === ']') {
      open.pop();
    } else if (char === ',') {
      expectKey = open.at(-1) instanceof Set;
    } else if (char === '"') {
      let end = at + 1;
      while (text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      const top = open.at(-1);
      if (expectKey && top instanceof Set) {
        const key = JSON.parse(text.slice(at, end + 1)) as string;
        if (top.has(key)) {
          return true;
        }
        top.add(key);
        expectKey = false;
      }
      at = end;
    }
  }
  return false;
}

// A layout from its JSON text, only when it is exactly a layout and every key
// in it is one a view may hold: the grid's own columns, those it sorts by and
// those it groups by, and the person's fields, by `f-` and the field's ID. A
// field named must exist, removed or not, and only a field of choices
// groups. Anything else is refused, never dropped. The layout is kept as the
// JSON this writes, which is checked against the limit again.
async function checkLayout(store: Store, text: string): Promise<Checked> {
  const rule = '`layout` must be a layout written as JSON: exactly `columns`, `sort` and `group`, holding only the keys a view may name.';
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { problem: rule };
  }
  if (!isViewLayout(parsed) || hasDuplicateKeys(text)) {
    return { problem: rule };
  }
  const keys = [...parsed.columns.map((column) => column.key), ...parsed.sort.map((one) => one.key), ...(parsed.group === '' ? [] : [parsed.group])];
  const named = [...new Set(keys.filter((key) => key.startsWith('f-')).map((key) => key.slice(2)))];
  const fields = new Map(
    named.length === 0
      ? []
      : (await store.rows<{ id: string; type: FieldType }>('SELECT id, type FROM brief_fields WHERE id IN (SELECT value FROM json_each(?1))', JSON.stringify(named))).map((row) => [row.id, row.type]),
  );
  const field = (key: string): boolean => key.startsWith('f-') && fields.has(key.slice(2));
  const ok =
    parsed.columns.every((column) => (VIEW_COLUMNS as readonly string[]).includes(column.key) || field(column.key)) &&
    parsed.sort.every((one) => (VIEW_SORTS as readonly string[]).includes(one.key) || field(one.key)) &&
    (parsed.group === '' || (VIEW_GROUPS as readonly string[]).includes(parsed.group) || (field(parsed.group) && fields.get(parsed.group.slice(2)) === 'choice'));
  // Kept, and compared, in one form: its members in one order, whatever order
  // they were sent in, so two layouts that mean the same are the same text.
  const layout: ViewLayout = {
    columns: parsed.columns.map((column) => ({
      key: column.key,
      ...(column.width === undefined ? {} : { width: column.width }),
      ...(column.hidden === true ? { hidden: true as const } : {}),
      ...(column.pin === undefined ? {} : { pin: column.pin }),
    })),
    sort: parsed.sort.map((one) => ({ key: one.key, dir: one.dir })),
    group: parsed.group,
  };
  const kept = JSON.stringify(layout);
  if (!ok || kept.length > VIEW_LIMITS.layout) {
    return { problem: rule };
  }
  // No operation deletes a field. The guard makes that a rule of this landing
  // rather than a fact about the others.
  const guards = named.length === 0 ? [] : [stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM brief_fields WHERE id IN (SELECT value FROM json_each(?))) = ?', [JSON.stringify(named), named.length])];
  return { layout, text: kept, guards };
}

// ---------------------------------------------------------------------------
// The work.

// `matterAt` reads a matter by its ID, as brief keeps it, with its values, and `stillAt` makes
// the guard that it is still at the version read. `historyWrite` makes one of
// its history lines. They are brief's own, handed in from brief.ts.
export type MatterRows = {
  // The matter with its values in the fields in use, read together.
  matterAt(id: string): Promise<{ matter: Matter; values: Record<string, string> } | undefined>;
  stillAt(matter: Matter): Write;
  historyWrite(matter: string, line: HistoryLine): Write;
};

export function viewsWork(store: Store, matters: MatterRows): Readonly<Record<string, Work>> {
  async function liveViews(): Promise<ViewRow[]> {
    return store.rows<ViewRow>(`SELECT ${VIEW_ROW} FROM brief_views WHERE removed_at IS NULL ORDER BY made_at, id`);
  }

  async function count(table: 'brief_views' | 'brief_fields'): Promise<number> {
    const [row] = await store.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
    return row?.n ?? 0;
  }

  async function fieldById(id: string): Promise<Field | undefined> {
    const [row] = await store.rows<FieldRow>(`SELECT ${FIELD_ROW} FROM brief_fields WHERE id = ?`, id);
    return row === undefined ? undefined : fieldOf(row);
  }

  const unknownView = (on?: string): Outcome => ({ ...(on === undefined ? {} : { on }), answer: { result: 'unknown_view', description: 'No saved view has that ID.' } });
  const unknownField = (on?: string): Outcome => ({ ...(on === undefined ? {} : { on }), answer: { result: 'unknown_field', description: 'No field has that ID.' } });

  return {
    async view_list() {
      const views = (await liveViews()).map(viewOf);
      return { answer: { result: 'listed', description: `${views.length} saved views.`, views } };
    },

    async view_save({ input, now }) {
      const name = String(input.name);
      if ((input.view === undefined) !== (input.version === undefined)) {
        return invalid('Give `view` and `version` together to change a view, or neither to make one.');
      }
      const checked = await checkLayout(store, String(input.layout));
      const on = input.view === undefined ? undefined : `view:${String(input.view)}`;
      const live = await liveViews();
      if (input.view !== undefined) {
        const [row] = await store.rows<ViewRow>(`SELECT ${VIEW_ROW} FROM brief_views WHERE id = ?`, String(input.view));
        const found = row !== undefined && row.removed_at === null;
        // A layout that is not one a view may hold is refused first, whatever
        // else is stale: the answer is about what was sent.
        if ('problem' in checked) {
          return invalid(checked.problem, found ? on : undefined);
        }
        if (!found) {
          return unknownView();
        }
        if (row.version !== input.version) {
          return { on, answer: { result: 'changed_since', description: `Someone changed this view first. It is now at version ${row.version}.`, view: viewOf(row) } };
        }
        if (row.name === name && row.layout === checked.text) {
          return { on, answer: { result: 'already_so', description: `The view "${name}" already has that name and layout.`, view: viewOf(row) } };
        }
        if (live.some((other) => other.id !== row.id && asciiLower(other.name) === asciiLower(name))) {
          return { on, answer: { result: 'name_taken', description: `Another saved view is called "${name}".` } };
        }
        const view: View = { id: row.id, version: row.version + 1, name, layout: checked.layout };
        return {
          on,
          answer: { result: 'saved', description: `The view "${name}" was saved.`, view },
          writes: [
            stillTrue('SELECT 1 FROM brief_views WHERE id = ? AND version = ? AND removed_at IS NULL', [row.id, row.version]),
            ...checked.guards,
            { sql: 'UPDATE brief_views SET version = ?, name = ?, layout = ? WHERE id = ? AND version = ?', values: [view.version, name, checked.text, row.id, row.version] },
          ],
        };
      }
      if ('problem' in checked) {
        return invalid(checked.problem);
      }
      if (live.some((other) => asciiLower(other.name) === asciiLower(name))) {
        return { answer: { result: 'name_taken', description: `A saved view is already called "${name}".` } };
      }
      if (live.length >= VIEW_LIMITS.live || (await count('brief_views')) >= VIEW_LIMITS.all) {
        return { answer: { result: 'too_many', description: `There may be at most ${VIEW_LIMITS.live} saved views, and ${VIEW_LIMITS.all} made in all.` } };
      }
      const view: View = { id: newId(), version: 1, name, layout: checked.layout };
      return {
        on: `view:${view.id}`,
        answer: { result: 'saved', description: `The view "${name}" was saved.`, view },
        writes: [
          // Two views made at once are counted together: the second lands only
          // while the first left room for it.
          stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM brief_views WHERE removed_at IS NULL) < ? AND (SELECT COUNT(*) FROM brief_views) < ?', [VIEW_LIMITS.live, VIEW_LIMITS.all]),
          ...checked.guards,
          { sql: 'INSERT INTO brief_views (id, version, name, layout, made_at, removed_at) VALUES (?, 1, ?, ?, ?, NULL)', values: [view.id, name, checked.text, now.toISOString()] },
        ],
      };
    },

    async view_remove({ input, now }) {
      const [row] = await store.rows<ViewRow>(`SELECT ${VIEW_ROW} FROM brief_views WHERE id = ?`, String(input.view));
      if (row === undefined || row.removed_at !== null) {
        return unknownView();
      }
      const on = `view:${row.id}`;
      if (row.version !== input.version) {
        return { on, answer: { result: 'changed_since', description: `Someone changed this view first. It is now at version ${row.version}.`, view: viewOf(row) } };
      }
      return {
        on,
        answer: { result: 'removed', description: `The view "${row.name}" was removed.`, view: row.id },
        writes: [
          stillTrue('SELECT 1 FROM brief_views WHERE id = ? AND version = ? AND removed_at IS NULL', [row.id, row.version]),
          { sql: 'UPDATE brief_views SET version = ?, removed_at = ? WHERE id = ? AND version = ?', values: [row.version + 1, now.toISOString(), row.id, row.version] },
        ],
      };
    },

    async field_list() {
      const fields = (await store.rows<FieldRow>(`SELECT ${FIELD_ROW} FROM brief_fields ORDER BY made_at, id`)).map(fieldOf);
      return { answer: { result: 'listed', description: `${fields.length} fields, removed ones included.`, fields } };
    },

    async field_add({ input, now }) {
      const name = String(input.name);
      const type = input.type as FieldType;
      let choices: FieldChoice[] = [];
      if (type === 'choice') {
        const lines = typeof input.choices === 'string' ? choiceLines(input.choices) : null;
        if (lines === null) {
          return invalid(CHOICES_RULE);
        }
        choices = lines.map((line, index) => ({ id: `c${index + 1}`, name: line }));
      } else if (input.choices !== undefined) {
        return invalid('`choices` is given with the type choice only.');
      }
      const live = await store.rows<{ name: string }>('SELECT name FROM brief_fields WHERE archived = 0');
      if (live.some((other) => asciiLower(other.name) === asciiLower(name))) {
        return { answer: { result: 'name_taken', description: `A field is already called "${name}".` } };
      }
      if (live.length >= FIELD_LIMITS.live || (await count('brief_fields')) >= FIELD_LIMITS.all) {
        return { answer: { result: 'too_many', description: `There may be at most ${FIELD_LIMITS.live} fields, and ${FIELD_LIMITS.all} made in all.` } };
      }
      const field: Field = { id: newId(), version: 1, name, type, choices, archived: false };
      return {
        on: `field:${field.id}`,
        answer: { result: 'added', description: `The field "${name}" was added.`, field },
        writes: [
          stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM brief_fields WHERE archived = 0) < ? AND (SELECT COUNT(*) FROM brief_fields) < ?', [FIELD_LIMITS.live, FIELD_LIMITS.all]),
          { sql: 'INSERT INTO brief_fields (id, version, name, type, choices, archived, made_at) VALUES (?, 1, ?, ?, ?, 0, ?)', values: [field.id, name, type, JSON.stringify(choices), now.toISOString()] },
        ],
      };
    },

    async field_change({ input }) {
      const field = await fieldById(String(input.field));
      if (field === undefined) {
        return unknownField();
      }
      const on = `field:${field.id}`;
      if (field.version !== input.version) {
        return { on, answer: { result: 'changed_since', description: `Someone changed this field first. It is now at version ${field.version}.`, field } };
      }
      if (input.name === undefined && input.choices === undefined && input.archived === undefined) {
        return invalid('Give at least one of `name`, `choices` or `archived`.', on);
      }
      const after: Field = { ...field, version: field.version + 1 };
      if (typeof input.name === 'string') {
        after.name = input.name;
      }
      if (typeof input.archived === 'boolean') {
        after.archived = input.archived;
      }
      if (typeof input.choices === 'string') {
        // Every choice stays, in its place, so no value can name a choice
        // that is gone: line n renames choice n, and lines after them add.
        const lines = field.type === 'choice' ? choiceLines(input.choices) : null;
        if (lines === null || lines.length < field.choices.length) {
          return invalid(field.type === 'choice' ? `${CHOICES_RULE} Each choice there is keeps its line, in its order; new ones follow.` : '`choices` is given for a field of choices only.', on);
        }
        after.choices = lines.map((line, index) => ({ id: field.choices[index]?.id ?? `c${index + 1}`, name: line }));
      }
      if (after.name === field.name && after.archived === field.archived && JSON.stringify(after.choices) === JSON.stringify(field.choices)) {
        return { on, answer: { result: 'already_so', description: `The field "${field.name}" already is as given.`, field } };
      }
      const writes: Write[] = [stillTrue('SELECT 1 FROM brief_fields WHERE id = ? AND version = ?', [field.id, field.version])];
      if (!after.archived && (after.name !== field.name || field.archived)) {
        const live = await store.rows<{ id: string; name: string }>('SELECT id, name FROM brief_fields WHERE archived = 0');
        if (live.some((other) => other.id !== field.id && asciiLower(other.name) === asciiLower(after.name))) {
          return { on, answer: { result: 'name_taken', description: `Another field is called "${after.name}".` } };
        }
        if (field.archived) {
          // Brought back: it counts among the fields not removed again.
          if (live.length >= FIELD_LIMITS.live) {
            return { on, answer: { result: 'too_many', description: `There may be at most ${FIELD_LIMITS.live} fields not removed.` } };
          }
          writes.push(stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM brief_fields WHERE archived = 0) < ?', [FIELD_LIMITS.live]));
        }
      }
      writes.push({
        sql: 'UPDATE brief_fields SET version = ?, name = ?, choices = ?, archived = ? WHERE id = ? AND version = ?',
        values: [after.version, after.name, JSON.stringify(after.choices), after.archived ? 1 : 0, field.id, field.version],
      });
      return { on, answer: { result: 'changed', description: `The field "${after.name}" was changed.`, field: after }, writes };
    },

    async matter_field_set({ caller, input, now }) {
      // The matter and its values come from one read, and every answer that
      // gives them back lands only while the matter is still at that version,
      // so what it says is true when it is given.
      const found = await matters.matterAt(String(input.matter));
      if (found === undefined) {
        return { answer: { result: 'unknown_matter', description: 'No matter has that ID.' } };
      }
      const { matter, values } = found;
      const on = `matter:${matter.id}`;
      if (input.version !== matter.version) {
        return { on, answer: { result: 'changed_since', description: `Someone changed this first. The matter is now at version ${matter.version}.`, matter, values }, writes: [matters.stillAt(matter)] };
      }
      const field = await fieldById(String(input.field));
      if (field === undefined) {
        return unknownField(on);
      }
      // The value is the field as it was shown: renamed, given choices or
      // removed since, it answers as changed, so a choice is never saved
      // under a name the person did not see.
      if (field.version !== input.field_version) {
        return {
          on,
          answer: { result: 'changed_since', description: `Someone changed the field "${field.name}" first. It is now at version ${field.version}.`, matter, values, field },
          writes: [matters.stillAt(matter), stillTrue('SELECT 1 FROM brief_fields WHERE id = ? AND version = ?', [field.id, field.version])],
        };
      }
      if (field.archived) {
        return invalid('That field was removed. Bring it back before setting it.', on);
      }
      const value = String(input.value);
      if (value !== '' && !isFieldValue(field, value)) {
        return invalid(VALUE_RULES[field.type], on);
      }
      if ((values[field.id] ?? '') === value) {
        return {
          on,
          answer: { result: 'already_so', description: `The field "${field.name}" already holds that.`, matter, values },
          // Already so only while the matter and the field are as read.
          writes: [matters.stillAt(matter), stillTrue('SELECT 1 FROM brief_fields WHERE id = ? AND version = ?', [field.id, field.version])],
        };
      }
      const after: Matter = { ...matter, version: matter.version + 1 };
      const afterValues = { ...values };
      if (value === '') {
        delete afterValues[field.id];
      } else {
        afterValues[field.id] = value;
      }
      const line: HistoryLine = { at: now.toISOString(), who: whoOf(caller)!, what: valueLine(field, value) };
      if (!isHistoryLine(line)) {
        return invalid(VALUE_RULES[field.type], on);
      }
      return {
        on,
        answer: { result: 'changed', description: `The field "${field.name}" was ${value === '' ? 'cleared' : 'set'} on the matter "${matter.title}".`, matter: after, values: afterValues },
        writes: [
          // Every value set raises the matter's version, so the value read
          // rests on the matter's version too. A field removed or changed in
          // between moves the field's own version.
          matters.stillAt(matter),
          stillTrue('SELECT 1 FROM brief_fields WHERE id = ? AND version = ?', [field.id, field.version]),
          value === ''
            ? { sql: 'DELETE FROM brief_field_values WHERE matter = ? AND field = ?', values: [matter.id, field.id] }
            : { sql: 'INSERT INTO brief_field_values (matter, field, value) VALUES (?, ?, ?) ON CONFLICT (matter, field) DO UPDATE SET value = excluded.value', values: [matter.id, field.id, value] },
          { sql: 'UPDATE brief_matters SET version = ? WHERE id = ? AND version = ?', values: [after.version, matter.id, matter.version] },
          matters.historyWrite(matter.id, line),
        ],
      };
    },
  };
}
