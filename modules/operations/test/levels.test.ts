import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operationList } from '../src/list.ts';

test('the catalog matches the closed lists of operations at You, none and Act', () => {
  const namesAt = (level: 'you' | 'none' | 'act') => operationList.filter((operation) => operation.level === level).map((operation) => operation.name).sort();
  assert.deepEqual({ you: namesAt('you'), none: namesAt('none'), act: namesAt('act') }, {
    you: [
      'account_connect_start',
      'account_disconnect',
      'action_discard',
      'agent_create',
      'agent_set',
      'attachment_get',
      'call_add',
      'call_words_add',
      'capture_list',
      'capture_pair_start',
      'capture_remove',
      'capture_report',
      'capture_set',
      'draft_discard',
      'draft_save',
      'field_add',
      'field_change',
      'held_release',
      'line_set',
      'link_accept_person',
      'link_move_message',
      'link_remove_person',
      'mail_change',
      'mail_check',
      'mail_send',
      'matter_edit',
      'matter_field_set',
      'matter_set_state',
      'person_add',
      'person_reach_add',
      'person_reach_list',
      'person_reach_remove',
      'send_cancel',
      'send_withdraw',
      'settings_set',
      'sign_out',
      'text_add',
      'view_remove',
      'view_save',
    ],
    none: ['account_connect_finish', 'capture_pair_finish', 'password_set', 'sign_in'],
    act: [],
  });
});
