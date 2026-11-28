// Puts pretend mail into a test install, and reads the install's whole
// database back as text.
//
// The rows are written straight into the test install's own local database,
// through the test harness's handle on it, with the one write sources offers
// for a noticed message. So loading them adds no operation, route or door: a
// real install has no way to do it.
import type { SourceMessage } from '../../../../contracts/source-message.ts';
import type { Database } from '../../../host/test/helpers/local-install.ts';
import { newMessageId, noticeWrite } from '../../src/sources.ts';
import type { PretendMail } from './pretend-mails.ts';

// The source message a pretend mail is noticed as: its IDs, times and label
// IDs, and none of its words.
export function messageOf(mail: PretendMail, now: Date, id: string = newMessageId(), noticed: Date = now): SourceMessage {
  return {
    id,
    kind: 'mail',
    account: mail.account,
    provider_id: mail.provider_id,
    thread: mail.thread,
    happened_at: new Date(now.getTime() - mail.hoursAgo * 3_600_000).toISOString(),
    noticed_at: noticed.toISOString(),
    hints: mail.hints,
    reachable: 'yes',
    outcome: null,
    reason: null,
    outcome_by: null,
    outcome_at: null,
    run: null,
  };
}

// Notices these mails in a test install. Returns Diligent's ID for each, by
// the mail's label. Each mail happened its own number of hours before `now`
// and is noticed at `noticed`, which is `now` unless given. The install's
// tables are made by its first request, so the caller makes one first.
export async function loadMails(database: Database, mails: readonly PretendMail[], now: Date = new Date(), noticed: Date = now): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const mail of mails) {
    const message = messageOf(mail, now, undefined, noticed);
    const write = noticeWrite(message);
    await database.prepare(write.sql).bind(...write.values).run();
    ids[mail.label] = message.id;
  }
  return ids;
}

// Notices a message the pretend provider does not have, so a read of it
// answers `gone`.
export async function loadGoneMessage(database: Database, account: string, now: Date = new Date(), hoursAgo = 100): Promise<string> {
  const ids = await loadMails(database, [
    { label: 'vanished', account, provider_id: `pm-${account}-vanished-${newMessageId()}`, thread: null, hoursAgo, hints: [], sender: '', subject: '', says: '', sort: { outcome: 'no_action' } },
  ], now);
  return ids.vanished!;
}

// Every row of every table of the install's database, as one text, so a test
// can search the whole of it. With `only`, the tables it says yes to.
export async function wholeDatabase(database: Database, only: (table: string) => boolean = () => true): Promise<string> {
  const parts: string[] = [];
  for (const name of (await tableNames(database)).filter(only)) {
    const rows = (await database.prepare(`SELECT * FROM "${name}"`).all<Record<string, unknown>>()).results;
    parts.push(`${name}\n${rows.map((row) => JSON.stringify(row)).join('\n')}`);
  }
  return parts.join('\n\n');
}

// The names of the tables a database holds.
export async function tableNames(database: Database): Promise<string[]> {
  return (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all<{ name: string }>()).results.map((row) => row.name);
}
