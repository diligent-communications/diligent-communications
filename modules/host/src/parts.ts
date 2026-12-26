// The parts the program is made of: each part's tables, and the work behind
// each operation. Stated once, for the running program and for tests that
// open the door themselves.
import type { Access } from '../../access/src/access.ts';
import { accessTables } from '../../access/src/access.ts';
import { briefKeptChecks, briefMatterEnds, briefTables, briefWork, callMatters } from '../../brief/src/brief.ts';
import { connectionsTables, openConnections } from '../../connections/src/connections.ts';
import type { Connections } from '../../connections/src/connections.ts';
import type { GitHubIssues } from '../../connections/src/github.ts';
import { noContactsPage } from '../../connections/src/google-contacts.ts';
import type { ContactsPage } from '../../connections/src/google-contacts.ts';
import { noGoogleYet } from '../../connections/src/google.ts';
import { agentMailWork } from '../../effects/src/agent-mail.ts';
import { calendarWork, noCalendarYet } from '../../effects/src/calendar.ts';
import type { CalendarConnection } from '../../effects/src/calendar.ts';
import { draftsWork } from '../../effects/src/drafts.ts';
import { effectsTables } from '../../effects/src/fence.ts';
import { githubIssueWork } from '../../effects/src/github-issues.ts';
import { preparedWork } from '../../effects/src/prepared.ts';
import { replyRecoveryPrivacyStep, replyRecoveryRollbackStep } from '../../effects/src/reply-recovery.ts';
import { sentReplyReceipt, sendWork } from '../../effects/src/send.ts';
import { hostedSmsReadIndexes, hostedSmsStep, smsOutbox } from '../../effects/src/sms.ts';
import { smsDeviceKeptChecks, smsDeviceWork } from '../../effects/src/sms-device.ts';
import { textActionWork } from '../../effects/src/text-actions.ts';
import { previewSms } from '../../effects/src/sms-preview.ts';
import type { SmsResolution } from '../../effects/src/sms-preview.ts';
import { linksTables, linksWork } from '../../links/src/links.ts';
import { projectLinkHistoryOf, projectLinkWork, projectLinksTables } from '../../links/src/projects.ts';
import { operationsTables } from '../../operations/src/door.ts';
import { suggestionWork } from '../../people/src/contact-suggestions.ts';
import { googleContactsWork } from '../../people/src/google-contacts.ts';
import { peopleTables, peopleWork } from '../../people/src/people.ts';
import { plansWork } from '../../plans/src/operations.ts';
import { plansTables, projectEnds } from '../../plans/src/plans.ts';
import { sortingTables, sortingWork, transcriptChangedWrites } from '../../sorting/src/sorting.ts';
import { attachmentPermissionTables, attachmentPermissionWork } from '../../sources/src/attachment-permission.ts';
import { callIntakeWork, callKeptChecks } from '../../sources/src/call-add.ts';
import { callReadWork } from '../../sources/src/call-read.ts';
import { captureHealthWork } from '../../sources/src/capture-health.ts';
import { captureLines } from '../../sources/src/lines.ts';
import { sourcesWork } from '../../sources/src/operations.ts';
import type { CallReader } from '../../sources/src/reader.ts';
import { sourcesTables } from '../../sources/src/sources.ts';
import { textIntake } from '../../sources/src/text-add.ts';
import { storeTables, storeWork } from '../../store/src/activity.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import type { KeptAnswerCheck, Work } from '../../../contracts/operation.ts';
import type { Reader } from '../../../contracts/source-message.ts';

// The released Host recorded `replyRecoveryPrivacyStep` at `effects:28`,
// immediately after `replyRecoveryRollbackStep` (`effects:27`). Keep that
// Host-only step pinned at `effects:28` so subsequent `effectsTables` steps
// (such as GitHub issue proposals at `effects:29` and refusal persistence at
// `effects:30`) land afterward without shifting released ledger identities,
// while standalone `effectsTables` keeps no Access or Connections dependency.
const HOST_EFFECTS_PRIVACY_INDEX = effectsTables.steps.indexOf(replyRecoveryRollbackStep) + 1;
if (HOST_EFFECTS_PRIVACY_INDEX !== 27) {
  throw new Error(`Expected replyRecoveryRollbackStep at effects:27, found index ${HOST_EFFECTS_PRIVACY_INDEX - 1}.`);
}
const assembledEffectsTables: Tables = {
  ...effectsTables,
  steps: [
    ...effectsTables.steps.slice(0, HOST_EFFECTS_PRIVACY_INDEX),
    replyRecoveryPrivacyStep,
    ...effectsTables.steps.slice(HOST_EFFECTS_PRIVACY_INDEX),
    hostedSmsStep,
    hostedSmsReadIndexes,
  ],
};

export const PART_TABLES: readonly Tables[] = [storeTables, operationsTables, accessTables, briefTables, linksTables, peopleTables, sourcesTables, sortingTables, connectionsTables, assembledEffectsTables, plansTables, projectLinksTables, attachmentPermissionTables];

// What gives one request its calendar, from that request's connections. An
// entry that names none has `noCalendarYet`: no account, so no proposal and
// no provider write. Only a test entry hands in a stand-in calendar.
export type CalendarFor = (connections: Connections) => CalendarConnection;
export const noCalendarFor: CalendarFor = () => noCalendarYet;

export function partsKeptChecks(store: Store, smsEnabled = false): Readonly<Record<string, KeptAnswerCheck>> {
  return {
    text_add: textIntake(store).keptCheck, ...smsDeviceKeptChecks(smsOutbox(store), smsEnabled),
    ...callKeptChecks(store), ...briefKeptChecks(store),
  };
}

// The work of every listed operation, with access's own as given. `reader`
// is what reads one message's words at its source, for sorting: one reader,
// or the reader of one call, which gives each pass its own. Each time
// sorting's work runs, a pass the door makes again after a clash and each of
// the tool calls one request carries at once included, it reads through a
// pass of its own, and every pass spends the call's one budget. Connections
// are as given too. A test that gives none has connections with no key and no
// way to reach Google, so they connect nothing.
export function partsWork(
  store: Store,
  access: Access,
  reader: Reader | CallReader,
  connections: Connections = openConnections({ store, key: null, google: noGoogleYet, returnTo: null }),
  seeSentMessageId?: (agrees: boolean) => void,
  calendar: CalendarConnection = noCalendarYet,
  github: GitHubIssues | null = null,
  automaticDirectFeeder?: string,
  sms?: SmsResolution,
  recoveryClock?: string,
  contacts: ContactsPage = noContactsPage,
): Readonly<Record<string, Work>> {
  const passOf = typeof reader === 'function' ? () => reader : () => reader.pass();
  const matters = briefMatterEnds(store);
  const outbox = smsOutbox(store, sms);
  const sorting = Object.fromEntries(
    Object.keys(sortingWork(store, passOf())).map((name): [string, Work] => [name, (call) => sortingWork(store, passOf())[name]!(call)]),
  );
  return {
    ...access.work,
    ...access.capture(captureLines(store)),
    ...storeWork(store),
    ...briefWork(store, {
      projectHistory: projectLinkHistoryOf(store, projectEnds(store)),
      sentReplyReceipt: (original) => sentReplyReceipt(store, original),
      agentRegistered: (agent) => access.agentRegistered(agent),
    }),
    ...linksWork(store),
    ...peopleWork(store),
    ...suggestionWork(store),
    ...googleContactsWork(store, contacts, access.sessionStanding),
    ...plansWork(store),
    ...projectLinkWork(store, { matters, projects: projectEnds(store) }),
    ...sorting,
    ...connections.work,
    ...sourcesWork(store, connections),
    ...attachmentPermissionWork(store, connections, access),
    ...callIntakeWork(store, transcriptChangedWrites, automaticDirectFeeder),
    ...callReadWork(store, (ids) => callMatters(store, ids)),
    ...captureHealthWork(store, access.captureHealth),
    ...draftsWork(store, connections, recoveryClock),
    ...sendWork(store, connections, seeSentMessageId, recoveryClock),
    ...outbox.work,
    ...smsDeviceWork(outbox),
    ...textActionWork(outbox),
    text_send_preview: previewSms(sms),
    ...agentMailWork(store, connections, access.captureHealth.sessionHolds),
    ...preparedWork(store, connections),
    ...calendarWork(store, { ...calendar, matters }),
    ...githubIssueWork(store, matters, github),
  };
}
