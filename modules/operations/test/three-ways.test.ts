import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Agent } from '../../../contracts/agent.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { AgentConnection, CommandLine, Screen } from '../../host/test/helpers/ways.ts';

let install: Install;
let onScreen: Screen;
let atCommandLine: CommandLine;
// The agent connection in each form of the agent protocol.
let asAgent: AgentConnection;
let asAgentInNewerForm: AgentConnection;
let agent: Agent;
let token: string;
const password = madeUp('password');

async function activity(): Promise<ActivityEntry[]> {
  const listed = await onScreen.call('activity_list', { limit: 200 });
  return listed.entries as ActivityEntry[];
}

before(async () => {
  install = await startInstall();
  onScreen = screen(install);
  atCommandLine = commandLine(install);
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await onScreen.call('sign_in', { password })).result, 'signed_in');
  assert.equal((await atCommandLine.call('sign_in', { password })).result, 'signed_in');
  const created = await onScreen.call('agent_create', { name: 'reader', level: 'read' });
  assert.equal(created.result, 'created');
  agent = created.agent as Agent;
  token = String(created.token);
  asAgent = await agentConnection(install, token);
  asAgentInNewerForm = await agentConnection(install, token, 'newer');
});

after(async () => {
  await asAgent?.close();
  await asAgentInNewerForm?.close();
  await install?.close();
});

test('the person gets the same answer to a read from the screen and from the command line, and a read leaves no record', async () => {
  const before = await activity();
  const { signin: screenSignIn, ...fromScreen } = await onScreen.call('whoami');
  const { signin: commandLineSignIn, ...fromCommandLine } = await atCommandLine.call('whoami');
  assert.deepEqual(fromScreen, { result: 'you', description: 'The caller is the person, at the level you.', level: 'you' });
  assert.deepEqual(fromCommandLine, fromScreen);
  // Each way has a sign-in of its own, and is told its ID.
  assert.equal(typeof screenSignIn, 'string');
  assert.equal(typeof commandLineSignIn, 'string');
  assert.notEqual(screenSignIn, commandLineSignIn);

  const listedOnScreen = await onScreen.call('agent_list');
  const listedAtCommandLine = await atCommandLine.call('agent_list');
  assert.equal(listedOnScreen.result, 'listed');
  assert.deepEqual(listedAtCommandLine, listedOnScreen);
  assert.deepEqual(await activity(), before);
});

test('an agent gets the same answer to a read on the agent connection, in either form of the protocol, and on the operation address, and it leaves no record', async () => {
  const before = await activity();
  const onConnection = await asAgent.call('whoami');
  const inNewerForm = await asAgentInNewerForm.call('whoami');
  const onAddress = await post(install, 'whoami', {}, { authorization: `Bearer ${token}` });
  assert.deepEqual(onConnection, {
    result: 'agent',
    description: 'The caller is the agent "reader", at the level read.',
    agent: { id: agent.id, name: 'reader', level: 'read' },
  });
  assert.deepEqual(inNewerForm, onConnection);
  assert.deepEqual(onAddress.answer, onConnection);
  assert.deepEqual(await activity(), before);
});

test('the same change from the screen and from the command line gives the same result and leaves one record each, under the person', async () => {
  const before = (await activity()).length;
  const fromScreen = await onScreen.call('agent_set', { agent: agent.id, level: 'prepare' });
  const fromCommandLine = await atCommandLine.call('agent_set', { agent: agent.id, level: 'prepare' });
  assert.equal(fromScreen.result, 'changed');
  assert.deepEqual(fromCommandLine, fromScreen);

  const added = (await activity()).slice(0, -before || undefined);
  assert.equal(added.length, 2);
  for (const entry of added) {
    assert.deepEqual({ ...entry, at: '' }, { at: '', who: 'you', operation: 'agent_set', on: `agent:${agent.id}`, result: 'changed' });
  }
  await onScreen.call('agent_set', { agent: agent.id, level: 'read' });
});

test("a change that needs the person is refused the same way on the agent connection, in either form of the protocol, and on the operation address, and each refusal leaves one record under the agent's name", async () => {
  const before = (await activity()).length;
  const onConnection = await asAgent.call('agent_set', { agent: agent.id, level: 'prepare' });
  const inNewerForm = await asAgentInNewerForm.call('agent_set', { agent: agent.id, level: 'prepare' });
  const onAddress = await post(install, 'agent_set', { request_id: crypto.randomUUID(), agent: agent.id, level: 'prepare' }, { authorization: `Bearer ${token}` });
  assert.equal(onConnection.result, 'not_allowed');
  assert.deepEqual(inNewerForm, onConnection);
  assert.deepEqual(onAddress.answer, onConnection);

  const added = (await activity()).slice(0, -before || undefined);
  assert.equal(added.length, 3);
  for (const entry of added) {
    assert.deepEqual({ ...entry, at: '' }, { at: '', who: `agent:${agent.id}`, operation: 'agent_set', on: null, result: 'not_allowed' });
  }
  const listed = await onScreen.call('agent_list');
  assert.equal((listed.agents as Agent[])[0]?.level, 'read');
});

test('every operation is offered as a tool on the agent connection, in either form of the protocol', async () => {
  assert.deepEqual(await asAgentInNewerForm.toolNames(), await asAgent.toolNames());
  assert.deepEqual((await asAgent.toolNames()).sort(), [
    'account_connect_finish',
    'account_connect_start',
    'account_disconnect',
    'account_list',
    'action_discard',
    'action_get',
    'action_list',
    'action_prepare',
    'activity_list',
    'agent_create',
    'agent_list',
    'agent_mail_approval',
    'agent_mail_get',
    'agent_mail_set',
    'agent_set',
    'attachment_get',
    'brief_list',
    'call_add',
    'call_get',
    'call_list',
    'call_words_add',
    'capture_list',
    'capture_pair_finish',
    'capture_pair_start',
    'capture_remove',
    'capture_report',
    'capture_set',
    'capture_status',
    'contact_suggest',
    'contact_suggest_in',
    'contact_suggestion_accept',
    'contact_suggestion_dismiss',
    'contact_suggestion_list',
    'draft_discard',
    'draft_get',
    'draft_save',
    'event_add',
    'event_dismiss',
    'event_edit',
    'event_get',
    'event_list',
    'event_propose',
    'event_status',
    'field_add',
    'field_change',
    'field_list',
    'github_issue_attach',
    'github_issue_change_member',
    'github_issue_comment',
    'github_issue_create',
    'github_issue_edit_details',
    'github_issue_inventory',
    'github_issue_link_status',
    'github_issue_lookup',
    'github_issue_member_choices',
    'github_issue_read',
    'github_issue_status',
    'github_issue_update',
    'goal_close',
    'goal_create',
    'goal_edit',
    'goal_get',
    'goal_list',
    'held_list',
    'held_release',
    'line_list',
    'line_set',
    'link_accept_person',
    'link_matter_project',
    'link_move_message',
    'link_project_matters',
    'link_remove_person',
    'link_remove_project',
    'link_set_project',
    'mail_change',
    'mail_changes',
    'mail_check',
    'mail_labels',
    'mail_list',
    'mail_send',
    'matter_by_thread',
    'matter_done',
    'matter_edit',
    'matter_field_set',
    'matter_get',
    'matter_search',
    'matter_set_state',
    'matter_undo_done',
    'password_set',
    'person_add',
    'person_find',
    'person_get',
    'person_reach_add',
    'person_reach_list',
    'person_reach_remove',
    'project_close',
    'project_create',
    'project_edit',
    'project_get',
    'project_list',
    'reply_context',
    'send_cancel',
    'send_status',
    'send_withdraw',
    'settings_get',
    'settings_set',
    'sign_in',
    'sign_out',
    'sort_finish',
    'sort_next',
    'sort_receipt',
    'sort_record',
    'sort_start',
    'sort_status',
    'sort_stop',
    'source_open',
    'step_accept',
    'step_add',
    'step_complete',
    'step_decline',
    'step_edit',
    'step_suggest',
    'text_add',
    'text_send',
    'text_send_attempt_status',
    'text_send_origin',
    'text_send_preview',
    'text_send_status',
    'text_thread',
    'text_threads',
    'thread_get',
    'view_list',
    'view_remove',
    'view_save',
    'whoami',
  ]);
});
