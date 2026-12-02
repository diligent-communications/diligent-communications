import { LINE_LABEL_LIMIT } from '../../../contracts/line.ts';
import type { Line } from '../../../contracts/line.ts';
import type { Operation, Work, Write } from '../../../contracts/operation.ts';
import { isId } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

export const linesStep = `CREATE TABLE sources_lines (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  number TEXT CHECK (length(number) BETWEEN 1 AND 40),
  device TEXT NOT NULL UNIQUE
) STRICT`;

// The device is a lasting binding. Removing the sign-in leaves the line.
export function captureLines(store: Store) {
  return {
    make(device: string, label: string): { id: string; write: Write } {
      const id = crypto.randomUUID().replaceAll('-', '');
      return { id, write: { sql: 'INSERT INTO sources_lines (id, label, device) VALUES (?, ?, ?)', values: [id, label, device] } };
    },
    async find(device: string): Promise<string | undefined> {
      return (await store.rows<{ id: string }>('SELECT id FROM sources_lines WHERE device = ?', device))[0]?.id;
    },
    holds(device: string, line: string): Write {
      return stillTrue('SELECT 1 FROM sources_lines WHERE device = ? AND id = ?', [device, line]);
    },
  };
}

export const lineOperations: readonly Operation[] = [
  {
    name: 'line_list',
    part: 'sources',
    meaning: 'List the lines on which texts and calls arrive.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The lines of this install.' },
  },
  {
    name: 'line_set',
    part: 'sources',
    meaning: 'Change the label of a line.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      line: { kind: 'text', meaning: 'The ID of the line.', required: true, max: 64 },
      label: { kind: 'text', meaning: 'The new label of the line.', required: true, max: LINE_LABEL_LIMIT },
    },
    results: { changed: 'The line has its new label.', unknown_line: 'No line has that ID.' },
  },
];

export function lineWork(store: Store): Readonly<Record<string, Work>> {
  return {
    async line_list() {
      const lines = await store.rows<Line>('SELECT id, label, number FROM sources_lines ORDER BY label, id');
      return { answer: { result: 'listed', description: 'The lines of this install.', lines } };
    },
    async line_set({ input }) {
      if (!isId(input.line)) {
        return { answer: { result: 'invalid_input', description: 'For `line_set`, `line` must be an ID.' } };
      }
      const line = (await store.rows<Line>('SELECT id, label, number FROM sources_lines WHERE id = ?', input.line))[0];
      if (line === undefined) {
        return { answer: { result: 'unknown_line', description: 'No line has that ID.' } };
      }
      const label = String(input.label);
      return {
        answer: { result: 'changed', description: 'The line has its new label.', line: { ...line, label } },
        on: `line:${line.id}`,
        writes: [
          stillTrue('SELECT 1 FROM sources_lines WHERE id = ? AND number IS ?', [line.id, line.number]),
          { sql: 'UPDATE sources_lines SET label = ? WHERE id = ?', values: [label, line.id] },
        ],
      };
    },
  };
}
