import { accessOperations } from '../../access/src/operations.ts';
import { briefOperations } from '../../brief/src/operations.ts';
import { connectionsOperations } from '../../connections/src/operations.ts';
import { agentMailOperations } from '../../effects/src/agent-mail.ts';
import { calendarOperations } from '../../effects/src/calendar.ts';
import { draftOperations } from '../../effects/src/drafts.ts';
import { githubIssueOperations } from '../../effects/src/github-issues.ts';
import { preparedOperations } from '../../effects/src/prepared.ts';
import { sendOperations } from '../../effects/src/send.ts';
import { smsOperations } from '../../effects/src/sms.ts';
import { smsDeviceOperations } from '../../effects/src/sms-device.ts';
import { textActionOperations } from '../../effects/src/text-actions.ts';
import { smsPreviewOperation } from '../../effects/src/sms-preview.ts';
import { linksOperations } from '../../links/src/links.ts';
import { projectLinkOperations } from '../../links/src/projects.ts';
import { suggestionOperations } from '../../people/src/contact-suggestions.ts';
import { googleContactsOperations } from '../../people/src/google-contacts.ts';
import { peopleOperations } from '../../people/src/people.ts';
import { plansOperations } from '../../plans/src/operations.ts';
import { sortingOperations } from '../../sorting/src/operations.ts';
import { sourcesOperations } from '../../sources/src/operations.ts';
import { storeOperations } from '../../store/src/operations.ts';
import type { Operation } from '../../../contracts/operation.ts';

// The operations list. The screen's buttons, the commands and the agent tools
// are all made from it. Each part describes its own operations, and a later
// piece adds its part's list here.
export const operationList: readonly Operation[] = [
  ...accessOperations,
  ...storeOperations,
  ...briefOperations,
  ...linksOperations,
  ...projectLinkOperations,
  ...peopleOperations,
  ...suggestionOperations,
  ...googleContactsOperations,
  ...plansOperations,
  ...sortingOperations,
  ...connectionsOperations,
  ...sourcesOperations,
  ...draftOperations,
  ...sendOperations,
  ...smsOperations,
  smsPreviewOperation,
  ...smsDeviceOperations,
  ...textActionOperations,
  ...agentMailOperations,
  ...preparedOperations,
  ...calendarOperations,
  ...githubIssueOperations,
];

// `operations` is the list to look in. The running program gives none, so it
// looks in the operations list and nothing else. A test may give its own, to
// find an operation of its own beside the list's.
export function findOperation(name: string, operations: readonly Operation[] = operationList): Operation | undefined {
  return operations.find((operation) => operation.name === name);
}
