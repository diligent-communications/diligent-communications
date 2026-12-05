// Geometry is in viewport CSS pixels. The saved rectangle describes the
// floating panel, even while the editor is full size.
const MIN_WIDTH = 340;
const MIN_HEIGHT = 350;
const clamp = (value, low, high) => Math.max(low, Math.min(value, high));

export function fitPanel(rect, room) {
  const width = clamp(rect.width, Math.min(MIN_WIDTH, room.width), room.width);
  const height = clamp(rect.height, Math.min(MIN_HEIGHT, room.height), room.height);
  return {
    left: clamp(rect.left, room.left, room.left + room.width - width),
    top: clamp(rect.top, room.top, room.top + room.height - height), width, height,
  };
}

export function changePanel(rect, edge, dx, dy, room) {
  const { left, top, width, height } = fitPanel(rect, room);
  if (edge === 'move') return fitPanel({ left: left + dx, top: top + dy, width, height }, room);
  const right = left + width;
  const bottom = top + height;
  const minWidth = Math.min(MIN_WIDTH, room.width);
  const minHeight = Math.min(MIN_HEIGHT, room.height);
  const x = edge.includes('w') ? clamp(left + dx, room.left, right - minWidth) : left;
  const y = edge.includes('n') ? clamp(top + dy, room.top, bottom - minHeight) : top;
  const endX = edge.includes('e') ? clamp(right + dx, left + minWidth, room.left + room.width) : right;
  const endY = edge.includes('s') ? clamp(bottom + dy, top + minHeight, room.top + room.height) : bottom;
  return { left: x, top: y, width: endX - x, height: endY - y };
}

const FIELDS = ['left', 'top', 'width', 'height'];
const isRect = (rect) => rect !== null && typeof rect === 'object' && FIELDS.every((field) => Number.isFinite(rect[field]));

function panelRoom(full) {
  const layout = document.querySelector('[data-mail-layout]').getBoundingClientRect();
  let content = layout;
  if (full) {
    const list = document.querySelector('[data-mail-list]').getBoundingClientRect();
    content = list.width > 0 ? list : document.querySelector('[data-mail-reading]').getBoundingClientRect();
  }
  const status = document.querySelector('[data-status-bar]').getBoundingClientRect();
  const left = Math.max(0, layout.left, content.left);
  const top = Math.max(0, layout.top);
  const right = Math.max(left, Math.min(layout.right, window.innerWidth));
  const bottom = Math.max(top, Math.min(status.top || window.innerHeight, window.innerHeight));
  return { left, top, width: right - left, height: bottom - top };
}

export function bindMailPanel({ editor, bar, expand, handles, docked, area }) {
  const media = window.matchMedia?.('(min-width: 601px)');
  let rect = null;
  let full = false;
  let disposed = false;
  const wide = () => media?.matches ?? false;
  const floating = () => docked && !full && wide();
  const current = () => fitPanel(rect ?? editor.getBoundingClientRect(), panelRoom(false));

  function paint() {
    if (!wide() || !(full || (docked && rect !== null))) {
      editor.removeAttribute('data-mail-write-positioned');
      return;
    }
    const placed = full ? panelRoom(true) : current();
    for (const field of FIELDS) editor.style.setProperty(`--mail-panel-${field}`, `${placed[field]}px`);
    editor.setAttribute('data-mail-write-positioned', '');
  }

  function keep() {
    if (area.valid() && rect !== null) void area.cache.put('compose', '', 'panel', rect);
  }

  function keyboard(event, edge) {
    const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!floating() || arrow === undefined || event.altKey || event.ctrlKey || event.metaKey || event.target !== event.currentTarget) return;
    event.preventDefault();
    const step = event.shiftKey ? 32 : 8;
    rect = changePanel(current(), edge, arrow[0] * step, arrow[1] * step, panelRoom(false));
    paint();
    keep();
  }

  function drag(event, edge) {
    if (!floating() || event.button !== 0 || event.target.closest('button') && edge === 'move') return;
    event.preventDefault();
    const capture = event.currentTarget;
    const origin = current();
    const focus = editor.contains(document.activeElement) ? document.activeElement : null;
    capture.setPointerCapture(event.pointerId);
    const move = (next) => {
      if (next.pointerId !== event.pointerId) return;
      rect = changePanel(origin, edge, next.clientX - event.clientX, next.clientY - event.clientY, panelRoom(false));
      paint();
    };
    const end = () => {
      capture.removeEventListener('pointermove', move);
      capture.removeEventListener('lostpointercapture', end);
      keep();
      focus?.focus({ preventScroll: true });
    };
    capture.addEventListener('pointermove', move);
    capture.addEventListener('lostpointercapture', end);
  }

  expand.addEventListener('click', () => {
    if (!wide()) return;
    if (!full && docked && rect === null) rect = current();
    full = !full;
    editor.classList.toggle('mail-write-full', full);
    editor.classList.remove('mail-write-minimised');
    const minimise = bar.querySelector('.mail-write-minimise');
    minimise?.setAttribute('aria-expanded', 'true');
    minimise?.setAttribute('aria-label', 'Minimise');
    const label = full ? (docked ? 'Restore floating panel' : 'Restore inline editor') : 'Open full size in Mail';
    expand.setAttribute('aria-label', label);
    expand.setAttribute('title', label);
    expand.setAttribute('aria-pressed', String(full));
    paint();
  });
  if (docked) {
    bar.addEventListener('pointerdown', (event) => drag(event, 'move'));
    bar.addEventListener('keydown', (event) => keyboard(event, 'move'));
    for (const [edge, handle] of handles) {
      handle.addEventListener('pointerdown', (event) => drag(event, edge));
      handle.addEventListener('keydown', (event) => keyboard(event, edge));
    }
    void area.cache.get('compose', '', 'panel').then((saved) => {
      if (!disposed && area.valid() && rect === null && isRect(saved?.data)) {
        rect = saved.data;
        paint();
      }
    });
  }
  media?.addEventListener?.('change', paint);
  window.addEventListener('resize', paint);
  return () => {
    disposed = true;
    media?.removeEventListener?.('change', paint);
    window.removeEventListener?.('resize', paint);
  };
}
