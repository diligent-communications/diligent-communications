const CALL_ID = /^[a-z0-9]{1,64}$/;
const WORD_LIMIT = 20_000;
const DESKTOP = '(min-width: 1024px)';
const callsHome = '#/calls';
const isCallId = (value) => typeof value === 'string' && CALL_ID.test(value);

const isRevision = (value) => /^(0|[1-9][0-9]{0,9})$/.test(value) && Number(value) <= 2_147_483_647;

function checkedCallRevision(address, expected) {
  const match = typeof address === 'string' ? /^\/#\/calls\/([a-z0-9]{1,64})\?revision=([0-9]+)$/.exec(address) : null;
  return match !== null && match[1] === expected && isRevision(match[2]) ? Number(match[2]) : null;
}

export function callOriginal(address, expected) {
  return checkedCallRevision(address, expected) === null ? null : address.slice(1);
}

export function callDirection(direction) {
  return direction === 'in' ? 'In' : direction === 'out' ? 'Out' : 'Unknown';
}

function directionResult(row) {
  const direction = callDirection(row.direction);
  if (row.via === 'voicemail') return `${direction} · Voicemail`;
  if (row.via === 'missed') return `${direction} · Missed`;
  return direction;
}

function lengthOf(seconds) {
  if (seconds === null) return '—';
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

const columns = [
  ['when', 'When', 116], ['who', 'Who', 145], ['direction', 'Direction', 118], ['length', 'Length', 72],
  ['words', 'Words', 168], ['matter', 'On the Brief', 170],
].map(([key, title, width]) => ({ key, title, width, type: 'text', binding: { mode: 'source', summary: title } }));

export function makeCallsView({ root, el, call, whenName, rerender, sourceGlyph, personNames = async () => new Map(), smsReply = () => null }) {
  const find = (name) => root.querySelector(`[data-calls-${name}]`);
  const list = find('list');
  const gridPlace = find('grid');
  const rowsPlace = find('rows');
  const detail = find('detail');
  const form = find('form');
  const fields = form.querySelector('fieldset');
  const status = find('state');
  const saveStatus = find('save-state');
  const retry = find('retry');
  const more = find('more');
  const importButton = find('import');
  const freshness = find('freshness');
  const file = find('file');
  const words = form.elements.namedItem('words');
  const when = form.elements.namedItem('happened_at');
  const wide = window.matchMedia(DESKTOP);
  let grid = null;
  let queued = Promise.resolve();
  let revision = 0;
  let cursor = null;
  let rows = [];
  let current = '';
  let importEpoch = 0;
  let request = null;
  let busy = false;
  // The names `person_find` gave the numbers shown, read again each time the
  // list or a call is opened from the start.
  let names = new Map();

  function setState(text, again = false) {
    status.textContent = text;
    status.hidden = text === '';
    retry.hidden = !again;
  }

  function closeImport() {
    form.reset();
    form.hidden = true;
    saveStatus.textContent = '';
    importEpoch += 1;
    request = null;
    busy = false;
    fields.disabled = false;
    importButton.disabled = false;
  }

  function clear() {
    if (current === '') return;
    current = '';
    revision += 1;
    queued = Promise.resolve();
    grid?.destroy();
    grid = null;
    cursor = null;
    rows = [];
    names = new Map();
    rowsPlace.replaceChildren();
    detail.replaceChildren();
    closeImport();
  }

  // A call whose number one person alone holds shows that name. The label
  // the feeder sent and the number stay on the call.
  const nameOfCall = (row) => {
    const name = names.get(row.number);
    return typeof name === 'string' && name !== '' ? name : null;
  };
  const titleOf = (row) => nameOfCall(row) ?? (row.with || row.number || 'Unknown caller');
  const numberShown = (row) => row.number !== '' && (row.with !== '' || nameOfCall(row) !== null);
  const sentAs = (row) => {
    const name = nameOfCall(row);
    return name !== null && row.with !== '' && row.with !== name ? row.with : '';
  };
  async function learnNames(turn, shown, fresh) {
    const learned = await personNames(shown.map((row) => row.number), fresh ? new Map() : names);
    if (turn !== revision) return false;
    names = learned;
    return true;
  }
  const previewOf = (row) => row.preview.split(/\r?\n/).find((line) => line.trim() !== '') || 'No transcript';
  const callLink = (row, title, className = 'row-title') => el('a', { class: className, href: `${callsHome}/${row.message}`, text: title });
  const matterLink = (matter) => matter === null || !isCallId(matter.id) ? null
    : el('a', { class: 'row-title', href: `#/matter/${matter.id}`, text: matter.title });
  const time = (row) => el('time', { datetime: row.happened_at, text: whenName(row.happened_at) });

  function directionNode(row, suffix = '') {
    const text = `${directionResult(row)}${suffix}`;
    return row.via === 'voicemail'
      ? el('span', { class: 'calls-voicemail' }, sourceGlyph('voicemail'), text)
      : el('span', { text });
  }

  function compact(row) {
    return el('li', { class: 'calls-row' },
      el('a', { class: 'calls-row-link', href: `${callsHome}/${row.message}` },
        el('span', { class: 'calls-row-top' }, el('strong', { text: titleOf(row) }), time(row)),
        el('span', { class: 'calls-row-bottom' }, directionNode(row, nameOfCall(row) !== null && row.number !== '' ? ` · ${row.number}` : ''),
          el('span', { class: 'calls-row-text', text: previewOf(row) }),
          row.matter === null ? null : el('span', { class: 'calls-row-matter', text: row.matter.title }))));
  }

  function gridRow(row) {
    const party = titleOf(row);
    const length = lengthOf(row.duration_seconds);
    const direction = directionResult(row);
    const preview = previewOf(row);
    const cell = (...nodes) => [el('div', { class: 'calls-cell' }, ...nodes)];
    return {
      key: row.message, id: row.message, kind: 'call',
      values: { when: row.happened_at, who: party, direction, length, words: preview, matter: row.matter?.title ?? '' },
      nodes: {
        when: cell(time(row)),
        who: cell(callLink(row, party), numberShown(row) ? el('span', { class: 'muted calls-number', text: row.number }) : null),
        direction: cell(directionNode(row)), length: cell(length), words: cell(preview), matter: cell(matterLink(row.matter)),
      },
    };
  }

  async function drawRows(turn) {
    rowsPlace.replaceChildren(...rows.map(compact));
    more.hidden = cursor === null;
    rowsPlace.hidden = rows.length === 0;
    gridPlace.hidden = true;
    if (!wide.matches || rows.length === 0 || typeof window.DilliGrid?.create !== 'function') return;
    gridPlace.hidden = false;
    const next = queued.then(async () => {
      if (turn !== revision) return;
      if (grid === null) {
        grid = window.DilliGrid.create(document, {
          table: 'calls', presentation: true, root,
          sections: [{ name: 'calls', placeholder: '' }], columns, groups: [],
          defaultView: { columns: columns.map(({ key, width }) => ({ key, width })), sort: [], group: '' },
          savedLayout: null, rowNoun: 'calls', maxHeight: 'none',
        });
        if (!(await grid.mount(Promise.resolve())) || turn !== revision) return;
      }
      if (await grid.render({ calls: rows.map(gridRow) }, { kind: 'loaded' }) && turn === revision && wide.matches) rowsPlace.hidden = true;
    }).catch(() => {
      if (turn === revision) gridPlace.hidden = true;
    });
    queued = next;
    await next;
    if (turn === revision && !rowsPlace.hidden) gridPlace.hidden = true;
  }

  async function loadList(turn, before) {
    const answer = await call('call_list', before === null ? {} : { before });
    if (turn !== revision) return;
    more.disabled = false;
    if (answer.result !== 'listed') {
      setState('Calls could not be loaded.', true);
      return;
    }
    if (!(await learnNames(turn, answer.calls, before === null))) return;
    rows = before === null ? answer.calls : [...rows, ...answer.calls];
    cursor = answer.next;
    const withWords = rows.find((row) => row.revision > 0);
    freshness.textContent = rows.length === 0 ? '' : `Latest call ${whenName(rows[0].happened_at)}${withWords === undefined ? '' : ` · Latest call with a transcript ${whenName(withWords.happened_at)}`}`;
    freshness.hidden = rows.length === 0;
    setState(rows.length === 0 ? 'No calls yet.' : '');
    await drawRows(turn);
  }

  async function render(path) {
    const route = location.hash;
    const changed = route !== current;
    if (changed) {
      clear();
      current = route;
    }
    const turn = ++revision;
    const id = path === '/calls' ? null : path.slice('/calls/'.length);
    list.hidden = id !== null;
    detail.hidden = id === null;
    importButton.hidden = id !== null;
    more.hidden = true;
    if (id === null) {
      setState('Loading calls…');
      await loadList(turn, null);
      return;
    }
    detail.replaceChildren(el('a', { class: 'back', href: callsHome, text: 'Back to Calls' }));
    setState('Loading call…');
    const bound = route !== `#${path}`;
    const stillHere = () => turn === revision && location.hash === route;
    const checked = bound ? checkedCallRevision(`/${route}`, id) : undefined;
    if (checked === null) {
      setState('This checked call address is invalid.');
      return;
    }
    const answer = isCallId(id) ? await call('call_get', { message: id, ...(bound ? { revision: checked } : {}) }) : { result: 'unknown_call' };
    if (!stillHere()) return;
    if (answer.result === 'revision_changed' && bound) {
      setState('The checked transcript changed.');
      const checkAgain = el('button', { class: 'button button-quiet', type: 'button', text: 'Check original again' });
      detail.append(checkAgain);
      checkAgain.addEventListener('click', async () => {
        if (!stillHere() || checkAgain.disabled) return;
        checkAgain.disabled = true;
        const found = await call('source_open', { message: id });
        if (!stillHere()) return;
        const fresh = found.result === 'open_this' ? callOriginal(found.address, id) : null;
        if (fresh !== null && fresh !== location.hash) {
          location.replace(fresh);
          return;
        }
        checkAgain.disabled = false;
        setState(found.result === 'gone' ? 'This call is no longer available.' : 'The original could not be checked. Try again.');
      });
      if (changed) checkAgain.focus({ preventScroll: true });
      return;
    }
    if (answer.result === 'gone' || answer.result === 'unknown_call') {
      setState(answer.result === 'gone' ? 'This call is no longer available.' : 'No call has that ID.');
      return;
    }
    if (answer.result !== 'call' || answer.call?.message !== id || (bound && answer.call.revision !== checked)) {
      setState('The call could not be opened.', true);
      return;
    }
    const row = answer.call;
    if (!(await learnNames(turn, [row], true)) || !stillHere()) return;
    setState('');
    const heading = el('h2', { class: 'calls-party', tabindex: '-1', text: titleOf(row) });
    detail.append(heading,
      el('p', { class: 'muted calls-detail-meta' }, time(row), ' · ', directionNode(row),
        numberShown(row) ? ` · ${row.number}` : null,
        sentAs(row) === '' ? null : ` · Sent as ${sentAs(row)}`,
        row.duration_seconds === null ? null : ` · ${lengthOf(row.duration_seconds)}`),
      row.matter === null ? nullNode() : el('p', { class: 'calls-matter' }, matterLink(row.matter)),
      smsReply(row) ?? nullNode(),
      el('h3', { text: 'Transcript' }),
      row.words_by ? el('p', { class: 'muted calls-producer', text: row.words_by }) : nullNode(),
      el('p', { class: 'calls-transcript', text: row.words || 'No transcript yet.' }));
    if (changed) heading.focus({ preventScroll: true });
  }

  const nullNode = () => document.createDocumentFragment();
  retry.addEventListener('click', () => void rerender());
  more.addEventListener('click', () => {
    more.disabled = true;
    void loadList(revision, cursor);
  });
  wide.addEventListener('change', () => {
    if (current === callsHome) void drawRows(revision);
  });
  importButton.addEventListener('click', () => {
    form.hidden = false;
    importButton.disabled = true;
    const now = new Date();
    when.value = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    form.elements.namedItem('with').focus();
  });
  find('cancel').addEventListener('click', () => { closeImport(); importButton.focus(); });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const selected = file.files[0];
    if ((words.value.trim() !== '') === (selected !== undefined)) {
      saveStatus.textContent = 'Paste transcript words or choose one text file.';
      words.focus();
      return;
    }
    const date = new Date(when.value);
    if (!Number.isFinite(date.getTime())) {
      saveStatus.textContent = 'Choose when the call happened.';
      when.focus();
      return;
    }
    const data = new FormData(form);
    const epoch = importEpoch;
    busy = true;
    fields.disabled = true;
    saveStatus.textContent = 'Adding transcript…';
    try {
      let transcript = words.value;
      if (selected !== undefined) {
        if (selected.size > WORD_LIMIT * 3 + 3) throw new Error();
        transcript = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer());
      }
      if (epoch !== importEpoch) return;
      transcript = transcript.replaceAll('\r\n', '\n');
      if (transcript.trim() === '' || transcript.length > WORD_LIMIT) throw new Error();
      const input = { happened_at: date.toISOString(), direction: data.get('direction'), words: transcript };
      const party = String(data.get('with') ?? '').trim();
      if (party !== '') input.with = party;
      const shape = JSON.stringify(input);
      if (request?.shape !== shape) request = { shape, id: crypto.randomUUID() };
      const answer = await call('call_add', { ...input, request_id: request.id });
      if (epoch !== importEpoch) return;
      if ((answer.result === 'added' || answer.result === 'already_have') && isCallId(answer.message)) {
        closeImport();
        location.hash = `${callsHome}/${answer.message}`;
      } else {
        saveStatus.textContent = answer.description || 'The transcript could not be added.';
      }
    } catch {
      if (epoch === importEpoch) saveStatus.textContent = 'Choose a UTF-8 text file or paste up to 20,000 characters.';
    } finally {
      if (epoch === importEpoch) {
        busy = false;
        fields.disabled = false;
      }
    }
  });

  return { clear, render };
}
