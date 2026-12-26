import { isSmsOrigin, smsHash as digest, smsNumberOf } from '../../../contracts/sms-send.ts';
import type { SmsSendingIdentity } from '../../../contracts/sms-send.ts';
import type { Write } from '../../../contracts/operation.ts';
import type { SmsResolution, SmsSelection } from '../../effects/src/sms-preview.ts';
import { recheckSavedSmsPhone, savedSmsPhones } from '../../people/src/saved-sms-phones.ts';
import { callReplySource, textReplySource } from '../../sources/src/reply-source.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

const pairsSql = `SELECT l.id AS line, l.label, l.number, d.id AS phone, d.fingerprint FROM sources_lines l
  JOIN access_devices d ON d.id = l.device
  WHERE d.kind = 'phone' AND d.is_on = 1 AND d.texts = 1 AND d.fingerprint IS NOT NULL`;
const pairSql = `${pairsSql} AND l.id = ?`;
const linkedSql = "SELECT 1 FROM links WHERE matter = ? AND message = ? AND kind = 'message' AND state = 'active'";
const sourceSql = 'SELECT account, thread FROM sources_messages WHERE id = ? AND kind = ?';
const contactSql = `SELECT p.id, p.name FROM links l JOIN people p ON p.id = l.person
  WHERE l.matter = ? AND l.kind = 'person' AND l.state = 'active'
  AND (l.made_by = 'you' OR l.accepted_by = 'you') AND p.confirmed = 'yes'
  ORDER BY p.id LIMIT 2`;

type Pair = { line: string; phone: string; fingerprint: string; number: string | null; label: string };

async function pairedSender(row: Pair) {
  const { line } = row;
  const sender: SmsSendingIdentity = { line: row.line, phone: row.phone, sender_binding: await digest(['sms pairing v2', row.fingerprint, line, row.phone]) };
  return { sender, guard: stillTrue(`SELECT 1 FROM (${pairSql}) WHERE phone = ? AND fingerprint = ?`, [line, row.phone, row.fingerprint]) };
}

type Origin = SmsSelection['origin'];

async function originalBinding(origin: Origin, originalLine: string) {
  const source = origin.kind === 'call' ? ['call', origin.call]
    : ['text', originalLine, origin.thread ?? origin.message];
  return { key: await digest(source), line: originalLine };
}

async function originalFromInput(store: Store, input: Record<string, unknown>) {
  const { thread, message, matter, call, origin } = input;
  const line = input.source_line ?? input.line;
  if (origin === 'conversation' && typeof line === 'string') {
    if (typeof thread === 'string') return { line, origin: { kind: origin, thread } satisfies Origin };
    if (typeof message === 'string') return { line, origin: { kind: origin, message } satisfies Origin };
  }
  if (origin === 'call' && typeof call === 'string') {
    return { line: undefined, origin: typeof matter === 'string' ? { kind: origin, matter, call } : { kind: origin, call } } satisfies
      { line: undefined; origin: Origin };
  }
  if (origin !== 'brief_text' || typeof matter !== 'string' || typeof message !== 'string') return null;
  const [source] = await store.rows<{ thread: string | null }>(sourceSql, message, 'text');
  return source ? { line: undefined, origin: { kind: origin, matter, message, thread: source.thread } satisfies Origin } : null;
}

async function sourceOf(store: Store, origin: Origin, conversationLine: string | undefined) {
  if (origin.kind === 'conversation') {
    if (conversationLine === undefined) return null;
    const evidence = await textReplySource(store, origin.thread === undefined
      ? { line: conversationLine, thread: null, message: origin.message }
      : { line: conversationLine, thread: origin.thread });
    return { original: await originalBinding(origin, conversationLine), evidence, guards: [] };
  }
  const id = origin.kind === 'call' ? origin.call : origin.message;
  const kind = origin.kind === 'call' ? 'call' : 'text';
  const [row] = await store.rows<{ account: string; thread: string | null }>(sourceSql, id, kind);
  if (!row || (origin.kind === 'brief_text' && origin.thread !== row.thread)) return null;
  const guards = [stillTrue(`SELECT 1 FROM (${sourceSql}) WHERE account = ? AND thread IS ?`, [id, kind, row.account, row.thread])];
  if (origin.matter !== undefined) {
    if (!(await store.rows(linkedSql, origin.matter, id)).length) return null;
    guards.push(stillTrue(linkedSql, [origin.matter, id]));
  }
  const evidence = origin.kind === 'call' ? await callReplySource(store, id)
    : await textReplySource(store, origin.thread === null ? { line: row.account, thread: null, message: id }
      : { line: row.account, thread: origin.thread, selected: id });
  return { original: await originalBinding(origin, row.account), evidence, guards };
}

async function recipients(store: Store, origin: Origin, captured: string | undefined) {
  const options: { to: string; name: string; method: string; guards: Write[] }[] = captured === undefined
    ? [] : [{ to: captured, name: captured, method: 'Captured number', guards: [] }];
  if (origin.kind === 'conversation' || origin.matter === undefined) return options;
  const contacts = await store.rows<{ id: string; name: string }>(contactSql, origin.matter);
  if (contacts.length !== 1) return options;
  const person = contacts[0]!;
  const noOtherOwner = "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM people_reach WHERE kind = 'phone' AND key = ? AND person <> ?)";
  const ownership = captured === undefined ? null : [`e164:${captured}`, person.id];
  if (ownership && !(await store.rows(noOtherOwner, ...ownership)).length) return options;
  const reviewed = await savedSmsPhones(store, person.id);
  if (reviewed.status !== 'listed') return options;
  const alternatives = reviewed.choices.filter(({ number }) => number !== captured);
  if (!alternatives.length) return options;
  // This guard covers the entire reviewed set, including the saved provenance
  // of each alternative. The revision below binds one exact number to it.
  const checked = await recheckSavedSmsPhone(store, reviewed, alternatives[0]!);
  if (!checked) return options;
  const contact = stillTrue(`SELECT 1 FROM (${contactSql}) WHERE id = ? AND name = ?
    AND (SELECT COUNT(*) FROM (${contactSql})) = 1`, [origin.matter, person.id, person.name, origin.matter]);
  const guards = [contact, checked.finalCheck, ...(ownership === null ? [] : [stillTrue(noOtherOwner, ownership)])];
  for (const { number } of alternatives) {
    options.push({ to: number, name: person.name, method: 'Saved number', guards });
  }
  return options;
}

async function choicesFor(store: Store, origin: Origin, source: NonNullable<Awaited<ReturnType<typeof sourceOf>>>, line?: string) {
  const { evidence, original } = source;
  if (evidence.status !== 'party' && evidence.status !== 'no_number') return [];
  const available = await recipients(store, origin, evidence.number);
  const party = evidence.number === undefined ? original.key : await digest(evidence.number);
  const pairs = line === undefined ? await store.rows<Pair>(`${pairsSql} ORDER BY l.label, l.id`)
    : await store.rows<Pair>(pairSql, line);
  return await Promise.all(pairs.flatMap((pair) => available.map(async ({ to, name, method, guards: recipientGuards }) => {
    const { sender, guard } = await pairedSender(pair);
    const guards = [guard, ...source.guards, evidence.finalCheck, ...recipientGuards,
      stillTrue('SELECT 1 FROM sources_lines WHERE id = ? AND label = ? AND number IS ?', [pair.line, pair.label, pair.number])];
    const revision = await digest([origin, to, guards]);
    return { sender, guards, choice: { ...sender, party, to, name, method, lineName: pair.label, from: smsNumberOf(pair.number), revision } };
  })));
}


export function smsResolution(store: Store): SmsResolution {
  return {
    async choices(input) {
      const selection = await originalFromInput(store, input);
      if (!selection || !isSmsOrigin(selection.origin)) return null;
      const source = await sourceOf(store, selection.origin, selection.line);
      if (source === null) return null;
      const choices = await choicesFor(store, selection.origin, source);
      return {
        origin: selection.origin, source_line: source.original.line, key: source.original.key,
        choices: choices.map(({ choice, guards }) => ({ choice, guards })),
      };
    },
    async recheck(selection) {
      const source = await sourceOf(store, selection.origin, selection.source_line);
      if (source === null || source.original.line !== selection.source_line) return null;
      const choices = await choicesFor(store, selection.origin, source, selection.line);
      return choices.find(({ choice }) => choice.to === selection.to && choice.revision === selection.revision &&
        choice.phone === selection.phone && choice.sender_binding === selection.sender_binding)?.guards ?? null;
    },
    async pairing(phone) {
      const scope = phone === undefined ? [] : [phone];
      const scoped = phone === undefined ? pairsSql : `${pairsSql} AND d.id = ?`;
      const current = await store.rows<Pair>(scoped, ...scope);
      const pairs = await Promise.all(current.map(async (row) => ({
        ...await pairedSender(row).then(({ sender }) => sender), fingerprint: row.fingerprint,
      })));
      const snapshot = JSON.stringify(pairs);
      return {
        // Compare the fingerprint inside the deciding write as well. Neither
        // the fingerprint nor the live pairing set is kept in the outbox.
        sql: `SELECT 1 FROM (${pairsSql}) AS active JOIN json_each(?) AS pair
          ON active.line = json_extract(pair.value, '$.line') AND active.phone = json_extract(pair.value, '$.phone')
          AND active.fingerprint = json_extract(pair.value, '$.fingerprint')
          WHERE active.line = i.line AND active.phone = i.phone
          AND json_extract(pair.value, '$.sender_binding') = json_extract(i.payload, '$.sender_binding')`,
        values: [snapshot],
        // An absent pairing is only evidence of revocation if the snapshot
        // still covers every live pairing in scope at the deciding write.
        current: stillTrue(`WITH live AS (${scoped}), snapshot AS (
            SELECT json_extract(value, '$.line') AS line, json_extract(value, '$.phone') AS phone,
              json_extract(value, '$.fingerprint') AS fingerprint FROM json_each(?)
          )
          SELECT 1 WHERE (SELECT COUNT(*) FROM live) = (SELECT COUNT(*) FROM snapshot)
            AND NOT EXISTS (SELECT line, phone, fingerprint FROM live EXCEPT SELECT line, phone, fingerprint FROM snapshot)`,
          [...scope, snapshot]),
      };
    },
  };
}
