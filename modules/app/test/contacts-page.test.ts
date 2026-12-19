import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import {
  contactsInstall, expired, first, firstNumber, otherSubject, second, secondNumber, sharedEmail, subject, workshop,
} from './helpers/contacts-install.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { StandInPage } from './helpers/stand-in-page.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
let fixture: Awaited<ReturnType<typeof contactsInstall>>;
let html: string;

before(async () => {
  fixture = await contactsInstall();
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
});
after(async () => { await fixture?.install.close(); });

function q(page: StandInPage, selector: string) {
  const node = page.document.querySelector(selector);
  assert.ok(node, selector);
  return node;
}

async function withPage(
  body: (page: StandInPage) => Promise<void>,
  { hash = '#/contacts', wide = false } = {},
) {
  const { install, owner } = fixture;
  const page = await openPage({
    html, script, hash, origin: install.origin,
    headers: () => ({
      origin: install.origin, 'sec-fetch-site': 'same-origin',
      cookie: Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
    media: (query) => wide ? query.startsWith('(min-width:') : query.startsWith('(max-width:'),
  });
  try {
    await body(page);
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await page.close();
  }
}

const people = (page: StandInPage) => page.document.querySelectorAll('[data-contact-row]');
const history = (page: StandInPage) => page.document.querySelectorAll('[data-history-row]');
const findRow = (page: StandInPage, words: string) => history(page).find((row) => row.textContent.includes(words));

async function search(page: StandInPage, words: string) {
  const input = q(page, '[data-contacts-query]');
  input.value = words;
  input.focus();
  await q(page, '[data-contacts-search]').fire('submit');
}

test('Contacts lists the two saved records, reads exact history and returns through the real shell', async () => {
  await withPage(async (page) => {
    assert.equal(q(page, '[data-nav="contacts"]').getAttribute('aria-current'), 'page');
    await page.until(() => people(page).length === 20, 'first directory page');
    await q(page, '[data-contacts-more]').fire('click');
    await page.until(() => people(page).length === 23, 'second directory page');
    assert.ok((page.requests.findLast(({ operation }) => operation === 'person_list')?.input as { page?: string }).page);

    await search(page, 'mOrGaN');
    await page.until(() => people(page).length === 2, 'same-name search');
    const [a, b] = people(page);
    assert.match(a!.textContent, /Morgan Reed.*0137/);
    assert.match(b!.textContent, /Morgan Reed.*0186.*Unconfirmed/);
    assert.equal(page.document.activeElement, a);
    page.go(a!.getAttribute('href')!);
    await page.until(() => history(page).length === 20, 'first linked history page');
    assert.equal(q(page, '[data-contacts-list]').hidden, true);
    assert.match(q(page, '[data-contact-facts]').textContent, /Confirmed name/);
    assert.match(q(page, '[data-contact-facts]').textContent, /shared@example.invalid/);
    assert.ok(page.requests.some(({ operation, input }) => operation === 'person_history' && (input as { person: string }).person === first));
    assert.equal(findRow(page, 'Resolved collection')?.querySelector('a')?.getAttribute('href'), `#/matter/${expired}`);
    assert.match(findRow(page, 'Resolved collection')!.textContent, /Resolved.*Shared matter.*Original no longer available/);
    assert.equal(findRow(page, 'Resolved collection')?.querySelector('button'), null);
    assert.match(findRow(page, 'Matter no longer available')!.textContent, /Original record could not be found/);
    const voicemail = findRow(page, 'Voicemail')!;
    const text = history(page).find((row) => row.textContent.includes(subject) && row !== voicemail)!;
    assert.equal(text.querySelector('a')?.getAttribute('href'), `#/matter/${workshop}`);
    assert.ok(text.querySelector('time')?.getAttribute('datetime'));
    const button = text.querySelector('button')!;
    button.focus();
    await button.fire('click');
    const textHref = `#/texts/${fixture.line}/${fixture.textId}`;
    await page.until(() => text.querySelector(`a[href="${textHref}"]`) !== null, 'exact linked text');
    assert.equal(page.document.activeElement?.getAttribute('href'), textHref);
    await voicemail.querySelector('button')!.fire('click');
    await page.until(() => voicemail.querySelector(`a[href="#/calls/${fixture.callId}?revision=1"]`) !== null, 'exact linked voicemail');
    assert.deepEqual(page.requests.filter(({ operation }) => operation === 'source_open').map(({ input }) => input),
      [{ message: fixture.textId }, { message: fixture.callId }]);
    await q(page, '[data-contact-more]').fire('click');
    await page.until(() => history(page).length > 20, 'second history page');

    page.go(textHref);
    await page.until(() => !q(page, '[data-view="texts"]').hidden && page.requests.some(({ operation }) => operation === 'text_thread'), 'linked conversation route');
    page.go(`#/contacts/${first}`);
    await page.until(() => history(page).length > 20, 'current history and loaded pages on return from Texts');
    page.go(q(page, '.contacts-detail .back').getAttribute('href')!);
    await page.until(() => page.document.activeElement?.getAttribute('data-contact-row') === first, 'restored list focus');
    assert.equal(q(page, '[data-contacts-query]').value, 'mOrGaN');
    assert.equal(people(page).length, 2);

    page.go(people(page)[1]!.getAttribute('href')!);
    await page.until(() => findRow(page, otherSubject) !== undefined, 'second person history');
    assert.match(q(page, '[data-contact-facts]').textContent, /Unconfirmed name.*0186/);
    assert.equal(findRow(page, subject), undefined);
    assert.equal(q(page, '[data-contact-history]').textContent.includes(firstNumber), false);
    assert.equal(q(page, '[data-contact-detail]').querySelector('[data-mail-write-compose]'), null);
  });
});

test('Contacts searches exact saved methods, rejects suffix matches and discards superseded directory and person reads', async () => {
  await withPage(async (page) => {
    await page.until(() => people(page).length === 20, 'initial directory');
    await search(page, '0137');
    await page.until(() => q(page, '[data-contacts-state]').textContent === 'No contacts found.', 'no suffix match');
    await search(page, '(360) 555-0137');
    await page.until(() => people(page).length === 1, 'exact phone search');
    assert.equal(people(page)[0]?.getAttribute('data-contact-row'), first);
    const slowSearch = page.hold('person_list', 5000, ({ search: words }) => words === 'Test contact');
    try {
      await search(page, 'Test contact');
      await slowSearch.reached;
      assert.match(q(page, '[data-contacts-state]').textContent, /Loading contacts/);
      await search(page, sharedEmail.toUpperCase());
      await page.until(() => people(page).length === 2, 'both owners of the shared address');
    } finally {
      slowSearch.release();
    }
    await page.idle();
    assert.deepEqual(people(page).map((link) => link.getAttribute('data-contact-row')), [first, second]);

    const slowHistory = page.hold('person_history', 5000, ({ person }) => person === first);
    try {
      page.go(`#/contacts/${first}`);
      await slowHistory.reached;
      assert.equal(q(page, '[data-contacts-list]').hidden, false, 'directory remains alongside details');
      page.go(`#/contacts/${second}`);
      await page.until(() => findRow(page, otherSubject) !== undefined, 'other person resolves first');
    } finally {
      slowHistory.release();
    }
    await page.idle();
    assert.equal(findRow(page, subject), undefined);
    assert.match(q(page, '[data-contact-facts]').textContent, /0186/);
    assert.doesNotMatch(q(page, '[data-contact-facts]').textContent, /0137/);
  }, { wide: true });
});

test('Contacts handles retry, permission denial, bounded preparation and missing people', async () => {
  await withPage(async (page) => {
    await page.until(() => people(page).length === 20, 'initial directory');
    page.rewrite('person_list', () => ({ result: 'not_allowed' }), { unsent: true });
    await search(page, sharedEmail);
    await page.until(() => /Only the signed-in owner/.test(q(page, '[data-contacts-state]').textContent), 'owner-only directory');
    assert.equal(page.requests.some(({ operation }) => operation === 'person_find'), false);
    assert.equal(people(page).length, 0);
    const db = await fixture.install.database();
    await db.prepare('UPDATE people_directory SET name_key = NULL WHERE id = ?').bind(first).run();
    await search(page, 'Morgan');
    await page.until(() => /need preparation/.test(q(page, '[data-contacts-state]').textContent), 'preparation status');
    assert.equal(people(page).length, 0);
    assert.equal(page.requests.some(({ operation }) => operation === 'person_directory_prepare'), false);
    const prepare = q(page, '[data-contacts-retry]');
    assert.equal(prepare.textContent, 'Prepare saved names');
    await prepare.fire('click');
    await page.until(() => people(page).length === 2, 'prepared directory');
    assert.equal(page.requests.filter(({ operation }) => operation === 'person_directory_prepare').length, 1);

    page.rewrite('person_list', () => ({ result: 'unavailable' }), { unsent: true });
    await search(page, 'Morgan');
    await page.until(() => /could not be loaded/.test(q(page, '[data-contacts-state]').textContent), 'directory read failure');
    await q(page, '[data-contacts-retry]').fire('click');
    await page.until(() => people(page).length === 2, 'directory retry');
    page.rewrite('person_reach_list', () => ({ result: 'not_allowed' }), {
      when: ({ person }) => person === first, unsent: true,
    });
    page.go(`#/contacts/${first}`);
    await page.until(() => /Only the signed-in owner/.test(q(page, '[data-contact-state]').textContent), 'no access to person');
    assert.equal(page.requests.some(({ operation }) => operation === 'person_history' || operation === 'person_get'), false);
    page.go('#/contacts/unknownfixture');
    await page.until(() => /could not be found/.test(q(page, '[data-contact-state]').textContent), 'missing person');
    assert.equal(q(page, '[data-contact-facts]').textContent, '');
    page.go(`#/contacts/${second}`);
    await page.until(() => findRow(page, otherSubject) !== undefined, 'second record found');
    await fixture.owner.call('link_remove_person', { link: 'contacttodelivery' }).then((answer) => assert.equal(answer.result, 'removed'));
    page.go('#/contacts');
    await page.until(() => q(page, '[data-contact-detail]').hidden, 'directory returns');
    page.go(`#/contacts/${second}`);
    await page.until(() => findRow(page, 'Resolved collection') !== undefined, 'current links reloaded');
    assert.equal(findRow(page, otherSubject), undefined);
    page.go('#/contacts/contactfiller0');
    await page.until(() => /No currently linked history/.test(q(page, '[data-contact-state]').textContent), 'empty history');
    assert.match(q(page, '[data-contact-facts]').textContent, /No saved contact methods/);
  });
});

test('Contacts rejects a wrong-line original and holds stale source replies outside the next person', async () => {
  await withPage(async (page) => {
    await page.until(() => findRow(page, subject) !== undefined, 'linked originals');
    const text = history(page).find((row) => row.textContent.includes(subject) && row.textContent.startsWith('Text'))!;
    const button = text.querySelector('button')!;
    page.rewrite('source_open', (answer) => ({ ...answer, address: `/#/texts/falseline/${fixture.textId}` }));
    await button.fire('click');
    await page.until(() => /could not be verified/.test(text.textContent), 'wrong line is refused');
    assert.equal(text.querySelectorAll('a').length, 1, 'only the matter link remains');

    const slow = page.hold('source_open', 5000);
    let check: Promise<void> | undefined;
    try {
      check = button.fire('click');
      await slow.reached;
      page.go(`#/contacts/${second}`);
      await page.until(() => findRow(page, 'Resolved collection') !== undefined, 'a different person');
    } finally {
      slow.release();
      await check;
    }
    await page.idle();
    assert.equal(findRow(page, subject), undefined);
    assert.equal(text.querySelectorAll('a').length, 1, 'the stale original never paints');
  }, { hash: `#/contacts/${first}` });
});


test('returning from a checked Brief voicemail focuses its exact source on both matter routes', async () => {
  for (const at of ['', '?at=messages']) {
    const hash = `#/matter/${workshop}${at}`;
    await withPage(async (page) => {
      const original = '[data-message-source="contactworkshopcall"]';
      await page.until(() => page.document.querySelector(`${original} button`) !== null, 'voicemail source');
      const source = q(page, `${original} button`);
      source.focus();
      await source.fire('click');
      const href = `#/calls/${fixture.callId}?revision=1`;
      await page.until(() => page.document.querySelector(`${original} a[href="${href}"]`) !== null, 'checked voicemail');
      const open = q(page, `${original} a`);
      open.focus();
      await open.fire('click');
      page.go(href);
      await page.until(() => page.document.querySelector('.calls-transcript') !== null, 'exact voicemail transcript');
      const newerNotes = 'Newer fixture notes while the voicemail was open.';
      page.rewrite('matter_get', (answer) => ({
        ...answer, matter: { ...answer.matter, version: answer.matter.version + 1, notes: newerNotes },
      }), { when: ({ matter }) => matter === workshop, times: 1 });
      page.go(hash);
      await page.until(() => page.document.querySelector(`${original} button`) !== null, 'fresh matter and recheck control');
      assert.ok(page.document.activeElement === q(page, `${original} button`), `Back restored the source on ${hash}`);
      assert.ok(q(page, '[data-matter]').textContent.includes(newerNotes), 'Back draws the current matter with the restored focus');
    }, { hash });
  }
});

test('Contacts and Brief open the same checked voicemail and Calls requires a fresh check after replacement', async () => {
  await withPage(async (page) => {
    const href = `#/calls/${fixture.callId}?revision=1`;
    await page.until(() => findRow(page, 'Voicemail') !== undefined, 'contact voicemail');
    const voicemail = findRow(page, 'Voicemail')!;
    await voicemail.querySelector('button')!.fire('click');
    await page.until(() => voicemail.querySelector(`a[href="${href}"]`) !== null, 'checked Contacts original');
    const matterLink = voicemail.querySelector('a')!;
    matterLink.focus();
    await matterLink.fire('click');
    page.go(matterLink.getAttribute('href')!);
    const notes = `[data-matter] [data-draft-key="${workshop}:notes"] textarea`;
    await page.until(() => page.document.querySelector('[data-matter] button[data-edit-key]') !== null, 'linked matter detail');
    assert.equal(q(page, '[data-matter-back]').getAttribute('href'), `#/contacts/${first}`);
    assert.equal(q(page, '[data-matter-back-label]').textContent, 'Back to contact');
    const editNotes = q(page, '[data-matter] button[aria-label="Edit notes"]');
    await editNotes.fire('click');
    const editor = q(page, notes);
    editor.value = 'Unsaved fixture note';
    await editor.fire('input');
    const briefSources = () => q(page, '[data-matter]').querySelectorAll('[data-message-source]');
    const source = briefSources().find((row) => row.getAttribute('data-message-source') === 'contactworkshopcall');
    assert.ok(source, 'the linked voicemail is on the matter');
    await source.querySelector('button')!.fire('click');
    await page.until(() => q(page, '[data-matter]').querySelector(`a[href="${href}"]`) !== null, 'checked Brief original');
    page.go(q(page, '[data-matter-back]').getAttribute('href')!);
    await page.until(() => findRow(page, 'Voicemail') !== undefined, 'return to the same contact');
    page.go(`#/matter/${workshop}`);
    await page.until(() => page.document.querySelector(notes)?.value === 'Unsaved fixture note', 'draft remains on exact matter');
    const newWords = 'Revised workshop voicemail.';
    const changed = await fixture.owner.call('call_words_add', {
      line: fixture.line, provider_id: 'contacts-voicemail', revision: 2, part: 1, last: true,
      words: newWords, words_by: 'Fixture transcript',
    });
    assert.equal(changed.result, 'words_replaced');
    // Opening the saved checked address cannot silently switch to revision 2.
    page.go(href);
    await page.until(() => q(page, '[data-calls-state]').textContent === 'The checked transcript changed.', 'stale revision refused');
    assert.equal(page.document.querySelector('.calls-transcript'), null);
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'call_get')?.input,
      { message: fixture.callId, revision: 1 });
    const again = q(page, '[data-calls-detail] button');
    assert.equal(again.textContent, 'Check original again');
    await again.fire('click');
    await page.until(() => page.document.querySelector('.calls-transcript')?.textContent === newWords, 'fresh checked revision');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'call_get')?.input,
      { message: fixture.callId, revision: 2 });
    page.go(`#/calls/${fixture.callId}`);
    await page.until(() => page.document.querySelector('.calls-transcript')?.textContent === newWords, 'ordinary Calls route');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'call_get')?.input, { message: fixture.callId });
  }, { hash: `#/contacts/${first}` });
});
