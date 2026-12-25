import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { ANY_OPERATION_RESULTS, isOperation } from '../../../contracts/operation.ts';
import type { Operation, Standing, Work, Write } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { activityWrite } from '../../store/src/activity.ts';
import type { Store } from '../../store/src/store.ts';
import { ANSWER_KEPT_FIELD, REFUSAL_ACTIVITY_PER_DAY, REFUSAL_SEEN_PER_DAY, notKept, openDoor } from '../src/door.ts';
import { operationList } from '../src/list.ts';

// A stand-in store that keeps what it was asked to land. The door's own rules
// are checked here. The real database is behind the tests that start an install.
// With `clash`, every landing that holds a write of the work's own clashes. A
// landing of activity lines and the note that the caller was seen alone lands,
// as in the real store, where only a write the work guarded can clash.
function standIn(landing: 'landed' | 'clash' = 'landed'): Store & { landed: Write[][] } {
  const landed: Write[][] = [];
  const bookkeeping = (write: Write): boolean =>
    write.sql.startsWith('INSERT INTO activity ') ||
    write.sql.startsWith('WITH batch(') ||
    write.sql.includes('operations_refusal_day') ||
    write.sql.includes("strftime('%Y-%m-%d', 'now')") ||
    write.sql === 'UPDATE seen';
  return {
    landed,
    async rows() {
      return [];
    },
    async land(writes) {
      // Like the real store, landing nothing does nothing.
      if (writes.length > 0) {
        landed.push([...writes]);
      }
      return landing === 'clash' && !writes.every(bookkeeping) ? 'clash' : 'landed';
    },
    async landOne() {
      return [];
    },
  };
}

function workFor(overrides: Record<string, Work> = {}): Record<string, Work> {
  const work: Record<string, Work> = {};
  for (const operation of operationList) {
    const result = Object.keys(operation.results)[0]!;
    work[operation.name] = async () => ({ answer: { result, description: 'A stand-in answer.' } });
  }
  return { ...work, ...overrides };
}

const you: Caller = { kind: 'you', session: 'ab12' };

test('the operations list is well formed: unique lowercase names, and the operations of the slices built so far', () => {
  for (const operation of operationList) {
    assert.equal(isOperation(operation), true, operation.name);
  }
  assert.deepEqual(operationList.map((operation) => `${operation.part}.${operation.name}`).sort(), [
    'access.agent_create',
    'access.agent_list',
    'access.agent_set',
    'access.capture_list',
    'access.capture_pair_finish',
    'access.capture_pair_start',
    'access.capture_remove',
    'access.capture_set',
    'access.password_set',
    'access.sign_in',
    'access.sign_out',
    'access.whoami',
    'brief.brief_authority_list',
    'brief.brief_authority_set',
    'brief.brief_list',
    'brief.field_add',
    'brief.field_change',
    'brief.field_list',
    'brief.link_move_message',
    'brief.matter_by_thread',
    'brief.matter_done',
    'brief.matter_edit',
    'brief.matter_field_set',
    'brief.matter_get',
    'brief.matter_search',
    'brief.matter_set_state',
    'brief.matter_undo_done',
    'brief.person_history',
    'brief.reply_context',
    'brief.view_list',
    'brief.view_remove',
    'brief.view_save',
    'connections.account_connect_finish',
    'connections.account_connect_start',
    'connections.account_disconnect',
    'connections.account_list',
    'connections.contacts_disconnect',
    'connections.contacts_status',
    'effects.action_discard',
    'effects.action_get',
    'effects.action_list',
    'effects.action_prepare',
    'effects.agent_mail_approval',
    'effects.agent_mail_get',
    'effects.agent_mail_set',
    'effects.draft_discard',
    'effects.draft_get',
    'effects.draft_save',
    'effects.event_add',
    'effects.event_dismiss',
    'effects.event_edit',
    'effects.event_get',
    'effects.event_list',
    'effects.event_propose',
    'effects.event_status',
    'effects.github_issue_attach',
    'effects.github_issue_change_member',
    'effects.github_issue_comment',
    'effects.github_issue_create',
    'effects.github_issue_edit_details',
    'effects.github_issue_inventory',
    'effects.github_issue_link_status',
    'effects.github_issue_lookup',
    'effects.github_issue_member_choices',
    'effects.github_issue_proposal_approve',
    'effects.github_issue_proposal_dismiss',
    'effects.github_issue_proposal_edit',
    'effects.github_issue_proposal_get',
    'effects.github_issue_proposal_list',
    'effects.github_issue_propose',
    'effects.github_issue_read',
    'effects.github_issue_status',
    'effects.github_issue_update',
    'effects.mail_send',
    'effects.send_cancel',
    'effects.send_status',
    'effects.send_withdraw',
    'effects.text_action_decide',
    'effects.text_action_get',
    'effects.text_action_list',
    'effects.text_action_prepare',
    'effects.text_send',
    'effects.text_send_ack',
    'effects.text_send_attempt_status',
    'effects.text_send_cancel',
    'effects.text_send_claim',
    'effects.text_send_disposition',
    'effects.text_send_handoff',
    'effects.text_send_origin',
    'effects.text_send_pending',
    'effects.text_send_preview',
    'effects.text_send_read',
    'effects.text_send_reserve',
    'effects.text_send_settle',
    'effects.text_send_status',
    'links.link_accept_person',
    'links.link_matter_project',
    'links.link_project_matters',
    'links.link_remove_person',
    'links.link_remove_project',
    'links.link_set_project',
    'people.contact_suggest',
    'people.contact_suggest_in',
    'people.contact_suggestion_accept',
    'people.contact_suggestion_dismiss',
    'people.contact_suggestion_list',
    'people.contacts_preview',
    'people.contacts_stage',
    'people.person_add',
    'people.person_directory_prepare',
    'people.person_find',
    'people.person_get',
    'people.person_list',
    'people.person_reach_add',
    'people.person_reach_list',
    'people.person_reach_remove',
    'plans.goal_close',
    'plans.goal_create',
    'plans.goal_edit',
    'plans.goal_get',
    'plans.goal_list',
    'plans.project_close',
    'plans.project_create',
    'plans.project_edit',
    'plans.project_get',
    'plans.project_list',
    'plans.step_accept',
    'plans.step_add',
    'plans.step_complete',
    'plans.step_decline',
    'plans.step_edit',
    'plans.step_suggest',
    'sorting.held_list',
    'sorting.held_release',
    'sorting.sort_finish',
    'sorting.sort_next',
    'sorting.sort_receipt',
    'sorting.sort_record',
    'sorting.sort_start',
    'sorting.sort_status',
    'sorting.sort_stop',
    'sources.attachment_allow',
    'sources.attachment_get',
    'sources.attachment_permissions',
    'sources.attachment_read_allowed',
    'sources.attachment_revoke',
    'sources.call_add',
    'sources.call_get',
    'sources.call_list',
    'sources.call_words_add',
    'sources.capture_report',
    'sources.capture_status',
    'sources.line_list',
    'sources.line_set',
    'sources.mail_change',
    'sources.mail_changes',
    'sources.mail_check',
    'sources.mail_labels',
    'sources.mail_list',
    'sources.source_open',
    'sources.text_add',
    'sources.text_thread',
    'sources.text_threads',
    'sources.thread_get',
    'store.activity_list',
    'store.settings_get',
    'store.settings_set',
  ]);
  assert.equal(new Set(operationList.map((operation) => operation.name)).size, operationList.length);
});

// What every one of the Mail tab's reads answers when it could not read the
// mailbox, sorted with its own results.
const MAIL_READ_FAILURES = ['disconnected', 'domain_policy', 'needs_sign_in', 'not_reachable', 'rate_limited', 'reference_level', 'refused_address', 'setup_refused', 'unknown_account', 'unreadable'];
const mailRead = (...own: string[]) => [...MAIL_READ_FAILURES, ...own].sort().join(' ');
const draftResults = (...own: string[]) => [...MAIL_READ_FAILURES.filter((name) => name !== 'reference_level'), 'gone', 'needs_wider_permission', ...own].sort().join(' ');

test('the levels, request IDs and named results are the ones the operations table gives', () => {
  const table = Object.fromEntries(
    operationList.map((operation) => [operation.name, [operation.level, operation.request_id, Object.keys(operation.results).sort().join(' ')]]),
  );
  assert.deepEqual(table, {
    password_set: ['none', false, 'locked_out not_allowed set wrong_code wrong_password'],
    sign_in: ['none', false, 'locked_out signed_in wrong_password'],
    sign_out: ['you', false, 'signed_out'],
    whoami: ['read', false, 'agent you'],
    agent_create: ['you', true, 'created name_taken'],
    agent_list: ['read', false, 'listed'],
    agent_set: ['you', true, 'act_granted act_removed changed unknown_agent'],
    // Pairing a capture device. The start's answer carries the one-time code
    // once. The finish takes no request ID, so the token it answers with is
    // in no kept answer.
    capture_pair_start: ['you', true, 'device_off name_taken pair_this unknown_device'],
    capture_pair_finish: ['none', false, 'paired refused'],
    capture_list: ['you', false, 'listed'],
    capture_set: ['you', true, 'changed name_taken unknown_device'],
    capture_remove: ['you', true, 'removed unknown_device'],
    activity_list: ['read', false, 'listed'],
    brief_list: ['read', false, 'brief'],
    matter_get: ['read', false, 'matter unknown_matter'],
    matter_search: ['read', false, 'found'],
    matter_by_thread: ['read', false, 'found'],
    reply_context: ['you', false, 'changed_since mail_parent not_linked not_mail source_unavailable unknown_matter'],
    person_history: ['read', false, 'listed unknown_person'],
    matter_edit: ['act', true, 'already_so changed unknown_matter'],
    matter_set_state: ['act', true, 'already_so changed changed_since unknown_matter'],
    matter_done: ['act', true, 'already_so changed unknown_matter'],
    matter_undo_done: ['act', true, 'changed not_own_done unknown_matter'],
    link_move_message: ['you', true, 'moved same_matter unknown_link unknown_matter'],
    view_list: ['read', false, 'listed'],
    view_save: ['you', true, 'already_so name_taken saved too_many unknown_view'],
    view_remove: ['you', true, 'removed unknown_view'],
    field_list: ['read', false, 'listed'],
    field_add: ['you', true, 'added name_taken too_many'],
    field_change: ['you', true, 'already_so changed name_taken too_many unknown_field'],
    matter_field_set: ['you', true, 'already_so changed unknown_field unknown_matter'],
    brief_authority_list: ['read', false, 'listed'],
    brief_authority_set: ['you', true, 'already_so changed_since saved unknown_agent'],
    link_accept_person: ['you', true, 'accepted already_so unknown_link'],
    link_remove_person: ['you', true, 'already_so removed unknown_link'],
    person_get: ['read', false, 'person unknown_person'],
    person_list: ['you', false, 'listed preparation_needed'],
    person_directory_prepare: ['you', true, 'more ready'],
    // Finding people by a number is a read. Adding a person or a way to reach
    // them needs Act. Adding a way takes no request ID, so its value is in no
    // kept answer.
    person_find: ['read', false, 'found'],
    person_add: ['act', true, 'added'],
    person_reach_list: ['you', false, 'listed unknown_person'],
    person_reach_add: ['act', false, 'added already_have number_taken unknown_person'],
    person_reach_remove: ['you', true, 'removed unknown_reach'],
    // Contact suggestions: an agent at Prepare suggests, with no request ID,
    // so the values are in no kept answer. Only the person lists what waits,
    // and accepts or dismisses it. A held number keeps no answer: once the
    // number is freed, the same request runs afresh.
    contact_suggest: ['prepare', false, 'already_suggested suggested'],
    // A paired phone suggests through its contacts door: the same suggestion,
    // at the person's level so that no agent reaches it.
    contact_suggest_in: ['you', false, 'already_suggested door_off suggested'],
    contact_suggestion_list: ['you', false, 'listed'],
    contact_suggestion_accept: ['you', true, 'accepted already_decided number_taken unknown_person unknown_suggestion'],
    contact_suggestion_dismiss: ['you', true, 'already_decided dismissed unknown_suggestion'],
    contacts_preview: ['you', false, 'access_refused contacts_preview malformed_page not_granted not_reachable page_expired'],
    contacts_stage: ['you', false, 'access_refused contacts_staged malformed_page not_granted not_reachable page_changed page_expired'],
    link_set_project: ['you', true, 'already_so project_closed project_set unknown_matter unknown_project'],
    link_remove_project: ['you', true, 'already_so removed unknown_link'],
    link_matter_project: ['read', false, 'no_project project unknown_matter'],
    link_project_matters: ['read', false, 'matters unknown_project'],
    project_create: ['you', true, 'created'],
    project_list: ['read', false, 'listed'],
    project_get: ['read', false, 'project unknown_project'],
    project_edit: ['you', true, 'already_so changed unknown_project'],
    project_close: ['you', true, 'already_so closed unknown_project'],
    goal_create: ['you', true, 'created'],
    goal_list: ['read', false, 'listed'],
    goal_get: ['read', false, 'goal unknown_goal'],
    goal_edit: ['you', true, 'already_so changed unknown_goal'],
    goal_close: ['you', true, 'already_so closed unknown_goal'],
    step_add: ['you', true, 'added plan_closed unknown_plan'],
    step_edit: ['you', true, 'already_so changed unknown_step'],
    step_complete: ['you', true, 'already_so done not_accepted unknown_step'],
    step_suggest: ['prepare', true, 'already_so plan_closed suggested unknown_plan'],
    step_accept: ['you', true, 'accepted already_so plan_closed unknown_step'],
    step_decline: ['you', true, 'already_so declined unknown_step'],
    settings_get: ['read', false, 'settings'],
    settings_set: ['you', true, 'already_so changed'],
    sort_status: ['read', false, 'status'],
    sort_start: ['prepare', true, 'nothing_waiting resumed run_open_elsewhere started'],
    // A read: it takes no request ID, so no answer of it is ever kept.
    sort_next: ['prepare', false, 'messages none_left run_ended'],
    sort_record: ['prepare', true, 'call_changed matter_dismissed not_in_run owner_field recorded run_ended too_long unknown_matter unknown_person'],
    sort_finish: ['prepare', true, 'receipt run_ended'],
    sort_stop: ['prepare', true, 'receipt run_ended'],
    sort_receipt: ['read', false, 'receipt unknown_run'],
    held_list: ['read', false, 'listed'],
    held_release: ['you', true, 'not_held released'],
    // Each entry of its answer has its own result: see the sources contract.
    // No request ID: each account's check lands by itself, so no answer is kept.
    mail_check: ['you', false, 'checked unknown_account'],
    line_list: ['read', false, 'listed'],
    call_add: ['you', true, 'added already_have dated_ahead door_off id_in_use too_old unknown_line'],
    call_get: ['prepare', false, 'call gone revision_changed unknown_call'],
    call_list: ['prepare', false, 'listed'],
    call_words_add: ['you', true, 'already_have door_off out_of_order part_kept too_long unknown_call words_added words_replaced'],
    capture_report: ['you', false, 'noted unknown_device'],
    capture_status: ['read', false, 'status'],
    line_set: ['you', true, 'changed unknown_line'],
    text_add: ['you', true, 'added already_have dated_ahead door_off id_in_use limit_reached too_old unknown_line'],
    // Reading kept texts back: reads at Prepare, as sort_next is, since they
    // carry a text's words. No request ID, no kept answer, no line.
    text_threads: ['prepare', false, 'listed'],
    text_thread: ['prepare', false, 'thread unknown_thread'],
    // A read that may mark a message gone: no request ID and no kept answer.
    source_open: ['read', false, 'gone not_reachable open_this reference_level unknown_message'],
    // The Mail tab's reads: no request ID, no kept answer, no line. The two
    // whose answers hold a mail's words are at Prepare, as sort_next is.
    mail_labels: ['read', false, mailRead('labels')],
    mail_changes: ['read', false, mailRead('changes', 'page_refused', 'start', 'too_old')],
    mail_list: ['prepare', false, mailRead('listed', 'page_refused')],
    thread_get: ['prepare', false, mailRead('gone', 'thread')],
    // A file to save: the person's alone, a read with no request ID. No agent
    // reaches it, so no reference_level.
    attachment_get: ['you', false, mailRead('file', 'gone', 'too_large').split(' ').filter((name) => name !== 'reference_level').join(' ')],
    attachment_allow: ['you', true, 'allowed missing needs_sign_in not_reachable rate_limited reference_level unsupported'],
    attachment_permissions: ['prepare', false, 'listed reference_level'],
    attachment_read_allowed: ['prepare', false, 'expired missing needs_sign_in not_reachable original rate_limited reference_level stale_revision unsupported'],
    attachment_revoke: ['you', true, 'revoked unknown_permission'],
    // Organising mail: the person's alone, a change with a request ID and a
    // kept answer. No agent reaches it, so no reference_level.
    mail_change: ['you', true, mailRead('changed', 'needs_wider_permission').split(' ').filter((name) => name !== 'reference_level').join(' ')],
    draft_save: ['you', true, draftResults('draft_busy', 'draft_changed', 'draft_read_only', 'prepared_create_unknown', 'prepared_preflight_failed', 'prepared_unavailable', 'refused', 'saved', 'send_closed', 'send_open', 'too_long')],
    draft_get: ['prepare', false, draftResults('draft', 'draft_attempt_unproven', 'draft_parent_changed', 'reference_level', 'too_long')],
    text_send: ['you', true, 'accepted attachments_refused refused text_too_large unavailable'],
    text_send_pending: ['you', false, 'door_off listed refused unavailable'],
    text_send_reserve: ['you', true, 'changed_since door_off not_found refused reserved too_many_parts unavailable'],
    text_send_read: ['you', false, 'door_off not_found read refused unavailable'],
    text_send_ack: ['you', true, 'adopted changed_since door_off not_found refused unavailable'],
    text_send_claim: ['you', true, 'changed_since claimed door_off not_found refused unavailable'],
    text_send_handoff: ['you', true, 'changed_since door_off handed_off not_found refused unavailable'],
    text_send_settle: ['you', true, 'changed_since door_off not_found refused settled unavailable'],
    text_send_disposition: ['you', false, 'changed_since door_off kept not_found refused retired unavailable'],
    text_action_prepare: ['prepare', true, 'attachments_refused group missing no_line prepared too_long too_many unavailable'],
    text_action_list: ['read', false, 'listed'],
    text_action_get: ['prepare', false, 'action unknown_action'],
    text_action_decide: ['you', true, 'accepted already_decided attachments_refused changed_since denied refused text_too_large unavailable unknown_action'],
    text_send_attempt_status: ['you', false, 'found not_found'],
    text_send_cancel: ['you', true, 'cancelled found not_found unavailable'],
    text_send_origin: ['you', false, 'found not_found'],
    text_send_preview: ['you', false, 'eligible group missing no_line'],
    text_send_status: ['you', false, 'found not_found'],
    draft_discard: ['you', true, draftResults('discarded', 'draft_attempt_unproven', 'draft_busy', 'draft_changed', 'draft_parent_changed', 'draft_read_only', 'send_closed', 'send_open')],
    action_prepare: ['prepare', true, 'already_prepared mailbox_unavailable prepared too_long too_many'],
    action_list: ['read', false, 'listed'],
    action_get: ['prepare', false, 'action unknown_action'],
    action_discard: ['you', true, 'discarded unknown_action'],
    // Calendar proposals: an agent at Prepare proposes and reads; the owner
    // edits, dismisses and adds the version they saw. What came of an add is a
    // read that may close its claim from a readback: no request ID, no line.
    event_propose: ['prepare', true, 'already_proposed calendar_unavailable proposed unknown_matter'],
    event_list: ['read', false, 'listed'],
    event_get: ['prepare', false, 'proposal unknown_proposal'],
    event_edit: ['act', true, 'edited not_pending unknown_proposal'],
    event_dismiss: ['you', true, 'dismissed not_pending unknown_proposal'],
    event_add: ['you', true, 'add_unknown added calendar_unavailable cannot_apply conflict refused unknown_proposal'],
    github_issue_create: ['you', true, 'issue_already_attached issue_created issue_creation_held issue_destination_changed issue_destination_unverified issue_refused issue_unconfigured issue_unknown request_id_reused unknown_matter'],
    github_issue_inventory: ['you', false, 'issue_destination_changed issue_inventory issue_inventory_incomplete issue_inventory_unavailable'],
    github_issue_lookup: ['you', false, 'issue_destination_changed issue_found issue_in_progress issue_no_claim issue_unverified unknown_matter'],
    github_issue_attach: ['you', true, 'issue_already_attached issue_attached issue_destination_changed issue_in_progress issue_no_claim issue_unverified unknown_matter'],
    github_issue_status: ['you', false, 'issue_status'],
    github_issue_link_status: ['act', false, 'issue_in_progress issue_link_status issue_no_claim issue_unconfigured issue_unverified unknown_matter'],
    github_issue_read: ['you', false, 'issue_in_progress issue_no_claim issue_read issue_stale issue_unconfigured issue_unverified'],
    github_issue_update: ['you', true, 'issue_conflict issue_in_progress issue_no_claim issue_refused issue_stale issue_sync_held issue_unchanged issue_unconfigured issue_unknown issue_unverified issue_updated request_id_reused'],
    github_issue_edit_details: ['you', true, 'issue_conflict issue_details_unchanged issue_details_unknown issue_in_progress issue_no_claim issue_refused issue_stale issue_sync_held issue_unconfigured issue_unverified issue_updated'],
    github_issue_member_choices: ['you', false, 'issue_in_progress issue_member_choices issue_member_unavailable issue_no_claim issue_sync_held issue_unconfigured issue_unverified'],
    github_issue_change_member: ['you', true, 'issue_in_progress issue_member_unavailable issue_member_unchanged issue_member_unknown issue_no_claim issue_refused issue_sync_held issue_unconfigured issue_unverified issue_updated'],
    github_issue_comment: ['you', true, 'comment_added comment_ambiguous comment_refused comment_unknown issue_in_progress issue_no_claim issue_stale issue_sync_held issue_unconfigured issue_unverified request_id_reused'],
    github_issue_propose: ['act', true, 'already_proposed issue_already_attached issue_in_progress issue_unconfigured proposed unknown_matter'],
    github_issue_proposal_list: ['act', false, 'listed'],
    github_issue_proposal_get: ['act', false, 'proposal unknown_proposal'],
    github_issue_proposal_edit: ['act', true, 'edited not_pending unknown_proposal'],
    github_issue_proposal_dismiss: ['you', true, 'dismissed not_pending unknown_proposal'],
    github_issue_proposal_approve: ['you', true, 'issue_already_attached issue_created issue_creation_held issue_destination_changed issue_destination_unverified issue_refused issue_unconfigured issue_unknown request_id_reused unknown_matter unknown_proposal'],
    event_status: ['you', false, 'add_unknown added conflict pending unknown_proposal'],
    // The one operation that makes mail leave: the person's alone, with a
    // request ID. What came of a send is a read that may write the claim's
    // outcome: no request ID, no kept answer, no line. A withdrawal is the
    // person's too, and a change.
    agent_mail_approval: ['you', true, 'mail_account_unavailable mail_approval_revoked mail_approval_unavailable mail_approved mail_draft_changed mail_policy_changed'],
    agent_mail_get: ['you', false, 'mail_account_unavailable mail_policy'],
    agent_mail_set: ['you', true, 'mail_account_unavailable mail_policy_changed mail_policy_saved'],
    mail_send: ['act', true, draftResults('agent_mail_approval_required', 'agent_mail_changed', 'agent_mail_disabled', 'agent_mail_draft_unusable', 'agent_mail_signature_required', 'cancelled', 'draft_busy', 'draft_changed', 'draft_gone', 'draft_parent_changed', 'has_bcc', 'no_recipient', 'not_own_draft', 'not_sent', 'outcome_unknown', 'reference_level', 'sent', 'withdrawn')],
    send_status: ['read', false, draftResults('cancelled', 'draft_gone', 'listed', 'no_send', 'not_sent', 'outcome_unknown', 'reference_level', 'sent', 'withdrawn').split(' ').filter((name) => name !== 'gone').join(' ')],
    send_withdraw: ['you', true, draftResults('cancelled', 'copy_cannot_withdraw', 'draft_gone', 'no_send', 'not_sent', 'outcome_unknown', 'sent', 'withdrawn').split(' ').filter((name) => name !== 'gone').join(' ')],
    send_cancel: ['you', true, 'cancelled draft_busy not_sent outcome_unknown sent withdrawn'],
    // Neither takes a request ID: start's answer carries the one-time value,
    // and finish is Google's return.
    account_connect_start: ['you', false, 'no_google_setup no_key open_this'],
    account_connect_finish: ['none', false, 'connected contacts_connected refused'],
    account_list: ['read', false, 'listed'],
    account_disconnect: ['you', true, 'disconnected unknown_account'],
    contacts_status: ['you', false, 'contacts_ready not_granted not_reachable'],
    contacts_disconnect: ['you', false, 'contacts_disconnected'],
  });
  // `sort_next` hands over a message's words and is listed as a read, so the
  // door keeps no answer of it and writes no line for it.
  const next = operationList.find((operation) => operation.name === 'sort_next')!;
  assert.deepEqual([next.changes, next.request_id], [false, false]);
  // Every read that may cause bookkeeping writes, in operation list order.
  assert.deepEqual(
    operationList.filter((operation) => operation.bookkeeping === true).map((operation) => [operation.part, operation.name, operation.changes]),
    [
      ['people', 'contacts_preview', false],
      ['sorting', 'sort_status', false],
      ['sorting', 'sort_next', false],
      ['sorting', 'sort_receipt', false],
      ['sorting', 'held_list', false],
      ['sources', 'source_open', false],
      ['sources', 'capture_report', false],
      ['effects', 'draft_get', false],
      ['effects', 'send_status', false],
      ['effects', 'text_send_status', false],
      ['effects', 'text_send_pending', false],
      ['effects', 'text_send_disposition', false],
      ['effects', 'event_status', false],
      ['effects', 'github_issue_read', false],
    ],
  );
  // The three sign-in operations, the two that connect a mailbox, and the
  // one that hands a capture device its token take no request ID, so no
  // answer of theirs is kept.
  for (const name of ['sign_in', 'sign_out', 'password_set', 'account_connect_start', 'account_connect_finish', 'capture_pair_finish']) {
    assert.equal(operationList.find((operation) => operation.name === name)?.request_id, false);
  }
  // The sign-ins an answer shows once: an agent's token, and a pairing code.
  assert.deepEqual(
    operationList.filter((operation) => operation.part === 'access' && operation.shown_once !== undefined).map((operation) => [operation.name, operation.shown_once]),
    [['agent_create', ['token']], ['agent_set', ['token']], ['capture_pair_start', ['code']]],
  );
});

test("the door's contract names every read that may write bookkeeping, as the operations list marks them", async () => {
  const contract = await readFile(path.join(import.meta.dirname, '..', 'CONTEXT.md'), 'utf8');
  const marked = operationList.filter((operation) => operation.bookkeeping === true);
  const sorting = marked.filter((operation) => operation.part === 'sorting');
  const others = marked.filter((operation) => operation.part !== 'sorting');
  assert.deepEqual(others.map((operation) => operation.name), ['contacts_preview', 'source_open', 'capture_report', 'draft_get',
    'send_status', 'text_send_status', 'text_send_pending', 'text_send_disposition', 'event_status', 'github_issue_read']);
  const words = ['none', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen'];
  // The sentence that says which reads they are, and its count, from the list.
  assert.ok(
    contract.includes(`The ${words[marked.length]} that say so are [sorting](../sorting/CONTEXT.md)'s ${words[sorting.length]} reads, whose step 9 says what is written and why, [people](../people/CONTEXT.md)'s \`contacts_preview\`, [sources](../sources/CONTEXT.md)' \`source_open\` and \`capture_report\`, and [effects](../effects/CONTEXT.md)' \`draft_get\`, \`send_status\`, \`text_send_status\`, \`text_send_pending\`, \`text_send_disposition\`, \`event_status\` and \`github_issue_read\``),
    'the sentence on reads that write bookkeeping',
  );
  // And the check row that names them.
  assert.ok(contract.includes(`| The reads that say \`bookkeeping\` are sorting's ${words[sorting.length]}, \`contacts_preview\`, \`source_open\`, \`capture_report\`, \`draft_get\`, \`send_status\`, \`text_send_status\`, \`text_send_pending\`, \`text_send_disposition\`, \`event_status\` and \`github_issue_read\` |`), 'the check row');
  // No other count of them is left behind.
  assert.equal(/The (four|five|six|seven|eight) that say so are|are sorting's four \|/.test(contract), false);
});

test('the door opens only when every listed operation has its work and no work is unlisted', () => {
  const store = standIn();
  const { whoami: _whoami, ...missing } = workFor();
  assert.throws(() => openDoor({ store, work: missing }), /whoami is listed but no part does its work/);
  assert.throws(() => openDoor({ store, work: workFor({ extra_thing: async () => ({ answer: { result: 'x', description: 'x' } }) }) }), /extra_thing is not in the operations list/);
});

test('an answer that is not one of the named results is never returned or recorded', async () => {
  const store = standIn();
  const door = openDoor({
    store,
    work: workFor({ agent_set: async () => ({ answer: { result: 'made_up_result', description: 'Not in the list.' } }) }),
  });
  await assert.rejects(door.run(you, 'agent_set', { request_id: 'request-0001', agent: 'abc', on: true }), /not one of its named results/);
  assert.deepEqual(store.landed, []);
});

test('an unknown operation is refused without running anything', async () => {
  const store = standIn();
  const door = openDoor({ store, work: workFor() });
  const ran = await door.run(you, 'no_such_operation', {});
  assert.equal(ran.answer.result, 'invalid_input');
  assert.deepEqual(store.landed, []);
});

// Test-only operations that carry the device mark. No operation in the list
// carries it yet, so the rule for a marked one is shown with these, which
// only a door a test opens serves. The first comes through the texts door and
// writes a row. The second comes through it too and writes nothing: its
// answer carries something only a device in good standing may be told. The
// third comes through no door, as a check-in will, and writes nothing.
const DOOR_OFF_WORDS = 'The texts door of this device is off, so nothing was taken in.';
const probe: Operation = {
  name: 'probe_add',
  part: 'probe',
  meaning: 'A test-only operation that a capture device may call.',
  level: 'you',
  changes: true,
  device: true,
  door: 'texts',
  request_id: true,
  input: {},
  results: { added: 'It was added.', door_off: DOOR_OFF_WORDS },
};
const probeAsk: Operation = {
  name: 'probe_ask',
  part: 'probe',
  meaning: 'A test-only operation that writes nothing.',
  level: 'you',
  changes: false,
  device: true,
  door: 'texts',
  request_id: false,
  input: {},
  results: { told: 'It was told.', door_off: DOOR_OFF_WORDS },
};
const probeCheckIn: Operation = {
  name: 'probe_check_in',
  part: 'probe',
  meaning: 'A test-only operation that comes through no door and writes nothing.',
  level: 'you',
  changes: false,
  device: true,
  door: 'none',
  request_id: false,
  input: {},
  results: { noted: 'It was noted.' },
};
const probes = [probe, probeAsk, probeCheckIn];
const PROTECTED = 'a made-up value only a device in good standing is told';
// The work never looks at a door: the door of operations does.
const probeWork: Work = async () => ({ answer: { result: 'added', description: 'A stand-in answer.' }, on: 'probe:1', writes: [{ sql: 'INSERT probe', values: [] }] });
const probesWork: Record<string, Work> = {
  probe_add: probeWork,
  probe_ask: async () => ({ answer: { result: 'told', description: 'A stand-in answer.', value: PROTECTED } }),
  probe_check_in: async () => ({ answer: { result: 'noted', description: 'A stand-in answer.', value: PROTECTED } }),
};
const doors = { texts: true, calls: true, contacts_in: true, people_out: false } as const;
const device: Caller = { kind: 'device', id: '9c41', on: true, doors };
// A stand-in for what access hands the door with a device: the check a
// landing begins with, which says which door it was asked about, and the
// device as it would be read again.
const CHECK = 'CHECK standing';
function standingAs(again: Caller = device): Standing {
  return { holds: (door) => ({ sql: CHECK, values: [door ?? null] }), again: async () => again };
}

test('a device may call only an operation that carries the device mark: unmarked operations refuse it, whatever their level, and nothing runs', async () => {
  assert.deepEqual(operationList.filter((operation) => operation.device === true).map((operation) => [operation.name, operation.door]),
    [['contact_suggest_in', 'contacts_in'], ['call_add', 'calls'], ['call_words_add', 'calls'], ['capture_report', 'none'], ['text_add', 'texts'],
      ['text_send_pending', 'texts'], ['text_send_reserve', 'texts'], ['text_send_read', 'texts'], ['text_send_ack', 'texts'],
      ['text_send_claim', 'texts'], ['text_send_handoff', 'texts'], ['text_send_settle', 'texts'], ['text_send_disposition', 'texts']]);
  const closed = operationList.filter((operation) => !operation.device);
  // Every work fails the test if it runs.
  const never: Record<string, Work> = {};
  for (const operation of operationList) {
    never[operation.name] = async () => {
      throw new Error(`${operation.name} ran for a device.`);
    };
  }
  const store = standIn();
  const at = new Date('2026-01-02T03:04:05.006Z');
  const door = openDoor({ store, now: () => at, work: never });
  const levels = new Set(operationList.map((operation) => operation.level));
  assert.deepEqual([...levels].sort(), ['act', 'none', 'prepare', 'read', 'you']);
  // `sign_in` needs no session, and its work records a right password as the
  // person, so it is the call a device must never reach. The inputs here are
  // ones the operation would take, so the refusal is the rule's and not the
  // input check's.
  const taken: [string, unknown][] = [
    ['sign_in', { password: 'a made-up password of some length' }],
    ['capture_pair_finish', { code: 'dlp_a-made-up-code' }],
    ['whoami', {}],
    ['matter_done', { request_id: 'request-brief01', matter: 'abc', version: 1 }],
    ['matter_undo_done', { request_id: 'request-brief02', matter: 'abc', done_version: 2 }],
    ['agent_list', {}],
    ['capture_list', {}],
    ['agent_set', { request_id: 'request-0001', agent: 'abc', on: true }],
    ['capture_remove', { request_id: 'request-0002', device: 'abc' }],
  ];
  for (const [name, input] of taken) {
    const ran = await door.run(device, name, input);
    assert.equal(ran.answer.result, 'not_allowed', name);
    assert.equal(ran.answer.description, `${ANY_OPERATION_RESULTS.not_allowed} \`${name}\` is not open to a capture device.`);
    assert.equal(ran.session, undefined, name);
  }
  store.landed.length = 0;
  for (const operation of closed) {
    assert.equal((await door.run(device, operation.name, {})).answer.result, 'not_allowed', operation.name);
  }
  // A refused change is a refused change by a caller with a sign-in: one
  // bounded refusal landing each, under the device's name. A refused read
  // leaves none. Nothing else was written: no change and no kept answer.
  const changes = closed.filter((operation) => operation.changes);
  assert.ok(changes.length > 20 && changes.length < operationList.length);
  assert.equal(store.landed.length, changes.length);
  for (let index = 0; index < changes.length; index += 1) {
    const writes = store.landed[index]!;
    const ordinary = writes.find((write) => write.sql.startsWith('INSERT INTO activity ') && write.values[2] === changes[index]!.name);
    assert.deepEqual(ordinary?.values.slice(0, 5), [at.toISOString(), 'device:9c41', changes[index]!.name, null, 'not_allowed']);
    assert.ok(writes.some((write) => write.sql.startsWith('INSERT INTO operations_refusal_day ')));
    assert.equal(writes.some((write) => write.sql.startsWith('INSERT INTO operations_requests')), false);
  }
  // One request's several calls are refused the same way.
  const call = door.calls(device);
  assert.equal((await call('sign_in', taken[0]![1])).answer.result, 'not_allowed');
  assert.equal((await call('whoami', {})).answer.result, 'not_allowed');
  // A name that is no operation is no operation for a device either.
  assert.equal((await door.run(device, 'no_such_operation', {})).answer.result, 'invalid_input');
});

test('an operation that carries the device mark runs for a device and for the person, and for nobody else: an agent at either level is not_allowed and a caller with no sign-in is not_signed_in', async () => {
  const at = new Date('2026-01-02T03:04:05.006Z');
  const open = (): { store: ReturnType<typeof standIn>; door: ReturnType<typeof openDoor> } => {
    const store = standIn();
    return { store, door: openDoor({ store, now: () => at, operations: [...operationList, ...probes], work: workFor(probesWork) }) };
  };
  const input = (): Record<string, unknown> => ({ request_id: crypto.randomUUID() });
  const line = (who: string, result: string, on: string | null): Write => activityWrite({ at: at.toISOString(), who: who as never, operation: 'probe_add', on, result });

  // The device: its work runs, and the change is recorded under the device.
  const asDevice = open();
  assert.equal((await asDevice.door.run(device, 'probe_add', input(), [], standingAs())).answer.result, 'added');
  // One landing. It begins with the check of the device's standing, for the
  // door the operation says it comes through, before the work's row, the
  // line and the kept answer.
  assert.equal(asDevice.store.landed.length, 1);
  assert.deepEqual(asDevice.store.landed[0]!.slice(0, 3), [{ sql: CHECK, values: ['texts'] }, { sql: 'INSERT probe', values: [] }, line('device:9c41', 'added', 'probe:1')]);
  assert.ok(asDevice.store.landed[0]![3]!.sql.startsWith('INSERT INTO operations_requests'));
  assert.equal(asDevice.store.landed[0]!.length, 4);
  // A device whose door for this operation is off is refused by the door of
  // operations, with the operation's own result and its own words for it.
  // The work does not run. It is a refused change: its line, and no kept
  // answer, so the same request sent again once the door is on runs afresh.
  const shut = input();
  assert.deepEqual(await asDevice.door.run({ ...device, doors: { ...doors, texts: false } }, 'probe_add', shut, [], standingAs()), { answer: { result: 'door_off', description: DOOR_OFF_WORDS } });
  assert.deepEqual(asDevice.store.landed[1]!.find((write) => write.sql.startsWith('INSERT INTO activity '))?.values.slice(0, 5), [at.toISOString(), 'device:9c41', 'probe_add', null, 'door_off']);
  assert.ok(asDevice.store.landed[1]!.some((write) => write.sql.startsWith('INSERT INTO operations_refusal_day ')));
  // Another door being off is nothing to this operation.
  assert.equal((await asDevice.door.run({ ...device, doors: { ...doors, calls: false, contacts_in: false } }, 'probe_add', input(), [], standingAs())).answer.result, 'added');
  asDevice.store.landed.pop();
  // A device let in with no standing to check is let no further: its work
  // does not run and nothing lands.
  await assert.rejects(asDevice.door.run(device, 'probe_add', input()), /let in with no standing/);
  assert.equal(asDevice.store.landed.length, 2);

  // The person.
  const asPerson = open();
  assert.equal((await asPerson.door.run(you, 'probe_add', input())).answer.result, 'added');
  // The person is asked no door and has no standing to check.
  assert.deepEqual(asPerson.store.landed[0]!.slice(0, 2), [{ sql: 'INSERT probe', values: [] }, line('you', 'added', 'probe:1')]);

  // An agent, at Read and at Prepare: not allowed, and the refusal recorded.
  for (const level of ['read', 'prepare'] as const) {
    const asAgent = open();
    const ran = await asAgent.door.run({ kind: 'agent', id: '4f2a', name: 'sorter', level, on: true }, 'probe_add', input());
    assert.equal(ran.answer.result, 'not_allowed', level);
    assert.equal(asAgent.store.landed.length, 1, level);
    assert.deepEqual(asAgent.store.landed[0]!.find((write) => write.sql.startsWith('INSERT INTO activity '))?.values.slice(0, 5), [at.toISOString(), 'agent:4f2a', 'probe_add', null, 'not_allowed'], level);
    assert.ok(asAgent.store.landed[0]!.some((write) => write.sql.startsWith('INSERT INTO operations_refusal_day ')), level);
  }

  // A caller with no sign-in: nothing runs and nothing is recorded.
  const asNobody = open();
  assert.equal((await asNobody.door.run({ kind: 'nobody' }, 'probe_add', input())).answer.result, 'not_signed_in');
  assert.deepEqual(asNobody.store.landed, []);

  // The same request ID from a device and from the person is not the same
  // call: who asked is part of what a request ID is kept with.
  const said: string[] = [];
  const kept = standIn();
  const remembering: Store & { landed: Write[][] } = {
    ...kept,
    async rows<Row>(sql: string) {
      const found = kept.landed.flat().find((write) => write.sql.startsWith('INSERT INTO operations_requests'));
      return (sql.includes('operations_requests') && found !== undefined ? [{ fingerprint: found.values[1], answer: found.values[2] }] : []) as Row[];
    },
  };
  const shared = openDoor({
    store: remembering,
    operations: [...operationList, probe],
    work: workFor({
      probe_add: async (call) => {
        said.push(call.caller.kind);
        return probeWork(call);
      },
    }),
  });
  const same = { request_id: 'request-0001' };
  assert.equal((await shared.run(device, 'probe_add', same, [], standingAs())).answer.result, 'added');
  assert.equal((await shared.run(device, 'probe_add', same, [], standingAs())).answer.result, 'added');
  // The repeat was given the kept answer out of a landing that was the check
  // of its standing and nothing else.
  assert.deepEqual(kept.landed.at(-1), [{ sql: CHECK, values: ['texts'] }]);
  assert.equal((await shared.run(you, 'probe_add', same)).answer.result, 'request_id_reused');
  assert.deepEqual(said, ['device']);
});

test("a device's landing that clashes on its standing lands nothing of the work, and the device is read again: the answer is a new call's, and the first reading is not used again", async () => {
  const at = new Date('2026-01-02T03:04:05.006Z');
  const line = (result: string): Write => activityWrite({ at: at.toISOString(), who: 'device:9c41', operation: 'probe_add', on: null, result });
  // A store in which the device's standing no longer holds: every landing
  // that begins with the check for a door in `closed`, or for any door when
  // the device is gone or off, clashes, as the real check would.
  const failing = (fails: (door: unknown) => boolean): Store & { landed: Write[][] } => {
    const plain = standIn();
    return { ...plain, land: async (writes) => (writes.some((write) => write.sql === CHECK && fails(write.values[0])) ? (plain.landed.push([...writes]), 'clash') : plain.land(writes)) };
  };
  const seenBy: Caller[] = [];
  const open = (store: Store): ReturnType<typeof openDoor> =>
    openDoor({
      store,
      now: () => at,
      operations: [...operationList, probe],
      work: workFor({
        probe_add: async (call) => {
          seenBy.push(call.caller);
          return probeWork(call);
        },
      }),
    });
  const input = (): Record<string, unknown> => ({ request_id: crypto.randomUUID() });
  const landedWork = (store: { landed: Write[][] }): number => store.landed.filter((writes, index) => index > 0 || !writes.some((write) => write.sql === CHECK)).flat().filter((write) => write.sql === 'INSERT probe').length;

  // Removed, or paired again: read again, the token is nobody's.
  const gone = failing(() => true);
  assert.deepEqual(await open(gone).run(device, 'probe_add', input(), [], standingAs({ kind: 'nobody' })), {
    answer: { result: 'not_signed_in', description: `${ANY_OPERATION_RESULTS.not_signed_in} \`probe_add\` needs a sign-in.` },
  });
  // The one landing was the one that clashed. Nobody leaves no line.
  assert.equal(gone.landed.length, 1);
  assert.equal(landedWork(gone), 0);

  // Switched off: read again, it is a switched-off device, and its refused
  // change leaves its line.
  const off = failing(() => true);
  const ran = await open(off).run(device, 'probe_add', input(), [], standingAs({ ...device, on: false }));
  assert.equal(ran.answer.result, 'switched_off');
  assert.equal(off.landed.slice(1).length, 1);
  assert.deepEqual(off.landed[1]!.find((write) => write.sql.startsWith('INSERT INTO activity '))?.values.slice(0, 5), [at.toISOString(), 'device:9c41', 'probe_add', null, 'switched_off']);
  assert.equal(landedWork(off), 0);

  // Its door closed: read again, the door it comes through is off, which is
  // the door of operations' own refusal, in the operation's words. The work
  // is not run a second time, and no answer is kept.
  seenBy.length = 0;
  const shut = failing((door) => door === 'texts');
  const closed: Caller = { ...device, doors: { ...doors, texts: false } };
  const again = await open(shut).run(device, 'probe_add', input(), [], standingAs(closed));
  assert.deepEqual(again, { answer: { result: 'door_off', description: DOOR_OFF_WORDS } });
  assert.deepEqual(seenBy, [device]);
  assert.equal(shut.landed.slice(1).length, 1);
  assert.deepEqual(shut.landed[1]!.find((write) => write.sql.startsWith('INSERT INTO activity '))?.values.slice(0, 5), [at.toISOString(), 'device:9c41', 'probe_add', null, 'door_off']);
  assert.equal(landedWork(shut), 0);

  // A clash that was not the device's standing: it is still read again, and
  // the work runs again for the same device, as after any clash.
  seenBy.length = 0;
  let clashes = 1;
  const plain = standIn();
  const once: Store & { landed: Write[][] } = { ...plain, land: async (writes) => (clashes-- > 0 ? 'clash' : plain.land(writes)) };
  assert.equal((await open(once).run(device, 'probe_add', input(), [], standingAs())).answer.result, 'added');
  assert.deepEqual(seenBy, [device, device]);
  assert.deepEqual(plain.landed[0]![0], { sql: CHECK, values: ['texts'] });

  // One request's several calls share the standing, as they share the caller.
  const batch = standIn();
  const call = open(batch).calls(device, [], standingAs());
  assert.equal((await call('probe_add', input())).answer.result, 'added');
  assert.equal((await call('probe_add', input())).answer.result, 'added');
  assert.deepEqual(batch.landed.map((writes) => writes[0]), [{ sql: CHECK, values: ['texts'] }, { sql: CHECK, values: ['texts'] }]);
});

test('a kept answer is given again to a device only out of a landing that checks its standing, on the first pass and on the second; when the check clashes the device is read again and answered as a new call, never with the kept answer', async () => {
  const at = new Date('2026-01-02T03:04:05.006Z');
  const KEPT = { result: 'added', description: 'The kept answer of an earlier call.', value: PROTECTED };
  // A store that already holds a kept answer for every request ID asked of
  // it, under whatever fingerprint the door then looks for, and in which the
  // check of standing clashes when `fails` says so.
  const holding = (fails: (door: unknown) => boolean, from = 0): Store & { landed: Write[][]; asked: number } => {
    const plain = standIn();
    const store = {
      ...plain,
      asked: 0,
      async rows<Row>(sql: string): Promise<Row[]> {
        if (!sql.includes('operations_requests')) {
          return [];
        }
        store.asked += 1;
        return (store.asked > from ? [{ fingerprint: wanted, answer: JSON.stringify(KEPT) }] : []) as Row[];
      },
      land: async (writes: readonly Write[]) => (writes.some((write) => write.sql === CHECK && fails(write.values[0])) || writes.some((write) => write.sql === 'INSERT probe' && store.asked <= from) ? (plain.landed.push([...writes]), 'clash' as const) : plain.land(writes)),
    };
    return store;
  };
  // The fingerprint the door keeps this request under, taken from a first
  // call of the same request into a plain store.
  const request = { request_id: 'request-0001' };
  const first = standIn();
  const open = (store: Store): ReturnType<typeof openDoor> => openDoor({ store, now: () => at, operations: [...operationList, ...probes], work: workFor({ ...probesWork, probe_add: async (call) => (ran.push(call.caller.kind), probeWork(call)) }) });
  const ran: string[] = [];
  await open(first).run(device, 'probe_add', request, [], standingAs());
  const wanted = String(first.landed[0]!.find((write) => write.sql.startsWith('INSERT INTO operations_requests'))!.values[1]);
  ran.length = 0;

  // Standing as it was: the kept answer, out of a landing that is the check.
  const steady = holding(() => false);
  assert.deepEqual(await open(steady).run(device, 'probe_add', request, [], standingAs()), { answer: KEPT });
  assert.deepEqual(steady.landed, [[{ sql: CHECK, values: ['texts'] }]]);

  // Removed or paired again, switched off, its door closed: a new call's
  // answer each time, with nothing of the kept answer in it.
  const cases: [string, Caller, unknown][] = [
    ['removed', { kind: 'nobody' }, { answer: { result: 'not_signed_in', description: `${ANY_OPERATION_RESULTS.not_signed_in} \`probe_add\` needs a sign-in.` } }],
    ['switched off', { ...device, on: false }, { answer: { result: 'switched_off', description: "The caller's sign-in is switched off. This capture device is switched off." } }],
    ['its door closed', { ...device, doors: { ...doors, texts: false } }, { answer: { result: 'door_off', description: DOOR_OFF_WORDS } }],
  ];
  const seen: Write = { sql: 'UPDATE device seen', values: [] };
  for (const [name, now, expected] of cases) {
    const store = holding(() => true);
    const answered = await open(store).run(device, 'probe_add', request, [seen], standingAs(now));
    assert.deepEqual(answered, expected, name);
    assert.equal(JSON.stringify(answered).includes(PROTECTED), false, name);
    // The pending note was in the clashing batch. No fallback batch writes it.
    assert.deepEqual(store.landed, [[{ sql: CHECK, values: ['texts'] }, seen]], name);
  }
  // On the second pass: the first pass found no kept answer and ran the
  // work, its landing clashed because another call with the same request ID
  // landed first, and the second pass finds that call's kept answer. It is
  // given only with the check, and a device whose standing went meanwhile
  // gets a new call's answer.
  const second = holding(() => false, 1);
  assert.deepEqual(await open(second).run(device, 'probe_add', request, [], standingAs()), { answer: KEPT });
  assert.deepEqual(second.landed.at(-1), [{ sql: CHECK, values: ['texts'] }]);
  assert.deepEqual(ran, ['device']);
  // The standing held when the first landing clashed, and is gone by the
  // time the kept answer would be given.
  let checks = 0;
  const late = holding(() => (checks += 1) > 1, 1);
  let reads = 0;
  const leaving: Standing = { holds: standingAs().holds, again: async () => ((reads += 1) === 1 ? device : { kind: 'nobody' }) };
  const answered = await open(late).run(device, 'probe_add', request, [], leaving);
  assert.equal(answered.answer.result, 'not_signed_in');
  assert.equal(JSON.stringify(answered).includes(PROTECTED), false);

  // The competing request can leave a kept reply and standing can go away
  // before the waiting call is allowed to make its second pass.
  const overtaken = holding(() => true, 1);
  const closed = { ...device, doors: { ...doors, texts: false } };
  assert.equal((await open(overtaken).run(device, 'probe_add', request, [seen], standingAs(closed))).answer.result, 'door_off');
  assert.equal(overtaken.asked, 2);
  assert.equal(overtaken.landed.length, 1);
});

test('a failed device receipt lookup leaves pending last-seen unwritten', async () => {
  const request = { request_id: 'request-0001' };
  const seen: Write = { sql: 'UPDATE device seen', values: [] };
  const closed: Caller = { ...device, doors: { ...doors, texts: false } };
  const scenarios = [
    { name: 'before an allowed call', caller: device, refreshed: device, failAt: 1 },
    { name: 'before an admission refusal', caller: closed, refreshed: closed, failAt: 1 },
    { name: 'after a fresh landing clashes', caller: device, refreshed: device, failAt: 2 },
    { name: 'after a fresh clash and closed door', caller: device, refreshed: closed, failAt: 2 },
    { name: 'after the final fresh clash', caller: device, refreshed: device, failAt: 3 },
  ];
  for (const { name, caller, refreshed, failAt } of scenarios) {
    const committed = standIn();
    const failed = new Error('receipt lookup failed');
    let lookups = 0;
    let work = 0;
    const store: Store = {
      ...committed,
      async rows<Row>(sql: string, ...values: (string | number | null)[]): Promise<Row[]> {
        assert.match(sql, /SELECT fingerprint, answer FROM operations_requests/);
        assert.deepEqual(values, ['device:9c41/request-0001']);
        if (++lookups === failAt) throw failed;
        return [];
      },
      async land(writes) {
        return writes.some((write) => write.sql === CHECK) ? 'clash' : committed.land(writes);
      },
    };
    const door = openDoor({
      store, operations: [...operationList, probe],
      work: workFor({ probe_add: async (call) => { work += 1; return probeWork(call); } }),
    });
    await assert.rejects(door.run(caller, 'probe_add', request, [seen], standingAs(refreshed)), (error) => error === failed, name);
    assert.equal(lookups, failAt, name);
    assert.equal(work, failAt - 1, name);
    assert.deepEqual(committed.landed, [], name);
  }
});

test('an interrupted kept device replay leaves no writes when its landing clashes and refreshing standing fails', async () => {
  const request = { request_id: 'request-0001' };
  const first = standIn();
  await openDoor({ store: first, operations: [...operationList, probe], work: workFor({ probe_add: probeWork }) })
    .run(device, 'probe_add', request, [], standingAs());
  const kept = first.landed[0]!.find((write) => write.sql.startsWith('INSERT INTO operations_requests'))!;

  const committed = standIn();
  const attempted: Write[][] = [];
  const store: Store = {
    ...committed,
    async rows<Row>(sql: string) {
      assert.match(sql, /SELECT fingerprint, answer FROM operations_requests/);
      return [{ fingerprint: kept.values[1], answer: kept.values[2] }] as Row[];
    },
    async land(writes) {
      attempted.push([...writes]);
      return writes.some((write) => write.sql === CHECK) ? 'clash' : committed.land(writes);
    },
  };
  const seen: Write = { sql: 'UPDATE device seen', values: [] };
  const lost = new Error('standing could not be refreshed');
  const door = openDoor({
    store, operations: [...operationList, probe],
    work: workFor({ probe_add: async () => assert.fail('a retained reply does not run the work') }),
  });
  await assert.rejects(door.run(device, 'probe_add', request, [seen], {
    holds: standingAs().holds,
    async again() { throw lost; },
  }), (error) => error === lost);
  assert.deepEqual(committed.landed, []);
  assert.deepEqual(attempted, [[{ sql: CHECK, values: ['texts'] }, seen]]);
});

test('a marked operation whose work hands back nothing to write still gives a device its result only out of a landing that checks its standing, for the door it comes through or for none', async () => {
  const store = standIn();
  const door = openDoor({ store, operations: [...operationList, ...probes], work: workFor(probesWork) });
  // A result with nothing to write: the landing is the check alone.
  assert.deepEqual((await door.run(device, 'probe_ask', {}, [], standingAs())).answer, { result: 'told', description: 'A stand-in answer.', value: PROTECTED });
  assert.deepEqual((await door.run(device, 'probe_check_in', {}, [], standingAs())).answer, { result: 'noted', description: 'A stand-in answer.', value: PROTECTED });
  // One that comes through no door asks of no door, and only of the device.
  assert.deepEqual(store.landed, [[{ sql: CHECK, values: ['texts'] }], [{ sql: CHECK, values: [null] }]]);
  // The person's call of the same two lands nothing, as any read with nothing to write.
  assert.equal((await door.run(you, 'probe_ask', {})).answer.result, 'told');
  assert.equal(store.landed.length, 2);

  // The check clashes: the device is read again and gets a new call's
  // answer, with nothing of the result in it. A read's refusal leaves no line.
  const failing = (): Store & { landed: Write[][] } => {
    const plain = standIn();
    return { ...plain, land: async (writes) => (writes.some((write) => write.sql === CHECK) ? (plain.landed.push([...writes]), 'clash') : plain.land(writes)) };
  };
  const closed: Caller = { ...device, doors: { ...doors, texts: false } };
  const cases: [string, string, Caller, string][] = [
    ['probe_ask', 'removed', { kind: 'nobody' }, 'not_signed_in'],
    ['probe_ask', 'switched off', { ...device, on: false }, 'switched_off'],
    ['probe_ask', 'its door closed', closed, 'door_off'],
    ['probe_check_in', 'removed', { kind: 'nobody' }, 'not_signed_in'],
    ['probe_check_in', 'switched off', { ...device, on: false }, 'switched_off'],
  ];
  for (const [operation, name, now, result] of cases) {
    const gone = failing();
    const answered = await openDoor({ store: gone, operations: [...operationList, ...probes], work: workFor(probesWork) }).run(device, operation, {}, [], standingAs(now));
    assert.equal(answered.answer.result, result, `${operation}, ${name}`);
    assert.equal(JSON.stringify(answered).includes(PROTECTED), false, `${operation}, ${name}`);
    assert.equal(gone.landed.length, 1, `${operation}, ${name}`);
  }
  // A door that is off is nothing to an operation that comes through none:
  // the device as read with a door closed is still given its result.
  const through = standIn();
  assert.equal((await openDoor({ store: through, operations: [...operationList, ...probes], work: workFor(probesWork) }).run(closed, 'probe_check_in', {}, [], standingAs(closed))).answer.result, 'noted');
  assert.deepEqual(through.landed, [[{ sql: CHECK, values: [null] }]]);
});

test('an operation marked for a device says which door it comes through, or that it comes through none: one that leaves it out is refused when the list is made into a door, and is not an operation', () => {
  const opens = (operation: unknown): void => void openDoor({ store: standIn(), operations: [...operationList, operation as Operation], work: workFor({ [(operation as Operation).name]: probeWork }) });
  // The three as they are.
  for (const one of probes) {
    assert.equal(isOperation(one), true, one.name);
    opens(one);
  }
  const { door: _door, ...noDoor } = probe;
  const { door_off: _words, ...noWords } = probe.results;
  const unmarked = { ...noDoor, device: undefined, results: noWords };
  delete (unmarked as { device?: unknown }).device;
  assert.equal(isOperation(unmarked), true);
  opens(unmarked);
  const wrong: [string, unknown, RegExp][] = [
    ['marked, with no door named', noDoor, /does not say which door it comes through, or that it comes through none/],
    ['marked, with a door that is not one a person can switch', { ...probe, door: 'people_out' }, /does not say which door/],
    ['marked, with a door that is no door', { ...probe, door: 'voicemail' }, /does not say which door/],
    ['marked, with a door given as true', { ...probe, door: true }, /does not say which door/],
    ['through a door, with no words for the door being off', { ...probe, results: noWords }, /must list `door_off` among its results exactly when it comes through a door/],
    ['through no door, with words for a door being off', { ...probe, door: 'none' }, /must list `door_off`/],
    ['not marked, naming a door', { ...unmarked, door: 'texts' }, /names a door but is not marked/],
    ['not marked, naming none', { ...unmarked, door: 'none' }, /names a door but is not marked/],
  ];
  for (const [name, operation, message] of wrong) {
    assert.equal(isOperation(operation), false, name);
    assert.throws(() => opens(operation), message, name);
  }
  // The type says it too: this does not compile without the line above it.
  // @ts-expect-error A marked operation must name its door.
  const forgotten: Operation = { ...noDoor };
  assert.equal(isOperation(forgotten), false);
  // And the list's own test, above, holds every operation in the list to it.
});

test("door_off is the door's answer alone: a work that hands it back is an error, and nothing of it is returned, recorded or kept", async () => {
  const store = standIn();
  let ran = 0;
  const door = openDoor({
    store,
    operations: [...operationList, ...probes],
    work: workFor({
      ...probesWork,
      // A work that answers for its door itself, with a row to write.
      probe_add: async () => {
        ran += 1;
        return { answer: { result: 'door_off', description: "A work's own words for its door." }, on: 'probe:1', writes: [{ sql: 'INSERT probe', values: [] }] };
      },
      probe_ask: async () => ({ answer: { result: 'door_off', description: "A work's own words for its door." } }),
    }),
  });
  const wrong = (name: string): RegExp => new RegExp(`The work of ${name} answered door_off, which only the door answers`);
  // From a device in good standing, and from the person: the same error.
  await assert.rejects(door.run(device, 'probe_add', { request_id: 'request-0001' }, [], standingAs()), wrong('probe_add'));
  await assert.rejects(door.run(you, 'probe_add', { request_id: 'request-0002' }), wrong('probe_add'));
  await assert.rejects(door.run(device, 'probe_ask', {}, [], standingAs()), wrong('probe_ask'));
  assert.equal(ran, 2);
  // Nothing landed: no row of the work, no line, and no kept answer, so no
  // answer named `door_off` is ever kept under a request ID.
  assert.deepEqual(store.landed, []);
  // The door's own refusal is the only `door_off` there is: a line, in the
  // operation's words, and nothing kept. The work does not run for it.
  const closed: Caller = { ...device, doors: { ...doors, texts: false } };
  assert.deepEqual(await door.run(closed, 'probe_add', { request_id: 'request-0003' }, [], standingAs(closed)), { answer: { result: 'door_off', description: DOOR_OFF_WORDS } });
  assert.equal(ran, 2);
  const landed: Write[][] = store.landed;
  assert.equal(landed.length, 1);
  assert.equal(landed[0]!.some((write) => write.sql.startsWith('INSERT INTO operations_requests')), false);
});

test('a device that is switched off is refused every operation, a marked one included, and a refused change leaves its line', async () => {
  const store = standIn();
  const at = new Date('2026-01-02T03:04:05.006Z');
  const never: Record<string, Work> = {};
  for (const operation of [...operationList, ...probes]) {
    never[operation.name] = async () => {
      throw new Error(`${operation.name} ran for a switched-off device.`);
    };
  }
  const door = openDoor({ store, now: () => at, operations: [...operationList, ...probes], work: never });
  const off: Caller = { ...device, on: false };
  for (const operation of [...operationList, ...probes]) {
    const ran = await door.run(off, operation.name, {});
    assert.deepEqual(ran, { answer: { result: 'switched_off', description: "The caller's sign-in is switched off. This capture device is switched off." } }, operation.name);
  }
  const changes = [...operationList, ...probes].filter((operation) => operation.changes);
  assert.equal(store.landed.length, changes.length);
  for (let index = 0; index < changes.length; index += 1) {
    const writes = store.landed[index]!;
    const ordinary = writes.find((write) => write.sql.startsWith('INSERT INTO activity ') && write.values[2] === changes[index]!.name);
    assert.deepEqual(ordinary?.values.slice(0, 5), [at.toISOString(), 'device:9c41', changes[index]!.name, null, 'switched_off']);
    assert.ok(writes.some((write) => write.sql.startsWith('INSERT INTO operations_refusal_day ')));
  }
});

test("the door opens only when an operation that carries the device mark is at the person's level", () => {
  for (const level of ['read', 'prepare', 'none'] as const) {
    assert.throws(
      () => openDoor({ store: standIn(), operations: [...operationList, { ...probe, level }], work: workFor({ probe_add: probeWork }) }),
      /probe_add is marked for a capture device but is not at the person's level/,
    );
  }
});

test('a refusal says what was found and never repeats what was sent', async () => {
  const door = openDoor({ store: standIn(), work: workFor() });
  const sent = 'a value that might be a secret';
  const ran = await door.run(you, 'agent_create', { request_id: 'request-0001', name: sent.repeat(4), level: sent });
  assert.equal(ran.answer.result, 'invalid_input');
  assert.equal(JSON.stringify(ran).includes(sent), false);
  assert.ok(ran.answer.description.startsWith(ANY_OPERATION_RESULTS.invalid_input));
});

test('when the writes keep clashing the door answers unavailable, and the caller gets no session', async () => {
  const store = standIn('clash');
  const door = openDoor({
    store,
    work: workFor({
      sign_in: async () => ({
        answer: { result: 'signed_in', description: 'A stand-in answer.' },
        session: { begin: 'never-handed-out' },
        writes: [{ sql: 'INSERT', values: [] }],
      }),
    }),
  });
  const ran = await door.run({ kind: 'nobody' }, 'sign_in', { password: 'anything' });
  assert.deepEqual(ran, { answer: { result: 'unavailable', description: ANY_OPERATION_RESULTS.unavailable } });
  assert.equal(store.landed.length, 2);
});

test('a change whose writes clash twice answers unavailable and still leaves its one line, with nothing of the change', async () => {
  const store = standIn('clash');
  const at = new Date('2026-01-02T03:04:05.006Z');
  const seen = [{ sql: 'UPDATE seen', values: [] }];
  const door = openDoor({
    store,
    now: () => at,
    work: workFor({
      agent_set: async () => ({
        answer: { result: 'changed', description: 'A stand-in answer.' },
        on: 'agent:abc',
        writes: [{ sql: 'UPDATE things', values: [1] }],
      }),
    }),
  });
  const ran = await door.run(you, 'agent_set', { request_id: 'request-0001', agent: 'abc', on: true }, seen);
  assert.deepEqual(ran, { answer: { result: 'unavailable', description: ANY_OPERATION_RESULTS.unavailable } });
  // Two tries at the change, then one landing that holds the line and the
  // note that the caller was seen, and nothing else: no change, no kept answer.
  assert.equal(store.landed.length, 3);
  const [line, noted, ...rest] = store.landed[2]!;
  assert.deepEqual(line?.values, [at.toISOString(), 'you', 'agent_set', null, 'unavailable']);
  assert.equal(noted?.sql, 'UPDATE seen');
  assert.deepEqual(rest, []);

  // The `unavailable` answer is not kept. The same call again, with the same
  // request ID, is not answered from memory: it runs afresh, and lands.
  let tries = 0;
  const twice = standIn();
  const flaky: Store & { landed: Write[][] } = { ...twice, land: async (writes) => ((tries += 1) <= 2 && writes.some((write) => write.sql === 'UPDATE things') ? 'clash' : twice.land(writes)) };
  const retried = openDoor({
    store: flaky,
    now: () => at,
    work: workFor({ agent_set: async () => ({ answer: { result: 'changed', description: 'A stand-in answer.' }, writes: [{ sql: 'UPDATE things', values: [1] }] }) }),
  });
  const input = { request_id: 'request-0002', agent: 'abc', on: true };
  assert.equal((await retried.run(you, 'agent_set', input)).answer.result, 'unavailable');
  assert.equal(twice.landed.flat().some((write) => write.sql.startsWith('INSERT INTO operations_requests')), false, 'no answer was kept');
  assert.equal((await retried.run(you, 'agent_set', input)).answer.result, 'changed');
  assert.equal(twice.landed.flat().filter((write) => write.sql.startsWith('INSERT INTO operations_requests')).length, 1);

  // A read that keeps clashing leaves no line, like any other read.
  const quiet = standIn('clash');
  const reading = openDoor({
    store: quiet,
    work: workFor({ whoami: async () => ({ answer: { result: 'you', description: 'A stand-in answer.' }, writes: [{ sql: 'UPDATE things', values: [] }] }) }),
  });
  assert.equal((await reading.run(you, 'whoami', {})).answer.result, 'unavailable');
  assert.equal(quiet.landed.length, 2);
});

test('a result an operation names as not kept leaves its line and no kept answer, so the same request ID runs afresh; no other result is named', async () => {
  // Accepting a contact suggestion, text intake, the three draft and send
  // operations and the calendar add name unkept results.
  const draftUnkept = ['draft_busy', 'needs_wider_permission', 'unknown_account', 'disconnected', 'needs_sign_in', 'setup_refused', 'unreadable'];
  const saveUnkept = [...draftUnkept, 'prepared_unavailable', 'prepared_preflight_failed', 'prepared_create_unknown'];
  const sendUnkept = [...draftUnkept, 'not_reachable', 'refused_address', 'reference_level', 'agent_mail_disabled',
    'agent_mail_approval_required', 'agent_mail_signature_required', 'agent_mail_draft_unusable', 'agent_mail_changed'];
  assert.deepEqual(
    operationList.filter((operation) => operation.not_kept !== undefined).map((operation) => [operation.name, operation.not_kept]),
    [
      ['contact_suggestion_accept', ['number_taken']],
      ['call_add', ['unknown_line', 'dated_ahead']], ['call_words_add', ['unknown_call', 'out_of_order', 'too_long']],
      ['attachment_allow', ['needs_sign_in', 'not_reachable', 'rate_limited']],
    ['text_add', ['unknown_line', 'dated_ahead', 'limit_reached']], ['draft_save', saveUnkept], ['draft_discard', draftUnkept], ['mail_send', sendUnkept],
      ['text_send', ['unavailable']],
      ['text_send_cancel', ['unavailable']],
      ['text_send_reserve', ['unavailable', 'changed_since']],
      ['text_send_ack', ['unavailable', 'changed_since']],
      ['text_send_claim', ['unavailable', 'changed_since']],
      ['text_send_handoff', ['unavailable', 'changed_since']],
      ['text_send_settle', ['unavailable', 'changed_since']],
      ['text_action_decide', ['unavailable', 'changed_since']],
      ['agent_mail_set', ['mail_policy_changed', 'mail_account_unavailable']],
      ['agent_mail_approval', ['mail_policy_changed', 'mail_account_unavailable', 'mail_approval_unavailable', 'mail_draft_changed']],
      ['event_add', ['add_unknown', 'calendar_unavailable']],
      ['github_issue_create', ['issue_unknown', 'issue_unconfigured', 'issue_destination_changed', 'issue_destination_unverified', 'issue_refused', 'issue_creation_held', 'request_id_reused']],
      ['github_issue_attach', ['issue_unverified', 'issue_in_progress', 'issue_destination_changed']],
      ['github_issue_update', ['issue_conflict', 'issue_refused', 'issue_unknown', 'issue_sync_held', 'issue_stale', 'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured', 'request_id_reused']],
      ['github_issue_edit_details', ['issue_details_unknown', 'issue_conflict', 'issue_refused', 'issue_stale', 'issue_sync_held', 'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured']],
      ['github_issue_change_member', ['issue_member_unknown', 'issue_member_unavailable', 'issue_refused', 'issue_sync_held', 'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured']],
      ['github_issue_comment', ['comment_refused', 'comment_unknown', 'comment_ambiguous', 'issue_sync_held', 'issue_stale', 'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured', 'request_id_reused']],
      ['github_issue_propose', ['issue_unconfigured', 'issue_in_progress']],
      ['github_issue_proposal_approve', ['issue_unknown', 'issue_unconfigured', 'issue_destination_changed', 'issue_destination_unverified', 'issue_refused', 'issue_creation_held', 'request_id_reused']],
    ],
  );
  const store = standIn();
  const at = new Date('2026-01-02T03:04:05.006Z');
  let runs = 0;
  const door = openDoor({
    store,
    now: () => at,
    work: workFor({
      mail_send: async () => {
        runs += 1;
        return { answer: runs === 1 ? { result: 'draft_busy', description: 'A stand-in answer.' } : { result: 'sent', description: 'A stand-in answer.' }, on: 'account:0123456789abcdef' };
      },
    }),
  });
  const input = { request_id: 'request-0001', account: '0123456789abcdef', draft: 'r-1', version: 'v-1' };
  assert.equal((await door.run(you, 'mail_send', input)).answer.result, 'draft_busy');
  // One landing: the line, and no kept answer.
  assert.equal(store.landed.length, 1);
  assert.deepEqual(store.landed[0]!.map((write) => write.sql.startsWith('INSERT INTO activity ')), [true]);
  assert.deepEqual(store.landed[0]![0]!.values, [at.toISOString(), 'you', 'mail_send', 'account:0123456789abcdef', 'draft_busy']);
  // The same request ID again is not answered from memory: the work runs, and this answer is kept.
  assert.equal((await door.run(you, 'mail_send', input)).answer.result, 'sent');
  assert.equal(runs, 2);
  assert.equal(store.landed[1]!.filter((write) => write.sql.startsWith('INSERT INTO operations_requests')).length, 1);
});

test('the door names each run: its own second pass after a clash carries the same name, and every other call has another', async () => {
  const names: (string | undefined)[] = [];
  const plain = standIn();
  let clashes = 1;
  const once: Store & { landed: Write[][] } = { ...plain, land: async (writes) => (clashes-- > 0 && writes.some((write) => write.sql === 'UPDATE things') ? 'clash' : plain.land(writes)) };
  const door = openDoor({
    store: once,
    work: workFor({
      agent_set: async ({ run }) => {
        names.push(run);
        return { answer: { result: 'changed', description: 'A stand-in answer.' }, writes: [{ sql: 'UPDATE things', values: [] }] };
      },
    }),
  });
  const input = { request_id: 'request-0001', agent: 'abc', on: true };
  assert.equal((await door.run(you, 'agent_set', input)).answer.result, 'changed');
  // The clash made the door run the work twice, as one run.
  assert.equal(names.length, 2);
  assert.match(names[0]!, /^[0-9a-f-]{36}$/);
  assert.equal(names[1], names[0]);
  // Another call, and a batch's calls, are each a run of their own, the same request ID or not.
  await door.run(you, 'agent_set', { ...input, request_id: 'request-0002' });
  const call = door.calls(you);
  await Promise.all([call('agent_set', { ...input, request_id: 'request-0003' }), call('agent_set', { ...input, request_id: 'request-0003' })]);
  assert.equal(new Set(names).size, names.length - 1, 'every run has a name of its own');
});

test('the door writes the record in the same landing as the change, and none for a read', async () => {
  const store = standIn();
  const at = new Date('2026-01-02T03:04:05.006Z');
  const door = openDoor({
    store,
    now: () => at,
    work: workFor({
      agent_set: async () => ({
        answer: { result: 'changed', description: 'A stand-in answer.' },
        on: 'agent:abc',
        writes: [{ sql: 'UPDATE things', values: [1] }],
      }),
    }),
  });
  await door.run(you, 'agent_set', { request_id: 'request-0001', agent: 'abc', on: true });
  assert.equal(store.landed.length, 1);
  const [change, record, kept] = store.landed[0]!;
  assert.equal(change?.sql, 'UPDATE things');
  assert.deepEqual(record?.values, [at.toISOString(), 'you', 'agent_set', 'agent:abc', 'changed']);
  assert.ok(kept?.sql.startsWith('INSERT INTO operations_requests'));

  await door.run(you, 'whoami', {});
  assert.equal(store.landed.length, 1);
});

test('a switched-off agent is refused several calls in one landing: one line for each that would change something', async () => {
  const store = standIn();
  const at = new Date('2026-01-02T03:04:05.006Z');
  const door = openDoor({ store, now: () => at, work: workFor() });
  const off: Caller = { kind: 'agent', id: '4f2a', name: 'sleeper', level: 'prepare', on: false };
  const seen = [{ sql: 'UPDATE seen', values: [] }];

  const answer = await door.refuseSwitchedOff(off, ['agent_set', 'whoami', 'no_such_operation', 'sign_out', 'agent_set'], seen);
  assert.deepEqual(answer, { result: 'switched_off', description: 'The caller\'s sign-in is switched off. The agent "sleeper" is switched off.' });
  // One landing, holding the bounded refusal batch and the note that the agent was seen.
  assert.equal(store.landed.length, 1);
  const writes = store.landed[0]!;
  const lines = writes.find((write) => write.sql.includes('INSERT INTO activity'));
  const noted = writes.at(-1);
  assert.ok(lines !== undefined);
  const line = (operation: string): unknown[] => [at.toISOString(), 'agent:4f2a', operation, null, 'switched_off'];
  assert.deepEqual(lines.values.slice(0, 18), [0, ...line('agent_set'), 1, ...line('sign_out'), 2, ...line('agent_set')]);
  assert.ok(writes.some((write) => write.sql.startsWith('INSERT INTO operations_refusal_day ')));
  assert.equal(noted?.sql, 'UPDATE seen');

  // The same answer and the same line as the door gives for one such call.
  const single = standIn();
  const ran = await openDoor({ store: single, now: () => at, work: workFor() }).run(off, 'agent_set', {});
  assert.deepEqual(ran.answer, answer);
  assert.deepEqual(single.landed[0]!.find((write) => write.sql.startsWith('INSERT INTO activity '))?.values.slice(0, 5), line('agent_set'));

  // Nothing that would change something leaves no line.
  const quiet = standIn();
  await openDoor({ store: quiet, work: workFor() }).refuseSwitchedOff(off, ['whoami', 'agent_list']);
  assert.deepEqual(quiet.landed, []);

  // It is only for an agent that is switched off.
  await assert.rejects(door.refuseSwitchedOff({ ...off, on: true }, ['agent_set']));
  await assert.rejects(door.refuseSwitchedOff(you, ['agent_set']));
  await assert.rejects(door.refuseSwitchedOff({ kind: 'nobody' }, ['agent_set']));
});

test('outside the door, a landing is made only at the points listed in the contract', async () => {
  // A part hands its writes to the door, which lands them with the record of
  // the call. What a part lands by itself stands when the call then fails, so
  // each place that does it is named here, and in step 7 of the contract.
  const modules = path.resolve(import.meta.dirname, '../..');
  const found: string[] = [];
  let files = 0;
  for (const part of await readdir(modules)) {
    let names: string[];
    try {
      names = await readdir(path.join(modules, part, 'src'));
    } catch {
      continue;
    }
    for (const name of names.filter((file) => file.endsWith('.ts'))) {
      const file = `${part}/src/${name}`;
      // The door itself, and the store, which is what lands.
      if (file === 'operations/src/door.ts' || file === 'store/src/store.ts') {
        continue;
      }
      files += 1;
      const source = await readFile(path.join(modules, part, 'src', name), 'utf8');
      for (const [, how] of source.matchAll(/\.(land|landOne)\s*[<(]/g)) {
        found.push(`${file}: ${how}`);
      }
    }
  }
  assert.ok(files > 20);
  // In connections, the mark of a rejected sign-in, then a store that counts
  // its queries and hands each landing on, unchanged, and erasing a revoked or
  // narrowed calendar grant. In the mail check, the
  // same counting store first, then its own: the claim, letting a claim go
  // (twice), and the landing of one account's check. In effects, the fence:
  // taking a hold, saying it is still one's own, and letting it go. The
  // draft operation reserves a guarded first Reply and separately checks the
  // mailbox and recovery reservation before creating a replacement. For
  // prepared replies, reserving a create and sweeping expired proposals. For
  // a calendar add or GitHub issue create, its claim, its close as created,
  // and letting a definitively refused claim go. The GitHub issue sync adds
  // one guarded landing for a stale mark or a read with comments, a conflict
  // kept beside the owner's choice, an already-settled state, a reserved edit,
  // its confirmed result and its definite refusal, and for comments: an
  // adopted earlier reply, a reserved attempt, its confirmed result and its
  // refusal, and the mark that its answer was lost.
  // The text-action expiry sweep erases decided or expired proposal payloads.
  // The recovery sweep erases expired copies. Send closes as sent or as not
  // sent or withdrawn, takes the guarded agent claim, then takes the guarded
  // owner claim with a recovery copy, after a failed copy landing, or without
  // a copy. The original owner claim path stays separate. Send also marks the
  // start of a withdrawal and Gmail's confirmation of its delete.
  assert.deepEqual(found, [
    'access/src/access.ts: landOne',
    'connections/src/connections.ts: landOne',
    'connections/src/connections.ts: land',
    'connections/src/connections.ts: landOne',
    'connections/src/connections.ts: landOne',
    'effects/src/calendar.ts: land',
    'effects/src/calendar.ts: land',
    'effects/src/calendar.ts: land',
    'effects/src/drafts.ts: land',
    'effects/src/drafts.ts: land',
    'effects/src/fence.ts: landOne',
    'effects/src/fence.ts: landOne',
    'effects/src/fence.ts: landOne',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: landOne',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/github-issues.ts: land',
    'effects/src/prepared.ts: land',
    'effects/src/prepared.ts: land',
    'effects/src/reply-recovery.ts: land',
    'effects/src/send.ts: landOne',
    'effects/src/send.ts: landOne',
    'effects/src/send.ts: land',
    'effects/src/send.ts: land',
    'effects/src/send.ts: land',
    'effects/src/send.ts: land',
    'effects/src/send.ts: landOne',
    'effects/src/send.ts: landOne',
    'effects/src/send.ts: landOne',
    // The local SMS outbox owns its guarded claim, cutoff and receipt landings.
    ...Array<string>(15).fill('effects/src/sms.ts: land'),
    // The text-action expiry sweep scrubs decided or expired proposal payloads apart from a call's landing.
    'effects/src/text-actions.ts: land',
    'sorting/src/sorting.ts: land',
    'sources/src/call-add.ts: land',
    'sources/src/mail-check.ts: land',
    'sources/src/mail-check.ts: landOne',
    'sources/src/mail-check.ts: landOne',
    'sources/src/mail-check.ts: landOne',
    'sources/src/mail-check.ts: land',
    'sources/src/mail-check.ts: landOne',
  ]);
});

test("one request's calls note that the caller was seen once, with the request's first landing, whatever its first call is", async () => {
  const seen = [{ sql: 'UPDATE seen', values: [] }];
  const reader: Caller = { kind: 'agent', id: 'abc', name: 'reader', level: 'read', on: true };
  const off: Caller = { ...reader, on: false };
  const at = new Date('2026-01-02T03:04:05.006Z');
  const line = (who: string, result: string): Write => activityWrite({ at: at.toISOString(), who: who as never, operation: 'agent_set', on: null, result });
  const failing = workFor({
    whoami: async () => {
      throw new Error('The work failed.');
    },
  });
  const change = (id: string): [string, Record<string, unknown>] => ['agent_set', { request_id: id, agent: 'abc', on: true }];
  const read: [string, Record<string, unknown>] = ['agent_list', {}];
  const batches: { first: string; caller: Caller; work?: Record<string, Work>; calls: [string, Record<string, unknown>][]; landed: Write[][] }[] = [
    { first: 'a read', caller: you, calls: [read, read, read], landed: [seen] },
    { first: 'a name that is no operation', caller: reader, calls: [['no_such_operation', {}], read, read], landed: [seen] },
    { first: 'a refused change', caller: reader, calls: [change('request-0001'), read, read], landed: [[line('agent:abc', 'not_allowed'), ...seen]] },
    // A switched-off agent is refused each call, each change with its line.
    { first: 'a call from a switched-off agent', caller: off, calls: [change('request-0001'), read, change('request-0002')], landed: [[line('agent:abc', 'switched_off'), ...seen], [line('agent:abc', 'switched_off')]] },
    { first: 'a call whose work fails', caller: you, work: failing, calls: [['whoami', {}], read, read], landed: [seen] },
  ];
  // Each batch made one call after another, and all at the same time, as the
  // agent connection may run them.
  for (const batch of batches) {
    for (const together of [false, true]) {
      const store = standIn();
      const call = openDoor({ store, now: () => at, work: batch.work ?? workFor() }).calls(batch.caller, seen);
      const made = (name: string, input: Record<string, unknown>): Promise<unknown> => call(name, input).catch((failure: Error) => assert.equal(failure.message, 'The work failed.', batch.first));
      if (together) {
        await Promise.all(batch.calls.map(([name, input]) => made(name, input)));
      } else {
        for (const [name, input] of batch.calls) {
          await made(name, input);
        }
      }
      // At the same time, which call lands first is not fixed, so only how
      // often the note landed is.
      const noted = store.landed.flat().filter((write) => write.sql === 'UPDATE seen').length;
      assert.equal(noted, 1, `${batch.first}, ${together ? 'at the same time' : 'one after another'}`);
      if (!together) {
        assert.equal(store.landed.length, batch.landed.length, batch.first);
        for (let index = 0; index < batch.landed.length; index += 1) {
          const actual = store.landed[index]!;
          const expected = batch.landed[index]!;
          const actualActivity = actual
            .filter((write) => write.sql.startsWith('INSERT INTO activity ') && write.values[2] !== 'refusal_limit')
            .map((write) => write.values.slice(0, 5));
          const expectedActivity = expected
            .filter((write) => write.sql.startsWith('INSERT INTO activity '))
            .map((write) => write.values);
          assert.deepEqual(actualActivity, expectedActivity, batch.first);
          assert.equal(actual.some((write) => write.sql === 'UPDATE seen'), expected.some((write) => write.sql === 'UPDATE seen'), batch.first);
        }
      }
    }
  }
  // One call on its own, as the operation address makes, notes the caller seen
  // even when its name is no operation.
  const store = standIn();
  assert.equal((await openDoor({ store, work: workFor() }).run(reader, 'no_such_operation', {}, seen)).answer.result, 'invalid_input');
  assert.equal(store.landed.length, 1);
  assert.equal(store.landed[0]!.filter((write) => write.sql === 'UPDATE seen').length, 1);
});

test("past an agent's daily refusal bound, a work's own warning and the door's unavailable still leave their line, while a work's refusal writes nothing", async () => {
  // A day's counts that are past the bound, as the store reads them.
  const store = standIn();
  store.rows = async <Row>(sql: string) => (sql.includes('operations_refusal_day') ? [{ recorded: REFUSAL_ACTIVITY_PER_DAY + 1, seen: REFUSAL_SEEN_PER_DAY }] : []) as Row[];
  const at = new Date('2026-01-02T03:04:05.006Z');
  const answers = ['prepared_create_unknown', 'changed_since', 'unavailable', 'invalid_input'];
  let runs = 0;
  // An agent's operation whose work can warn, as an effect's work does.
  const probeWarn: Operation = {
    name: 'probe_warn', part: 'operations', level: 'prepare', changes: true, request_id: true,
    meaning: 'A stand-in operation whose work can warn.',
    input: {},
    results: { done: 'Done.', prepared_create_unknown: 'Not known whether it was made.' },
    not_kept: ['prepared_create_unknown'],
  };
  const door = openDoor({
    store,
    now: () => at,
    operations: [...operationList, probeWarn],
    work: workFor({
      probe_warn: async () => ({ answer: { result: answers[runs++]!, description: 'A stand-in answer.' }, on: 'account:0123456789abcdef' }),
    }),
  });
  const agent: Caller = { kind: 'agent', id: '4f2a', name: 'drafter', level: 'prepare', on: true };
  const input = () => ({ request_id: `request-000${runs}` });
  for (const result of answers.slice(0, 3)) {
    assert.equal((await door.run(agent, 'probe_warn', input())).answer.result, result);
  }
  // Each warning lands its own line, unbounded, as before.
  assert.deepEqual(
    store.landed.map((writes) => writes.filter((write) => write.sql.startsWith('INSERT INTO activity ')).map((write) => write.values)),
    answers.slice(0, 3).map((result) => [[at.toISOString(), 'agent:4f2a', 'probe_warn', 'account:0123456789abcdef', result]]),
  );
  assert.equal(store.landed.flat().some((write) => write.sql.includes('operations_refusal_day')), false);
  // A work's refusal past the bound answers the same and sends no landing.
  assert.equal((await door.run(agent, 'probe_warn', input())).answer.result, 'invalid_input');
  assert.equal(store.landed.length, 3);

  // The door's own `unavailable`, after a change clashed twice, still leaves its line.
  const clashing = standIn('clash');
  clashing.rows = store.rows;
  const twice = openDoor({
    store: clashing,
    now: () => at,
    operations: [...operationList, probeWarn],
    work: workFor({ probe_warn: async () => ({ answer: { result: 'done', description: 'A stand-in answer.' }, writes: [{ sql: 'INSERT probe', values: [] }] }) }),
  });
  assert.equal((await twice.run(agent, 'probe_warn', { request_id: 'request-0009' })).answer.result, 'unavailable');
  assert.deepEqual(clashing.landed.at(-1), [activityWrite({ at: at.toISOString(), who: 'agent:4f2a', operation: 'probe_warn', on: null, result: 'unavailable' })]);
});

test("a kept refusal whose room is taken while it lands is landed again without its kept answer, and says it was not kept", async () => {
  // The results the operations name as refusals, beside the shared ones.
  assert.deepEqual(
    operationList.filter((operation) => operation.refusals !== undefined).map((operation) => [operation.name, operation.refusals]),
    [
      ['matter_undo_done', ['not_own_done']],
      ['call_add', ['unknown_line', 'too_old', 'dated_ahead', 'id_in_use']], ['call_words_add', ['unknown_call', 'out_of_order', 'too_long']],
      ['capture_report', ['unknown_device']], ['text_add', ['unknown_line', 'too_old', 'dated_ahead', 'id_in_use', 'limit_reached']],
      ['mail_send', ['reference_level', 'agent_mail_disabled', 'agent_mail_approval_required', 'agent_mail_signature_required',
        'agent_mail_draft_unusable', 'agent_mail_changed']],
      ['text_send', ['refused', 'text_too_large', 'attachments_refused']],
      ['text_send_pending', ['refused']],
      ['text_send_reserve', ['refused']],
      ['text_send_ack', ['refused']],
      ['text_send_claim', ['refused']],
      ['text_send_handoff', ['refused']],
      ['text_send_settle', ['refused']],
      ['text_action_decide', ['refused', 'text_too_large', 'attachments_refused']],
    ],
  );
  // The day's count reads one below the bound, and then, after another
  // refusal took the last room, at the bound.
  const reads = [REFUSAL_ACTIVITY_PER_DAY - 1, REFUSAL_ACTIVITY_PER_DAY];
  const landed: Write[][] = [];
  const keeps = (writes: readonly Write[]) => writes.some((write) => write.sql.startsWith('INSERT INTO operations_requests'));
  const store: Store = {
    async rows<Row>(sql: string) {
      return (sql.includes('operations_refusal_day') ? [{ recorded: reads.length > 1 ? reads.shift()! : reads[0]!, seen: 0 }] : []) as Row[];
    },
    async land(writes) {
      landed.push([...writes]);
      // The guard on the kept answer finds no room: the whole landing clashes.
      return keeps(writes) ? 'clash' : 'landed';
    },
    async landOne() {
      return [];
    },
  };
  const at = new Date('2026-01-02T03:04:05.006Z');
  const door = openDoor({
    store,
    now: () => at,
    operations: [...operationList, ...probes],
    work: workFor({ ...probesWork, probe_add: async () => ({ answer: { result: 'invalid_input', description: 'A stand-in refusal.' }, writes: [{ sql: 'CHECK probe', values: [] }] }) }),
  });
  const ran = await door.run(device, 'probe_add', { request_id: 'request-0001' }, [], standingAs());
  assert.deepEqual(ran.answer, notKept({ result: 'invalid_input', description: 'A stand-in refusal.' }));
  assert.equal(ran.answer[ANSWER_KEPT_FIELD], false);
  // Two landings: the first with the kept answer and its guard, which
  // clashed, and the second without them. Both carry the standing check and
  // the check the work handed back.
  assert.equal(landed.length, 2);
  assert.equal(keeps(landed[0]!), true);
  assert.equal(keeps(landed[1]!), false);
  for (const writes of landed) {
    assert.equal(writes[0]!.sql, CHECK);
    assert.ok(writes.some((write) => write.sql === 'CHECK probe'));
  }
});
