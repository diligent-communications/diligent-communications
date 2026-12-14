import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Script } from 'node:vm';
import { northbank } from './fixtures/northbank.ts';

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { write: { type: 'boolean' }, assets: { type: 'string' } } });
const root = values.assets === undefined ? resolve(here, '../../..') : resolve(values.assets);
// This snapshot uses the public app assets from this commit and tree. Read
// their text from the supplied source directory without requiring Git objects.
const commit = '8883fd33a0517b68245e6e51fa46c37b72fd32d9';
// Tree a2440f177977ad80684020c79a24f98fc89b6a88. The digest covers the sorted
// [path, SHA-256] pairs for the 22 inputs after normalizing checkout newlines.
const assetHash = '3c27418cd77c53e6e8b582b8811520cad6ce8b99fdcc6134cc4d36600856813d';
const fixtureHash = 'f77ef5e01884fc3a43edcd33d222a285655ebc71e6c5b30ad5f3093f613fd248';
const outputHash = '87c2999544d91a3a2724020b6623c34fe308c1c2f40f85582f075a9a5047fe6b';
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const readText = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const inputs = new Map();
function input(path) {
  const text = readText(resolve(root, path));
  inputs.set(path, hash(text));
  return text;
}
const file = (name) => input('modules/app/public/' + name);
const escapeHtml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const fixture = JSON.stringify(northbank);

if (hash(fixture) !== fixtureHash) throw new Error('The Northbank snapshot data does not match its pin.');

function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error('Assembly input changed: ' + before.slice(0, 120));
  return source.replace(before, () => after);
}

function adaptApp(source) {
  source = once(source, 'const response = await fetch(path, init);', 'const response = trialResponse(path, init);');
  source = once(source, [
    '  document.querySelector(\'[data-nav-count="brief"]\').textContent = String(answer.counts.brief);',
    '  document.querySelector(\'[data-nav-count="waiting"]\').textContent = String(answer.counts.waiting);',
  ].join('\n'), '  drawTrialCounts();');
  source = once(source, "return { path: path || '/', params: new URLSearchParams(query) };",
    "return trialRoute(location.hash) ? { path: path || '/', params: new URLSearchParams(query) } : { path: '/', params: new URLSearchParams() };");
  source = once(source, '  writer.initDropNotice();', '');
  source = once(source, "if (typeof window.BroadcastChannel === 'function') {", 'if (false) {');
  source = source.replaceAll('void readAhead(drawn.session);', '');
  source = once(source, 'void mailStart(session);', '');
  source = once(source, 'void projectOnMatter.draw(projectBox, matter.id);', '');
  source = once(source, "const projectBox = el('div', { 'data-matter-project': true });", 'const projectBox = null;');
  source = once(source, 'void calendarOnMatterView.summary(calendarBox, matter.id);', '');
  source = once(source, 'item.append(move);', '');
  source = once(source, 'row.append(el(\'span\', { class: \'field-label\', text: label }), value, edit);',
    "row.append(el('span', { class: 'field-label', text: label }), value);\n  if (label === 'Notes') row.append(edit);");
  source = once(source, 'text: message.sender }), el(\'time\', { datetime: message.sent_at, text: whenName(message.sent_at) })',
    "text: message.trial_channel + ' · ' + message.sender }), el('time', { datetime: message.sent_at, text: message.trial_time })");
  source = once(source, 'text: \'Source\' });\n  const line = el(\'p\', { class: \'message-source-line\'',
    "text: 'Read sample' });\n  const line = el('p', { class: 'message-source-line'");
  source = once(source, 'text: whenName(line.at) }), el(\'span\', { class: \'history-who\'',
    "text: '6:50 a.m.' }), el('span', { class: 'history-who'");
  source = once(source, "const SOURCE_CHANNEL = { mail: 'Gmail', text: 'Text', call: 'Call' };",
    "const SOURCE_CHANNEL = { mail: 'Email', text: 'Text', call: 'Voicemail' };");
  source = once(source, "narrow: [wait, withWho, lane, fromWords(origin, seen.labels, lane)]",
    "narrow: [timing, fromWords(origin, seen.labels, lane)]");
  source = once(source, 'return { columns: columns.map((column) => ({ key: column.key, width: column.width,',
    "return { columns: columns.filter((column) => ['matter', 'timing', 'done', 'from'].includes(column.key)).map((column) => ({ key: column.key, width: column.width,");
  source = once(source, 'kind, lane, due, notes, projectBox, ...own),',
    "kind, lane, due, matter.id === 'pour' ? el('p', { class: 'muted', text: 'Try a fictional backup plan in Notes, then choose More → Mark waiting. In Waiting, choose More → Back on the Brief.' }) : null, notes, projectBox, ...own),");
  return source.replaceAll('window.localStorage', 'trialStorage').replaceAll('crypto.randomUUID()', 'trialRequest()');
}

// The pinned browser modules use one-line named imports and named declarations.
// Keep each module's lexical scope separate, in dependency order.
const modules = new Map();
function include(name) {
  if (modules.has(name)) return;
  let source = file(name);
  const exported = [];
  source = source.replace(/^import \{ ([\w, ]+) \} from '\.\/([\w-]+\.js)';$/gm, (_, names, dependency) => {
    include(dependency);
    return 'const { ' + names + ' } = moduleByName[' + JSON.stringify(dependency) + '];';
  });
  source = source.replace(/^export \{ ([\w, ]+) \};$/gm, (_, names) => {
    exported.push(...names.split(', '));
    return '';
  });
  source = source.replace(/^export ((?:async )?(?:function|class|const|let|var) (\w+))/gm, (_, declaration, local) => {
    exported.push(local);
    return declaration;
  });
  if (/^\s*(?:import|export)\s/m.test(source)) throw new Error('Unhandled module syntax in ' + name);
  if (name === 'app.js') source = adaptApp(source);
  if (name === 'mail-write.js') source = source.replaceAll('window.sessionStorage', 'trialStorage');
  if (name === 'mail.js') source = source.replaceAll('win?.indexedDB', 'undefined');
  modules.set(name, 'moduleByName[' + JSON.stringify(name) + '] = (() => {\n' + source
    + '\nreturn { ' + exported.join(', ') + ' };\n})();');
}

const trialCss = [
    '[data-trial-guide] { margin: 0 0 var(--base-size-12); max-width: 74ch; }',
    'body:has([data-nav="waiting"][aria-current="page"]) [data-trial-guide] { display: none; }',
    '[data-trial-guide] p { margin: 0 0 var(--base-size-8); }',
    '[data-trial-phone-brand] { display: none; }',
    '@media (min-width: 1000px) { [data-trial-guide] { margin-inline-start: var(--base-size-16); } }',
    '@media (max-width: 600px) { [data-trial-phone-brand] { display: inline; } .brief .row-title { white-space: normal; overflow-wrap: anywhere; } }',
    '[data-trial-guide] a { display: inline-flex; min-height: 44px; align-items: center; text-decoration: none; }',
    '[data-trial-status] { display: flex; align-items: center; gap: var(--base-size-12); padding-inline: var(--base-size-8); }',
    '[data-trial-reset] { min-height: 44px; }',
    '.nav-head, [data-freshness], [data-fields-open], [data-more="github"], [data-more="tomorrow"], [data-more="next-week"], #more .sheet-pick { display: none !important; }',
    '.message-source-line { overflow-wrap: anywhere; }',
  ].join('\n');
// Keep the original stylesheet boundaries. The pinned grid CSS has an open
// rule at EOF, which would swallow the app styles if simply concatenated.
const styles = ['grid/tabulator.min.css', 'grid/dilli-grid.css', 'app.css', 'calls.css', 'projects.css', 'calendar.css']
  .map((name) => file(name).replace(/\/\*# sourceMappingURL=[^*]*\*\//g, ''));
styles.push(trialCss);

include('app.js');
const script = ['grid/tabulator.min.js', 'grid/dilli-grid.browser.js'].map(file)
  .map((source) => source.replace(/^\/\/[#@] sourceMappingURL=.*$/gm, ''))
  .join('\n;\n') + '\n;\n(() => {\n"use strict";\nconst northbank = '
  + fixture + ';\n' + readText(resolve(here, 'helpers/trial-transport.js'))
  + '\n\nconst moduleByName = Object.create(null);\n' + [...modules.values()].join('\n') + '\n})();';
const safeScript = script.replace(/<\/script/gi, (end) => '<\\/' + end.slice(2));
if (styles.some((css) => /<\/style/i.test(css))) throw new Error('Unexpected style closing tag.');
new Script(safeScript, { filename: 'Try-Diligent.inline.js' });
const policy = [
  "default-src 'none'", "script-src 'sha256-" + hash(safeScript, 'base64') + "'",
  'style-src ' + styles.map((css) => "'sha256-" + hash(css, 'base64') + "'").join(' '), 'img-src data:', "connect-src 'none'",
  "base-uri 'none'", "form-action 'none'", "frame-src 'none'", "object-src 'none'",
].join('; ');
const icon = 'data:image/svg+xml;base64,' + Buffer.from(file('icon-small.svg')).toString('base64');
let html = file('index.html');
html = once(html, '<title>Diligent</title>', '<meta http-equiv="Content-Security-Policy" content="' + policy + '">\n    <title>Try Diligent</title>');
html = html.replace(/^\s*<link rel="(?:icon|apple-touch-icon|manifest|stylesheet)"[^>]*>$/gm, '');
html = html.replace(/^\s*<script (?:defer|type="module") [^>]*><\/script>$/gm, '');
html = once(html, '  </head>', '    <link rel="icon" href="' + icon + '">\n' + styles.map((css) => '    <style>' + css + '</style>').join('\n') + '\n  </head>');
html = html.replaceAll('src="/icon-small.svg"', 'src="' + icon + '"');
html = html.replace(/ href="https?:\/\/[^"]+"/g, '');
html = html.replace(/(<a class="nav-link[^"]*"[^>]+data-nav=")(?!brief"|waiting")([^"]+")/g, '$1$2 hidden');
html = once(html, '>Diligent</a>', '>Try Diligent</a>');
html = once(html, '          <!-- The saved views,', [
  '          <div data-trial-guide>',
  '            <p><strong><span data-trial-phone-brand>Try Diligent · </span>Northbank Workshop</strong> · Thursday, 6:50 a.m.</p>',
  '            <p>Truck at <strong>8:00</strong>. Inspection at <strong>9:00</strong>, clearance pending. Decide by <strong>7:15</strong> to avoid a possible <strong>$1,800</strong> standby charge.</p>',
  '            <a class="button button-main" href="#/matter/pour?at=messages">Open the pour decision</a>',
  '          </div>',
  '          <!-- The saved views,',
].join('\n'));
html = once(html, '<footer class="status-bar" data-status-bar>', '<footer class="status-bar" data-status-bar>\n'
  + '      <div data-trial-status><span>Fictional sample · no sending</span> <button type="button" class="button" data-trial-reset>Reset sample</button></div>');
const notices = ['LICENSE', 'modules/app/LICENSE-PRIMER', 'modules/app/public/grid/LICENSE-tabulator']
  .map((name) => name + '\n\n' + input(name)).join('\n\n');
html = once(html, '    </footer>', '    </footer>\n    <template id="asset-notices">\n'
  + escapeHtml('Diligent Communications and Dilli Grid. Offline trial assembly adapted from ' + commit + '.\n\n' + notices)
  + '\n    </template>');
html = once(html, '  </body>', '    <script>' + safeScript + '</script>\n  </body>');
html = html.replaceAll('\r\n', '\n');
// Browsers normalise newlines in inline styles and scripts before CSP checks.
if (styles.some((css) => css.includes('\r')) || safeScript.includes('\r')) throw new Error('Unexpected CR in hashed assets.');
const actualAssetHash = hash(JSON.stringify([...inputs].sort()));
if (actualAssetHash !== assetHash) throw new Error(`App assets do not match the snapshot from ${commit}.`);
const actualOutputHash = hash(html);
if (actualOutputHash !== outputHash) throw new Error(`Generated HTML does not match the pinned snapshot (${actualOutputHash}).`);

const output = resolve(here, 'fixtures/Try-Diligent.html');
const bytes = Buffer.from(html);
if (values.write) {
  writeFileSync(output, bytes);
} else if (!readFileSync(output).equals(bytes)) {
  throw new Error('The checked-in HTML does not match the reproducible snapshot.');
}
console.log(`Try-Diligent.html\nSHA-256 ${actualOutputHash}\n${bytes.length} bytes`);
