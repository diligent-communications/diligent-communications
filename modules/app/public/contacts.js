import { callOriginal } from './calls.js';
import { textOriginal } from './texts.js';

const HOME = '#/contacts';
const ID = /^[a-z0-9]{1,64}$/;
const SIZE = 20;
const NAME_LIMIT = 100;
const METHOD_LIMIT = 254; // The saved spelling of one method, including a full mail address.
const COLUMNS = [
  { key: 'person', title: 'Name', required: true, width: 180 },
  { key: 'methods', title: 'Saved contact methods', width: 190 },
  { key: 'status', title: 'Name status', width: 112 },
];
const CHANNEL = { mail: 'Mail', text: 'Text', call: 'Call' };
const MATTER_STATE = { open: 'Open', waiting: 'Waiting', snoozed: 'Snoozed', done: 'Resolved', dismissed: 'Dismissed' };
const SOURCE_STATE = {
  gone: 'Original no longer available.',
  missing: 'Original record could not be found.',
  partial: 'Original details are unavailable.',
  not_reachable: 'Original could not be reached.',
  reference_level: 'Access to the original is restricted.',
  not_allowed: 'Access to the original is restricted.',
  switched_off: 'Access to the original is restricted.',
  unknown_message: 'Original record could not be found.',
};
const historyDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const nameStatus = (person) => person.confirmed === 'yes' ? 'Confirmed' : 'Unconfirmed';
const oneMethod = (query) => query.length > 0 && query.length <= METHOD_LIMIT && !/[\x00-\x1F\x7F]/.test(query);
const denied = (answer) => answer.result === 'not_allowed' || answer.result === 'switched_off';

export function makeContactsView({ root, el, call, gmailOriginal, sourceIcon, within, gridLimit }) {
  const get = (selector) => root.querySelector(selector);
  const list = get('[data-contacts-list]');
  const rows = get('[data-contacts-rows]');
  const gridPlace = get('[data-contacts-grid]');
  const query = get('[data-contacts-query]');
  const clearQuery = get('[data-contacts-clear]');
  const listState = get('[data-contacts-state]');
  const more = get('[data-contacts-more]');
  const listRetry = get('[data-contacts-retry]');
  const detail = get('[data-contact-detail]');
  const title = get('[data-contact-name]');
  const facts = get('[data-contact-facts]');
  const history = get('[data-contact-history]');
  const historyState = get('[data-contact-state]');
  const older = get('[data-contact-more]');
  const detailRetry = get('[data-contact-retry]');
  const desktop = window.matchMedia('(min-width: 1000px)');
  const split = window.matchMedia('(min-width: 1152px)');
  const emptyList = (search = '') => ({ search, people: [], next: null, ready: false, busy: false });
  let listing = emptyList();
  let opened = null;
  let route = null;
  let listPlace = null;
  let detailPlace = null;
  let matterEntry = null;
  let prepareRequest = null;
  let grid = null;
  let gridLayout = null;
  let paint = Promise.resolve();
  let drawing = 0;
  let interaction = 0;
  for (const event of ['focusin', 'pointerdown', 'keydown', 'input', 'wheel', 'touchstart']) {
    root.addEventListener(event, () => { interaction += 1; }, true);
  }

  const stateLine = (node, words) => {
    node.textContent = words;
    node.hidden = words === '';
  };
  const hashPath = () => location.hash.split('?')[0];
  const onDirectory = () => route === '/contacts' && hashPath() === HOME;
  const current = (entry) => opened === entry && hashPath() === `${HOME}/${entry.id}`;
  const scrollOf = (node) => desktop.matches ? node.scrollTop : document.body.scrollTop || window.scrollY || 0;
  function focusStillWanted(allowBlur = false) {
    const started = interaction;
    const focus = document.activeElement;
    return () => started === interaction &&
      (document.activeElement === focus || (allowBlur && (document.activeElement === document.body || document.activeElement === null)));
  }

  function restoreScroll(node, top) {
    if (desktop.matches) {
      node.scrollTop = top;
    } else {
      document.body.scrollTop = top;
      window.scrollTo(0, top);
    }
  }

  function remember(next) {
    if (matterEntry !== null && location.hash !== matterEntry.href) matterEntry = null;
    if (route === null || route === next) return;
    const directory = route === '/contacts';
    const nextContact = next === '/contacts' || next.startsWith('/contacts/');
    if (!list.hidden) {
      const active = document.activeElement;
      const selected = next.startsWith('/contacts/') ? next : directory ? null : route;
      // A second navigation can arrive before the grid restores the saved position.
      listPlace = {
        top: listPlace?.top ?? scrollOf(list),
        id: selected?.slice('/contacts/'.length) ?? active?.getAttribute('data-contact-row') ?? listPlace?.id ?? null,
      };
    }
    if (opened !== null && !nextContact) {
      const active = document.activeElement;
      detailPlace = {
        id: opened.id, top: scrollOf(detail), pages: opened.pages,
        row: active?.closest('[data-history-row]')?.getAttribute('data-history-row') ?? null,
        focus: active?.getAttribute('data-contact-focus') ?? 'matter',
      };
    }
  }

  function personLink(person, children, label) {
    return el('a', {
      class: 'contacts-person', href: `${HOME}/${person.id}`, 'data-contact-row': person.id,
      'aria-current': opened?.id === person.id ? 'page' : null, 'aria-label': label,
    }, ...children);
  }

  function methodWords(person, methods) {
    if (person.reach === null) return 'Saved methods unavailable';
    return methods.map(({ shown }) => shown).join(' · ') || 'No saved methods';
  }

  // A single unique method can identify a row. When the methods overlap,
  // show the whole set in a stable order so identical data reads identically.
  function directoryMethods(people) {
    const groups = new Map();
    const group = (person) => JSON.stringify([person.name, person.confirmed]);
    for (const person of people) {
      const name = group(person);
      if (!groups.has(name)) groups.set(name, { size: 0, methods: new Map() });
      const counted = groups.get(name);
      counted.size += 1;
      for (const { key } of person.reach ?? []) counted.methods.set(key, (counted.methods.get(key) ?? 0) + 1);
    }
    return people.map((person) => {
      const methods = person.reach ?? [];
      const { size, methods: used } = groups.get(group(person));
      const distinct = size > 1;
      const usual = methods.find(({ kind }) => kind === 'phone') ?? methods[0];
      const all = distinct ? [...methods].sort((a, b) => a.key === b.key ? 0 : a.key < b.key ? -1 : 1) : methods;
      const unique = used.get(usual?.key) > 1 ? methods.find(({ key }) => used.get(key) === 1) : usual;
      return { all, displayed: unique === undefined ? all : [unique], distinct };
    });
  }

  function compact(person, { displayed, distinct }) {
    return el('li', {}, personLink(person, [
      el('strong', { text: person.name }),
      el('span', { class: 'contacts-person-meta' },
        el('span', { class: distinct ? 'contacts-methods-distinct' : null, text: methodWords(person, displayed) }),
        person.confirmed === 'no' ? el('span', { text: 'Unconfirmed' }) : null),
    ]));
  }

  function gridRow(person, { all, displayed, distinct }) {
    const methods = methodWords(person, all);
    const email = displayed.length === 1 && displayed[0].kind === 'phone' ? all.find(({ kind }) => kind === 'mail') : null;
    const visible = email ? [...displayed, email] : displayed;
    const words = visible.length === 0 ? [methods] : visible.map(({ shown }) => shown);
    return {
      id: person.id, key: person.id, kind: 'contacts',
      values: { person: person.name, methods, status: nameStatus(person) },
      nodes: {
        person: [personLink(person, [person.name], `${person.name}, ${methods}, ${nameStatus(person)}`)],
        methods: [el('div', { class: distinct ? 'contacts-grid-methods contacts-methods-distinct' : 'contacts-grid-methods', title: methods },
          ...words.map((text) => el('span', { text })))],
        status: [el('span', { text: nameStatus(person) })],
      },
    };
  }

  function drawList() {
    const turn = ++drawing;
    const people = listing.people;
    const methods = directoryMethods(people);
    rows.replaceChildren(...people.map((person, i) => compact(person, methods[i])));
    if (!desktop.matches || people.length === 0 || typeof window.DilliGrid?.create !== 'function') {
      gridPlace.hidden = true;
      rows.hidden = people.length === 0;
      return Promise.resolve();
    }
    // Keep a mounted grid in the scroll area while its rows are replaced.
    // Hiding it would momentarily remove the height of the list.
    rows.hidden = !gridPlace.hidden;
    paint = paint.then(async () => {
      if (turn !== drawing || list.hidden) return;
      gridPlace.hidden = false;
      if (grid === null) {
        const made = window.DilliGrid.create(document, {
          table: 'contacts', presentation: true, root: gridPlace,
          sections: [{ name: 'contacts', placeholder: '' }], columns: COLUMNS, groups: [],
          defaultView: { columns: COLUMNS.map(({ key, width }) => ({ key, width })), sort: [], group: '' },
          savedLayout: { load: () => gridLayout }, rowNoun: 'contacts', maxHeight: 'none',
        });
        grid = made;
        if (!(await within(made.mount(Promise.resolve()), gridLimit))) {
          if (turn === drawing) rows.hidden = false;
          if (grid === made) discardGrid();
          return;
        }
      }
      if (turn !== drawing || grid === null) return;
      const shown = await within(grid.render({ contacts: people.map((person, i) => gridRow(person, methods[i])) }, { kind: 'loaded' }), gridLimit);
      if (turn !== drawing) return;
      rows.hidden = shown === true;
      if (shown !== true) discardGrid();
    }).catch(() => {
      if (turn === drawing) {
        rows.hidden = false;
        discardGrid();
      }
    });
    return paint;
  }

  function showSelection() {
    for (const link of list.querySelectorAll('[data-contact-row]')) {
      link.setAttribute('aria-current', link.getAttribute('data-contact-row') === opened?.id ? 'page' : 'false');
    }
  }

  function discardGrid() {
    gridLayout = grid?.getLayout?.() ?? gridLayout;
    grid?.destroy();
    grid = null;
    gridPlace.hidden = true;
  }

  function focusRow(id) {
    const shown = gridPlace.hidden ? rows : gridPlace;
    return id === null ? shown.querySelector('[data-contact-row]') : ID.test(id) ? shown.querySelector(`[data-contact-row="${id}"]`) : null;
  }

  function directoryRecovery() {
    return listRetry.hidden || listRetry.disabled ? query : listRetry;
  }

  async function prepareDirectory(entry) {
    if (route === null || listing !== entry || entry.busy) return;
    entry.busy = true;
    listRetry.disabled = true;
    prepareRequest ??= crypto.randomUUID();
    const request = prepareRequest;
    const path = route;
    const valid = () => listing === entry && route === path && hashPath() === `#${path}`;
    const answer = await call('person_directory_prepare', { request_id: request }, valid);
    if (prepareRequest === request && (answer.result === 'more' || answer.result === 'ready')) prepareRequest = null;
    entry.busy = false;
    if (!valid()) return;
    listRetry.disabled = false;
    if (answer.result === 'ready') {
      await loadList(entry, false, true);
    } else if (answer.result === 'more') {
      stateLine(listState, 'More saved names need preparation.');
      listRetry.textContent = 'Prepare next batch';
    } else {
      listFailure(answer, false);
      if (!denied(answer)) {
        listRetry.textContent = 'Retry preparation';
        listRetry.onclick = () => void prepareDirectory(entry);
      }
    }
  }

  function listFailure(answer, page) {
    listRetry.disabled = false;
    listRetry.textContent = 'Try again';
    listRetry.hidden = denied(answer);
    listRetry.onclick = () => void loadList(listing, page, true);
    if (denied(answer) || answer.result === 'preparation_needed') {
      listing = emptyList(listing.search);
      more.hidden = true;
      listRetry.onclick = () => void loadList(listing, false, true);
      void drawList();
    }
    if (answer.result === 'preparation_needed') {
      const entry = listing;
      listRetry.textContent = 'Prepare saved names';
      listRetry.onclick = () => void prepareDirectory(entry);
    }
    const words = denied(answer) ? 'Only the signed-in owner can open Contacts.'
      : answer.result === 'preparation_needed' ? 'Saved names need preparation before the directory can be opened.'
        : page ? 'More contacts could not be loaded.' : 'Contacts could not be loaded.';
    stateLine(listState, words);
  }

  async function listMatches(entry, page, valid) {
    const search = entry.search;
    const literal = search.length <= NAME_LIMIT;
    const methods = oneMethod(search);
    const nameInput = literal && search ? { search } : {};
    const pending = [];
    const seen = new Set(entry.people.map(({ id }) => id));
    const add = (people) => {
      for (const person of people) {
        if (seen.has(person.id)) continue;
        seen.add(person.id);
        pending.push(person);
      }
    };
    let namePage;
    if (page) {
      namePage = entry.next.namePage;
      add(entry.next.pending);
    } else {
      // The owner directory read checks access and preparation before any
      // exact lookup. For a literal query it also supplies the first name page.
      const names = await call('person_list', { ...nameInput, size: literal ? SIZE : 1 }, valid);
      if (!valid()) return null;
      if (names.result !== 'listed' || !Array.isArray(names.people)) return { answer: names };
      if (methods) {
        // People owns the identity rules, including pasted MMS numbers and
        // lettered sender IDs. A failed exact lookup cannot erase saved names.
        const found = await call('person_find', { reach: search }, valid);
        if (!valid()) return null;
        if (found.result === 'found') add(found.matches[0]?.people ?? []);
        else if (found.result !== 'invalid_input' && (!literal || (names.people.length === 0 && names.next === null))) return { answer: found };
      }
      if (literal) add(names.people);
      namePage = literal ? names.next : null;
    }
    // Advance at most one name page per click, alongside any remaining exact
    // matches. A page can be short when several names already matched by method.
    if (page && namePage !== null) {
      const names = await call('person_list', { ...nameInput, size: SIZE, page: namePage }, valid);
      if (!valid()) return null;
      if (names.result !== 'listed' || !Array.isArray(names.people)) return { answer: names };
      add(names.people);
      namePage = names.next;
    }
    const people = pending.splice(0, SIZE);
    return { people, next: pending.length > 0 || namePage !== null ? { pending, namePage } : null };
  }

  async function loadList(entry, page = false, moveFocus = false) {
    if (entry.busy || route === null || (page && entry.next === null)) return;
    // The list is shared by directory and detail. A browser address change
    // between them can come before its hashchange handler runs.
    const valid = () => {
      const path = hashPath();
      return listing === entry && route !== null && (path === HOME || path.startsWith(`${HOME}/`));
    };
    const finish = () => {
      entry.busy = false;
      more.disabled = false;
    };
    const retire = () => {
      if (listing !== entry) return;
      finish();
      more.hidden = entry.next === null;
      stateLine(listState, '');
    };
    const mayFocus = focusStillWanted(true);
    const retryWasFocused = document.activeElement === listRetry;
    const fail = (answer, morePage) => {
      finish();
      listFailure(answer, morePage);
      if (onDirectory() && retryWasFocused && mayFocus()) directoryRecovery().focus();
    };
    const began = drawing;
    const words = query.value;
    entry.busy = true;
    listRetry.hidden = true;
    listRetry.disabled = false;
    more.hidden = true;
    stateLine(listState, page ? 'Loading more contacts…' : 'Loading contacts…');
    const matches = await listMatches(entry, page, valid);
    if (!valid() || matches === null) {
      retire();
      return;
    }
    if (matches.answer !== undefined) {
      fail(matches.answer, page);
      return;
    }
    const { people, next } = matches;
    const added = [];
    // The directory returns names only. Read saved methods only for the page
    // being shown, with a small number of reads in flight at a time.
    for (let start = 0; start < people.length; start += 5) {
      const batch = await Promise.all(people.slice(start, start + 5).map(async (person) => {
        const found = await call('person_reach_list', { person: person.id }, valid);
        return { person, found };
      }));
      if (!valid()) {
        retire();
        return;
      }
      const refusal = batch.find(({ found }) => denied(found));
      if (refusal !== undefined) {
        fail(refusal.found, false);
        return;
      }
      for (const { person, found } of batch) {
        if (found.result === 'unknown_person') continue;
        added.push({ ...person, reach: found.result === 'listed' ? found.reach : null });
      }
    }
    const top = scrollOf(list);
    entry.people.push(...added);
    entry.next = next;
    entry.ready = true;
    finish();
    more.hidden = next === null;
    stateLine(listState, entry.people.length > 0 || next !== null ? ''
      : entry.search ? 'No contacts found.' : 'No saved contacts yet.');
    const advanceFocus = began === drawing && moveFocus && query.value === words && mayFocus();
    const active = document.activeElement;
    const focused = active?.getAttribute('data-contact-row') ?? null;
    // Keep focus on a stable owner while the grid replaces this row. The
    // Contacts link is the keyboard target, even if the grid remembers a cell.
    if (focused !== null && active?.closest('[data-contacts-grid]') === gridPlace) {
      list.focus({ preventScroll: true });
    }
    const mayRestore = focusStillWanted(true);
    await drawList();
    if (!valid() || list.hidden || !mayRestore()) return;
    if (onDirectory() && advanceFocus && query.value === words) {
      const firstAdded = added[0];
      ((firstAdded === undefined ? null : focusRow(firstAdded.id)) ?? (more.hidden ? query : more)).focus();
    } else {
      // Back may already have restored this row while the page was loading.
      if (focused !== null || document.activeElement === query) restoreScroll(list, top);
      if (focused !== null) (focusRow(focused) ?? query).focus({ preventScroll: true });
    }
  }

  function search(words) {
    const trimmed = words.trim();
    if (!oneMethod(trimmed) && trimmed.length > NAME_LIMIT) {
      stateLine(listState, 'Enter a name of up to 100 characters or one saved contact method.');
      return;
    }
    listing = emptyList(trimmed);
    query.value = listing.search;
    clearQuery.hidden = listing.search === '';
    listPlace = null;
    void drawList();
    void loadList(listing, false, true);
  }

  function originalLink(address, row) {
    if (row.source.kind === 'text') {
      const text = textOriginal(address);
      return text?.message === row.message && text.line === row.source.account
        ? { href: text.href, text: 'Open in Texts' } : null;
    }
    if (row.source.kind === 'call') {
      const href = callOriginal(address, row.message);
      return href === null ? null : { href, text: 'Open in Calls' };
    }
    const href = row.source.kind === 'mail' ? gmailOriginal(address) : null;
    return href === null ? null : { href, text: 'Open in Gmail', target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' };
  }

  function sourceControl(row, entry) {
    const source = row.source;
    if (source === null) return null;
    const note = el('span', { class: 'muted', role: 'status', text: SOURCE_STATE[source.status] ?? '' });
    if (source.open !== 'source_open' || row.message === null) return note;
    const channel = source.via === 'voicemail' ? 'voicemail' : CHANNEL[source.kind]?.toLowerCase() ?? 'message';
    const button = el('button', { class: 'button button-quiet', type: 'button', text: 'Open original',
      'data-contact-focus': 'original', 'aria-label': `Check ${channel} original for ${row.matter.title ?? 'this history entry'}` });
    const place = el('div', { class: 'contacts-source' }, button, note);
    button.addEventListener('click', async () => {
      if (button.getAttribute('aria-disabled') === 'true' || !current(entry)) return;
      button.setAttribute('aria-disabled', 'true');
      note.textContent = 'Checking original…';
      const answer = await call('source_open', { message: row.message }, () => current(entry));
      if (!current(entry)) return;
      button.setAttribute('aria-disabled', 'false');
      if (answer.result === 'open_this') {
        const link = originalLink(answer.address, row);
        if (link !== null) {
          const anchor = el('a', { class: 'button button-quiet', 'data-contact-focus': 'original', ...link });
          const focused = document.activeElement === button;
          place.replaceChildren(anchor, el('span', { role: 'status', class: 'visually-hidden', text: 'Original available.' }));
          if (focused) anchor.focus();
          return;
        }
        note.textContent = 'The original address could not be verified.';
        return;
      }
      note.textContent = SOURCE_STATE[answer.result] ?? 'Original could not be checked. Try again.';
      if (['gone', 'unknown_message', 'not_allowed', 'reference_level', 'switched_off'].includes(answer.result)) {
        note.setAttribute('tabindex', '-1');
        if (document.activeElement === button) note.focus();
        button.remove();
      }
    });
    return place;
  }

  function historyRow(row, entry, key) {
    const kind = row.source?.kind;
    const channel = row.source?.via === 'voicemail' ? 'Voicemail' : CHANNEL[kind];
    const at = new Date(row.at);
    const matter = row.matter;
    const status = [MATTER_STATE[matter.state], row.shared ? 'Shared matter' : null].filter(Boolean).join(' · ');
    return el('li', { 'data-history-row': key },
      el('div', { class: 'contacts-history-meta' }, channel ? sourceIcon(row.source.via === 'voicemail' ? 'voicemail' : kind) : null, channel ?? '',
        el('time', { datetime: row.at, text: Number.isNaN(at.getTime()) ? 'Date unavailable' : historyDate.format(at) })),
      matter.title !== null && ID.test(matter.id)
        ? el('a', {
          class: 'row-title contacts-matter-link', href: `#/matter/${matter.id}`, 'data-contact-focus': 'matter', text: matter.title,
          onclick: (event) => {
            if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            matterEntry = { href: `#/matter/${matter.id}`, origin: `${HOME}/${entry.id}` };
          },
        })
        : el('strong', { text: 'Matter no longer available' }),
      status ? el('span', { class: 'muted', text: status }) : null,
      sourceControl(row, entry));
  }

  function detailFailure(answer, loadingHistory, page = false) {
    if (denied(answer) || answer.result === 'unknown_person') {
      facts.replaceChildren();
      history.replaceChildren();
      get('[data-contact-history-title]').hidden = true;
      title.textContent = 'Contact';
    }
    detailRetry.hidden = denied(answer) || answer.result === 'unknown_person';
    detailRetry.onclick = () => loadingHistory ? void loadHistory(opened, page, true) : void loadPerson(opened, true);
    stateLine(historyState, denied(answer) ? 'Only the signed-in owner can open this contact.'
      : answer.result === 'unknown_person' ? 'This contact could not be found.'
        : loadingHistory ? 'Linked history could not be loaded.' : 'This contact could not be loaded.');
  }

  async function loadHistory(entry, page = false, moveFocus = false) {
    if (entry.busy || !current(entry)) return;
    const mayFocus = focusStillWanted(true);
    entry.busy = true;
    detailRetry.hidden = true;
    older.hidden = true;
    stateLine(historyState, page ? 'Loading more history…' : 'Loading linked history…');
    const found = await call('person_history', { person: entry.id, size: SIZE, ...(page ? { page: entry.next } : {}) }, () => current(entry));
    if (!current(entry)) return;
    entry.busy = false;
    if (found.result !== 'listed' || found.person?.id !== entry.id || found.coverage !== 'linked_history') {
      detailFailure(found, true, page);
      return;
    }
    const added = [];
    for (const row of found.history) {
      const key = `${row.matter.id}:${row.message ?? ''}:${row.at}`;
      if (entry.seen.has(key)) continue;
      entry.seen.add(key);
      added.push(historyRow(row, entry, key));
    }
    history.append(...added);
    entry.pages += 1;
    entry.next = found.next;
    older.hidden = found.next === null;
    stateLine(historyState, entry.seen.size > 0 || found.next !== null ? '' : 'No currently linked history.');
    if (detailPlace?.id === entry.id) {
      if (entry.next !== null && entry.pages < detailPlace.pages) {
        await loadHistory(entry, true);
        return;
      }
      if (entry.restore()) {
        const row = [...history.children].find((node) => node.getAttribute('data-history-row') === detailPlace.row);
        (row?.querySelector(`[data-contact-focus="${detailPlace.focus}"]`) ?? title).focus({ preventScroll: true });
        restoreScroll(detail, detailPlace.top);
      }
      detailPlace = null;
    } else if (moveFocus && mayFocus()) {
      (added[0]?.querySelector('a') ?? added[0]?.querySelector('button') ?? title).focus();
    }
  }

  async function loadPerson(entry, moveFocus) {
    if (!current(entry)) return;
    detailRetry.hidden = true;
    stateLine(historyState, 'Loading contact…');
    // The two shared reads also serve agents. Gate the owner page with the
    // existing owner-only saved-method read before asking for either.
    const valid = () => current(entry);
    const methods = await call('person_reach_list', { person: entry.id }, valid);
    if (!current(entry)) return;
    if (methods.result !== 'listed') {
      detailFailure(methods, false);
      return;
    }
    const found = await call('person_get', { person: entry.id }, valid);
    if (!current(entry)) return;
    if (found.result !== 'person' || found.person.id !== entry.id) {
      detailFailure(found, false);
      return;
    }
    title.textContent = found.person.name;
    facts.replaceChildren(el('p', { class: 'muted', text: `${nameStatus(found.person)} name` }),
      methods.reach.length === 0 ? el('p', { text: 'No saved contact methods.' })
        : el('dl', {}, ...methods.reach.flatMap((method) => [
          el('dt', { text: method.kind === 'mail' ? 'Email' : 'Phone' }),
          el('dd', { text: method.shown }),
        ])));
    get('[data-contact-history-title]').hidden = false;
    if (moveFocus && detailPlace?.id !== entry.id && document.activeElement?.closest('[data-contact-detail]') === detail) {
      title.focus({ preventScroll: true });
    }
    await loadHistory(entry);
  }

  function resetDetail() {
    opened = null;
    title.textContent = 'Contact';
    facts.replaceChildren();
    history.replaceChildren();
    stateLine(historyState, '');
    older.hidden = true;
    detailRetry.hidden = true;
    get('[data-contact-history-title]').hidden = true;
  }

  async function render(path, moveFocus = true) {
    const before = route;
    const moved = before !== path;
    if (!moved) return;
    const keepRows = before !== null && split.matches && !list.hidden && listing.ready;
    interaction += 1;
    route = path;
    resetDetail();
    const directory = path === '/contacts';
    list.hidden = !directory && !split.matches;
    detail.hidden = directory;
    const id = directory ? null : path.slice('/contacts/'.length);
    let reading = Promise.resolve();
    if (id !== null) {
      if (detailPlace?.id !== id) detailPlace = null;
      if (moveFocus) title.focus({ preventScroll: true });
      if (ID.test(id)) {
        const mayRestore = focusStillWanted();
        const top = scrollOf(detail);
        opened = { id, busy: false, next: null, pages: 0, seen: new Set(), restore: () => mayRestore() && scrollOf(detail) === top };
        reading = loadPerson(opened, moveFocus);
      } else {
        detailFailure({ result: 'unknown_person' }, false);
      }
    }
    const place = listPlace;
    const directReturn = moved && directory && before !== null && place === null;
    const keepFocus = directory && document.activeElement?.closest('[data-contacts-list]') === list;
    const mayRestoreList = focusStillWanted(!split.matches);
    if (keepRows) showSelection();
    else if (!list.hidden) await (listing.ready || listing.busy ? drawList() : loadList(listing));
    if (route === path && hashPath() === `#${path}` && !list.hidden) {
      if (listPlace === place && (place !== null || directReturn)) {
        if (!keepFocus && mayRestoreList()) {
          if (directory) ((place === null ? null : focusRow(place.id)) ?? query).focus({ preventScroll: true });
          restoreScroll(list, place?.top ?? 0);
        }
        listPlace = null;
      }
    }
    await reading;
  }

  get('[data-contacts-search]').addEventListener('submit', (event) => {
    event.preventDefault();
    search(query.value);
  });
  clearQuery.addEventListener('click', () => search(''));
  more.addEventListener('click', () => void loadList(listing, true, true));
  older.addEventListener('click', () => { if (opened !== null) void loadHistory(opened, true, true); });
  function resize() {
    if (route === null) return;
    list.hidden = route !== '/contacts' && !split.matches;
    if (!list.hidden) void (listing.ready || listing.busy ? drawList() : loadList(listing));
  }
  desktop.addEventListener('change', resize);
  split.addEventListener('change', resize);

  function leave() {
    if (route === null) return;
    route = null;
    drawing += 1;
    if (listing.busy) {
      listing = { ...listing, busy: false };
      more.disabled = false;
      if (listing.ready) {
        more.hidden = listing.next === null;
        stateLine(listState, '');
      }
    }
    resetDetail();
    discardGrid();
  }

  return { render, remember, leave,
    matterOrigin: (href) => matterEntry?.href === href ? matterEntry.origin : null,
    escape() {
      if (route === null || route === '/contacts' || root.hidden) return false;
      location.hash = HOME;
      return true;
    },
    clear() {
      leave();
      gridLayout = null;
      listing = emptyList();
      query.value = '';
      clearQuery.hidden = true;
      more.hidden = true;
      listRetry.hidden = true;
      listPlace = detailPlace = matterEntry = prepareRequest = null;
      stateLine(listState, '');
      rows.replaceChildren();
    },
  };
}
