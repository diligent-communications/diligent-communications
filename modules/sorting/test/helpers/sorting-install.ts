// A test install whose reader is the pretend mail provider, with the person
// signed in on the screen and at the command line, two agents at the level
// prepare and one at read, each connected. No mail is loaded: each test
// notices the pretend mail it needs.
import assert from 'node:assert/strict';
import type { ActivityEntry } from '../../../../contracts/activity.ts';
import type { Agent } from '../../../../contracts/agent.ts';
import { madeUp, startInstall } from '../../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../../host/test/helpers/ways.ts';
import type { AgentConnection, CommandLine, Screen } from '../../../host/test/helpers/ways.ts';
import { loadMails } from '../../../sources/test/helpers/pretend-mailbox.ts';
import { keepsRun } from './pretend-agent.ts';
import type { PretendMail } from '../../../sources/test/helpers/pretend-mails.ts';

export type SortingInstall = {
  install: Install;
  database: Database;
  onScreen: Screen;
  atCommandLine: CommandLine;
  // An agent at the level prepare, on the agent protocol's newer form.
  sorter: AgentConnection;
  // A second agent at the level prepare, on the older form.
  second: AgentConnection;
  // An agent at the level read.
  reader: AgentConnection;
  sorterAgent: Agent;
  secondAgent: Agent;
  readerAgent: Agent;
  tokens: { sorter: string; second: string; reader: string };
  // Notices pretend mail. Each happened its hours before `now`, and is noticed at `noticed`.
  notice(mails: readonly PretendMail[], now?: Date, noticed?: Date): Promise<Record<string, string>>;
  activity(): Promise<ActivityEntry[]>;
  // How many answers are kept for a repeat.
  keptAnswers(): Promise<number>;
  close(): Promise<void>;
};

export async function startSortingInstall(): Promise<SortingInstall> {
  const install = await startInstall({ pretendMailbox: true });
  const password = madeUp('password');
  const onScreen = screen(install);
  const atCommandLine = commandLine(install);
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await atCommandLine.call('sign_in', { password })).result, 'signed_in');
  const made = {
    sorter: await onScreen.call('agent_create', { name: 'sorter', level: 'prepare' }),
    second: await onScreen.call('agent_create', { name: 'second-sorter', level: 'prepare' }),
    reader: await onScreen.call('agent_create', { name: 'reader', level: 'read' }),
  };
  const tokens = { sorter: String(made.sorter.token), second: String(made.second.token), reader: String(made.reader.token) };
  // Each way in keeps the run it was last told of and names it, as the
  // sorting guide tells an agent to and as the screen does.
  const memory = { run: null };
  const sorter = keepsRun(await agentConnection(install, tokens.sorter, 'newer'), memory);
  const second = keepsRun(await agentConnection(install, tokens.second), memory);
  const reader = keepsRun(await agentConnection(install, tokens.reader), memory);
  // The install's tables are made by its first request, which has been made.
  const database = await install.database();
  return {
    install,
    database,
    onScreen: keepsRun(onScreen, memory),
    atCommandLine: keepsRun(atCommandLine, memory),
    sorter,
    second,
    reader,
    sorterAgent: made.sorter.agent as Agent,
    secondAgent: made.second.agent as Agent,
    readerAgent: made.reader.agent as Agent,
    tokens,
    notice: (mails, now, noticed) => loadMails(database, mails, now, noticed),
    async activity() {
      return (await onScreen.call('activity_list', { limit: 200 })).entries as ActivityEntry[];
    },
    async keptAnswers() {
      const [row] = (await database.prepare('SELECT COUNT(*) AS kept FROM operations_requests').all<{ kept: number }>()).results;
      return row!.kept;
    },
    async close() {
      await sorter.close();
      await second.close();
      await reader.close();
      await install.close();
    },
  };
}

// The check every sorting test ends with: a message's current outcome and the
// newest line of its history are one fact in two tables, and they agree for
// every message. A message that waits has no line, or its newest is a release.
export async function assertOutcomesMatchHistory(database: Database): Promise<void> {
  type Row = { id: string; outcome: string | null; reason: string | null; outcome_by: string | null; outcome_at: string | null; run: string | null };
  type Line = { message: string; what: string; reason: string | null; who: string; at: string; run: string | null };
  const messages = (await database.prepare('SELECT id, outcome, reason, outcome_by, outcome_at, run FROM sources_messages').all<Row>()).results;
  const lines = (await database.prepare('SELECT message, what, reason, who, at, run FROM sorting_history ORDER BY id').all<Line>()).results;
  const newest = new Map<string, Line>();
  for (const line of lines) {
    newest.set(line.message, line);
  }
  for (const message of messages) {
    const line = newest.get(message.id);
    if (message.outcome === null) {
      assert.ok(line === undefined || line.what === 'released', `${message.id} waits, and its newest line is ${line?.what}`);
    } else {
      assert.deepEqual(
        line === undefined ? null : { what: line.what, reason: line.reason, who: line.who, at: line.at, run: line.run },
        { what: message.outcome, reason: message.reason, who: message.outcome_by, at: message.outcome_at, run: message.run },
        `the outcome of ${message.id} and the newest line of its history`,
      );
    }
  }
  for (const message of newest.keys()) {
    assert.ok(messages.some((row) => row.id === message), `the history names ${message}, which is a source message`);
  }
}
