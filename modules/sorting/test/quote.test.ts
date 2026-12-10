// How much of a mail a quote may hold: the lesser of 120 characters and half
// the body the run was handed, rounded down. Through a running install, over
// pretend mail whose bodies are of exact lengths.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { SIZED, SIZED_LENGTHS, bodyOf, mailOf } from '../../sources/test/helpers/pretend-mails.ts';
import type { Handed } from './helpers/pretend-agent.ts';
import { assertOutcomesMatchHistory, startSortingInstall } from './helpers/sorting-install.ts';
import type { SortingInstall } from './helpers/sorting-install.ts';

const installs: SortingInstall[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

async function fresh(): Promise<SortingInstall> {
  const install = await startSortingInstall();
  installs.push(install);
  return install;
}

// The limit for each body length, written out and not worked out.
const LIMITS: Record<(typeof SIZED_LENGTHS)[number], number> = { 600: 120, 241: 120, 240: 120, 239: 119, 89: 44, 3: 1, 1: 0, 0: 0 };

const sized = (length: number) => SIZED.find((mail) => mail.label === `sized-${length}`)!;

// This character cannot occur in base64url metadata, and even a one-character
// refused quote must be detectable in the whole database.
const QUOTE_CHARACTER = '§';

// A linked record of `message` whose quote holds `characters` characters.
function linking(message: string, characters: number): Record<string, unknown> {
  return { message, outcome: 'linked', title: 'A sized matter', kind: 'do', lane: 'work', sender: 'A sender', quote: QUOTE_CHARACTER.repeat(characters) };
}

async function rows<Row>(it: SortingInstall, sql: string): Promise<Row[]> {
  return (await it.database.prepare(sql).all<Row>()).results;
}

async function handed(it: SortingInstall): Promise<Handed[]> {
  const next = await it.sorter.call('sort_next');
  assert.equal(next.result, 'messages');
  return next.messages as Handed[];
}

// Nothing of a refused record is anywhere: the message waits, no matter or
// link was made, and no line of history was written for it.
async function assertNothingRecorded(it: SortingInstall): Promise<void> {
  assert.deepEqual(await rows(it, 'SELECT id FROM sources_messages WHERE outcome IS NOT NULL'), []);
  assert.deepEqual(await rows(it, 'SELECT id FROM brief_matters'), []);
  assert.deepEqual(await rows(it, 'SELECT id FROM links'), []);
  assert.deepEqual(await rows(it, 'SELECT id FROM sorting_history'), []);
  assert.deepEqual(await rows(it, 'SELECT message FROM sorting_offers WHERE outcome IS NOT NULL'), []);
}

test('a quote of a mail holds at most half of the body handed over, rounded down, and at most 120 characters; one character more is refused as too_long and nothing is recorded', async () => {
  const it = await fresh();
  const ids = await it.notice(SIZED);
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const batch = await handed(it);
  assert.deepEqual(batch.map((one) => one.words!.body.length), [...SIZED_LENGTHS]);

  for (const length of SIZED_LENGTHS) {
    const message = ids[`sized-${length}`]!;
    // One over, and for a body of no or one character any quote at all.
    for (const characters of [LIMITS[length] + 1, 301]) {
      const refused = await it.sorter.call('sort_record', linking(message, characters));
      assert.deepEqual([refused.result, refused.field, refused.limit], ['too_long', 'quote', LIMITS[length]], `${length}: ${characters}`);
    }
  }
  await assertNothingRecorded(it);
  assert.equal((await wholeDatabase(it.database)).includes(QUOTE_CHARACTER), false);

  // At the limit it is recorded, with a new request ID. Where the limit is
  // nothing, the mail can still be held or recorded as no action.
  for (const length of SIZED_LENGTHS) {
    const message = ids[`sized-${length}`]!;
    const input = LIMITS[length] === 0
      ? { message, outcome: 'held', reason: 'Too short to quote.' }
      : linking(message, LIMITS[length]);
    assert.equal((await it.sorter.call('sort_record', input)).result, 'recorded', String(length));
  }
  const quotes = await rows<{ characters: number }>(it, 'SELECT length(quote) AS characters FROM links ORDER BY characters');
  assert.deepEqual(quotes.map((row) => row.characters), [1, 44, 119, 120, 120, 120]);
  await assertOutcomesMatchHistory(it.database);
});

test('of the body a run was handed, only its length is saved', async () => {
  const it = await fresh();
  await it.notice(SIZED);
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const batch = await handed(it);

  const offers = await rows<Record<string, unknown>>(it, 'SELECT * FROM sorting_offers');
  assert.deepEqual(Object.keys(offers[0]!), ['run', 'message', 'account', 'offered_at', 'outcome', 'unread', 'call_revision', 'body_length']);
  assert.deepEqual(
    Object.fromEntries(offers.map((offer) => [offer.message as string, offer.body_length])),
    Object.fromEntries(batch.map((one) => [one.id, bodyOf(mailOf(one)!).length])),
  );
  assert.equal((await wholeDatabase(it.database)).includes('walnut'), false);
});

test('a refused quote is a kept answer like any too_long: the shorter quote is sent with a new request ID', async () => {
  const it = await fresh();
  const ids = await it.notice([sized(89)]);
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  await handed(it);
  const message = ids['sized-89']!;
  const first = { ...linking(message, 45), request_id: 'quote-try-1' };

  const refused = await it.sorter.call('sort_record', first);
  assert.deepEqual([refused.result, refused.limit], ['too_long', 44]);
  assert.deepEqual(await it.sorter.call('sort_record', first), refused);
  assert.equal((await it.sorter.call('sort_record', { ...linking(message, 44), request_id: 'quote-try-1' })).result, 'request_id_reused');
  await assertNothingRecorded(it);
  assert.equal((await it.sorter.call('sort_record', { ...linking(message, 44), request_id: 'quote-try-2' })).result, 'recorded');
  await assertOutcomesMatchHistory(it.database);
});

test('a mail handed over by reference takes a quote of 120 characters, and once its body is handed over it takes half of it', async () => {
  const it = await fresh();
  const ids = await it.notice([sized(89), sized(3), sized(0)]);
  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'reference' })).result, 'changed');
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const referenced = await handed(it);
  assert.equal(referenced.every((one) => one.words === undefined), true);
  assert.deepEqual(await rows(it, 'SELECT DISTINCT body_length FROM sorting_offers'), [{ body_length: null }]);

  // No body was handed over: 120 characters, whatever the mail holds.
  for (const message of [ids['sized-89']!, ids['sized-3']!]) {
    const over = await it.sorter.call('sort_record', linking(message, 121));
    assert.deepEqual([over.result, over.field, over.limit], ['too_long', 'quote', 120]);
  }
  assert.equal((await it.sorter.call('sort_record', linking(ids['sized-3']!, 120))).result, 'recorded');

  // The same run is handed the mail again with its words: half of them.
  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'full' })).result, 'changed');
  assert.deepEqual((await handed(it)).map((one) => one.words!.body.length), [89, 0]);
  const halved = await it.sorter.call('sort_record', linking(ids['sized-89']!, 45));
  assert.deepEqual([halved.result, halved.limit], ['too_long', 44]);

  // And handed it again by reference, it was still shown the body.
  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'reference' })).result, 'changed');
  await handed(it);
  const still = await it.sorter.call('sort_record', linking(ids['sized-89']!, 45));
  assert.deepEqual([still.result, still.limit], ['too_long', 44]);
  assert.equal((await it.sorter.call('sort_record', linking(ids['sized-89']!, 44))).result, 'recorded');
  await assertOutcomesMatchHistory(it.database);
});

test('an offer with no length saved takes 120 characters until the mail is handed over again, and a held mail released into a new run takes its limit from that run', async () => {
  const it = await fresh();
  const ids = await it.notice([sized(89), sized(3)]);
  const message = ids['sized-89']!;
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  await handed(it);
  // As an offer made before the length was kept.
  await it.database.prepare('UPDATE sorting_offers SET body_length = NULL').run();
  const before = await it.sorter.call('sort_record', linking(message, 121));
  assert.deepEqual([before.result, before.limit], ['too_long', 120]);
  await handed(it);
  const after = await it.sorter.call('sort_record', linking(message, 45));
  assert.deepEqual([after.result, after.limit], ['too_long', 44]);

  // The person releases it, and sorts it at the command line: the same limit.
  assert.equal((await it.sorter.call('sort_record', { message, outcome: 'held', reason: 'For the person.' })).result, 'recorded');
  assert.equal((await it.sorter.call('sort_stop')).result, 'receipt');
  assert.equal((await it.onScreen.call('held_release', { message })).result, 'released');
  assert.equal((await it.atCommandLine.call('sort_start')).result, 'started');
  assert.equal((await it.atCommandLine.call('sort_next')).result, 'messages');
  const owners = await it.atCommandLine.call('sort_record', linking(message, 45));
  assert.deepEqual([owners.result, owners.field, owners.limit], ['too_long', 'quote', 44]);
  assert.equal((await it.atCommandLine.call('sort_record', linking(message, 44))).result, 'recorded');
  await assertOutcomesMatchHistory(it.database);
});

test('a mail whose body leaves no room for a quote is linked without one: the link keeps the message, and its quote is empty', async () => {
  const it = await fresh();
  const ids = await it.notice([sized(89), sized(1), sized(0)]);
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  assert.deepEqual((await handed(it)).map((one) => one.words!.body.length), [89, 1, 0]);
  const unquoted = (message: string) => {
    const { quote, ...rest } = linking(message, 0);
    return rest;
  };

  // Only the quote may be left out, and only where the limit is nothing.
  for (const input of [
    unquoted(ids['sized-89']!),
    linking(ids['sized-89']!, 0),
    linking(ids['sized-0']!, 0),
    { ...unquoted(ids['sized-0']!), sender: undefined },
    { ...unquoted(ids['sized-0']!), title: undefined },
  ]) {
    assert.equal((await it.sorter.call('sort_record', input)).result, 'invalid_input', JSON.stringify(input));
  }
  await assertNothingRecorded(it);

  const links: string[] = [];
  for (const length of [1, 0]) {
    const recorded = await it.sorter.call('sort_record', unquoted(ids[`sized-${length}`]!));
    assert.equal(recorded.result, 'recorded', recorded.description);
    links.push(String(recorded.link));
  }
  assert.deepEqual(
    await rows(it, "SELECT message, quote, sender FROM links WHERE kind = 'message' ORDER BY rowid"),
    [1, 0].map((length) => ({ message: ids[`sized-${length}`], quote: '', sender: 'A sender' })),
  );
  // The link is read and moved like any other.
  const [, second] = await rows<{ id: string }>(it, 'SELECT id FROM brief_matters ORDER BY rowid');
  assert.equal((await it.onScreen.call('link_move_message', { link: links[0], to: second!.id })).result, 'moved');
  const moved = await it.onScreen.call('matter_get', { matter: second!.id });
  assert.deepEqual((moved.messages as { message: string; quote: string }[]).map((one) => one.quote), ['', '']);
  await assertOutcomesMatchHistory(it.database);
});

test('a mail handed over by reference, or offered with no length saved, still needs its quote', async () => {
  const it = await fresh();
  const ids = await it.notice([sized(0)]);
  const message = ids['sized-0']!;
  const { quote, ...unquoted } = linking(message, 0);
  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'reference' })).result, 'changed');
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  await handed(it);
  assert.equal((await it.sorter.call('sort_record', unquoted)).result, 'invalid_input');

  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'full' })).result, 'changed');
  await handed(it);
  await it.database.prepare('UPDATE sorting_offers SET body_length = NULL').run();
  assert.equal((await it.sorter.call('sort_record', unquoted)).result, 'invalid_input');
  await assertNothingRecorded(it);
});
