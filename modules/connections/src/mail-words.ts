// The words of one message, from Gmail's answer in the `full` format, or in
// the `metadata` format for a message too large to read whole. A fixed rule,
// applied to the parts and the character sets Gmail reports: nothing in a mail
// changes where a request goes or makes the program fetch anything more. The
// rule is the connections contract's, step 10.
import { SOURCE_LIMITS } from '../../../contracts/source-message.ts';
import type { MessageWords } from '../../../contracts/source-message.ts';

// The most of each word that is handed on, counted as the rest of the program
// counts length. The body's limit is the owner's issue; the other two are
// proposals made while building.
export const WORD_LIMITS = { sender: 500, subject: 500, body: 6_000 } as const;

// How far the walk of a message's parts goes: at most this deep, and at most
// this many parts looked at, so a message of open length has a bound.
// Proposals made while building.
export const PART_WALK = { depth: 10, parts: 100 } as const;

// The tags that become a line break when HTML is turned into text, and the
// ones whose contents are dropped with them.
const BREAKS = new Set(['br', 'p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'blockquote']);
const DROPPED = new Set(['script', 'style', 'head']);

const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function isFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A text cut at `limit`, one fewer when the cut would split a surrogate pair.
// Nothing is added.
export function cutText(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

// The five entities of XML, `&nbsp;`, and numeric ones. Any other is left as written.
export function decodeEntities(text: string): string {
  return text.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,4});/g, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name] ?? whole;
  });
}

// The value of the first header of that name, in any case, or empty.
export function headerOf(headers: unknown, name: string): string {
  if (!Array.isArray(headers)) {
    return '';
  }
  for (const header of headers) {
    if (isFields(header) && typeof header.name === 'string' && header.name.toLowerCase() === name && typeof header.value === 'string') {
      return header.value;
    }
  }
  return '';
}

// The character set a part's own Content-Type header names, or null.
function charsetOf(headers: unknown): string | null {
  const type = headerOf(headers, 'content-type');
  const match = /;\s*charset\s*=\s*"?([A-Za-z0-9_.:+-]{1,40})/i.exec(type);
  return match === null ? null : match[1]!;
}

// Base64url: its letters, then either no padding or exactly the padding its
// length calls for. A length no bytes can have, a letter outside the set, or
// padding that is too long, too short or in the middle is not base64url.
const BASE64URL = /^([A-Za-z0-9_-]*)(=*)$/;

// A part's data, base64url, as text in the character set named: UTF-8 when
// none is named or the runtime does not know the name. A byte that does not
// fit becomes the replacement character. Null when the data is not base64url.
function textOf(data: string, charset: string | null): string | null {
  const parts = BASE64URL.exec(data);
  if (parts === null) {
    return null;
  }
  const [, letters, padding] = parts as unknown as [string, string, string];
  const needs = (4 - (letters.length % 4)) % 4;
  if (letters.length % 4 === 1 || (padding !== '' && padding.length !== needs)) {
    return null;
  }
  let binary: string;
  try {
    binary = atob(letters.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat(needs));
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset ?? 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  return decoder.decode(bytes).replaceAll('\r\n', '\n');
}

// Gmail can hand back a Subject that is already text or still contains RFC
// 2047 words. Decode the words we understand and leave an unknown one intact.
export function subjectText(value: string): string {
  return value.replace(/(\?=)[ \t]*(?:\r\n[ \t]+)?[ \t]*(?==\?)/g, '$1')
    .replace(/=\?([A-Za-z0-9_.:+-]{1,40})\?([bq])\?([!-~]+?)\?=/gi, (word, charset: string, encoding: string, data: string) => {
      try {
        const binary = encoding.toLowerCase() === 'b'
          ? atob(data)
          : data.replaceAll('_', ' ').replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
        return new TextDecoder(charset, { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(binary, (byte) => byte.charCodeAt(0)));
      } catch {
        return word;
      }
    });
}

// The characters the HTML standard counts as space inside a tag. A carriage
// return is among them because the standard turns it into a line feed first.
const TAG_SPACE = new Set(['\t', '\n', '\f', '\r', ' ']);

// Where the tag whose name starts at `from` ends: the position of the first
// `>` outside a quoted attribute value, or -1 when the page ends first. A `"`
// or `'` that is the first character after `=`, spaces aside, opens a value,
// and inside it `>` is an ordinary character until the same quote closes it,
// as the standard's "Attribute value (double-quoted) state" reads. A quote
// that never closes ends the tag at the end of the page. Every search moves
// forward only.
function tagEnd(html: string, from: number): number {
  let at = from;
  while (at < html.length) {
    const character = html[at]!;
    if (character === '>') {
      return at;
    }
    at += 1;
    if (character === '=') {
      while (at < html.length && TAG_SPACE.has(html[at]!)) {
        at += 1;
      }
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const closed = html.indexOf(quote, at + 1);
        if (closed === -1) {
          return -1;
        }
        at = closed + 1;
      }
    }
  }
  return -1;
}

// Where the contents of a dropped tag end, searched from `from` in the page
// lowercased: just after the `>` of the first `</` and the tag's name that is
// followed by a space, `/` or `>`, or by the end of the page, as the
// standard's "appropriate end tag" is; any other match is passed over. The
// end of the page when there is none.
function droppedEnd(html: string, lower: string, from: number, tag: string): number {
  let search = from;
  for (;;) {
    const end = lower.indexOf(`</${tag}`, search);
    if (end === -1) {
      return html.length;
    }
    const after = end + 2 + tag.length;
    const next = html[after];
    if (next === undefined || next === '/' || next === '>' || TAG_SPACE.has(next)) {
      const close = tagEnd(html, after);
      return close === -1 ? html.length : close + 1;
    }
    search = end + 1;
  }
}

// HTML turned into text in one pass over it: comments, and the contents of
// `script`, `style` and `head`, are dropped; the tags in BREAKS become a line
// break; every other tag is removed; entities are decoded; runs of spaces
// become one, each line is trimmed, and there is at most one blank line in a
// row. A tag ends where `tagEnd` says, and a dropped tag's contents where
// `droppedEnd` says. It is not a rendering of the page.
export function htmlToText(html: string): string {
  // Lowercase for A to Z only, so every position is the same in both.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let text = '';
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open === -1) {
      text += html.slice(at);
      break;
    }
    text += html.slice(at, open);
    if (lower.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      at = end === -1 ? html.length : end + 3;
      continue;
    }
    const close = tagEnd(html, open + 1);
    if (close === -1) {
      break;
    }
    const name = /^\/?([a-z][a-z0-9]{0,9})/.exec(lower.slice(open + 1, Math.min(close, open + 12)));
    at = close + 1;
    if (name === null) {
      continue;
    }
    const tag = name[1]!;
    const closing = name[0].startsWith('/');
    if (!closing && DROPPED.has(tag)) {
      at = droppedEnd(html, lower, at, tag);
      continue;
    }
    if (BREAKS.has(tag)) {
      text += '\n';
    }
  }
  return decodeEntities(text.replaceAll('\r\n', '\n'))
    .replace(/[ \t\f\v ]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// The body of a message: the first part, in order, that is plain text and
// has data that decodes, else the first such part that is HTML, turned into
// text, else nothing. A part whose data does not decode is passed over, so a
// later part of its type can be the body. A part with a file name or an
// attachment ID is an attachment and is passed over, its own parts included.
// The walk stops at the bounds in PART_WALK.
function bodyOf(payload: unknown): string {
  let html: string | null = null;
  const stack: { part: unknown; depth: number }[] = [{ part: payload, depth: 1 }];
  let looked = 0;
  while (stack.length > 0 && looked < PART_WALK.parts) {
    const { part, depth } = stack.pop()!;
    looked += 1;
    if (!isFields(part) || (typeof part.filename === 'string' && part.filename !== '')) {
      continue;
    }
    const body = isFields(part.body) ? part.body : {};
    if (body.attachmentId !== undefined) {
      continue;
    }
    const type = typeof part.mimeType === 'string' ? part.mimeType.toLowerCase() : '';
    const data = typeof body.data === 'string' && body.data !== '' ? body.data : null;
    const plain = data !== null && type === 'text/plain' ? textOf(data, charsetOf(part.headers)) : null;
    if (plain !== null) {
      return cutText(plain, WORD_LIMITS.body);
    }
    if (data !== null && type === 'text/html' && html === null) {
      html = textOf(data, charsetOf(part.headers));
    }
    if (Array.isArray(part.parts) && depth < PART_WALK.depth) {
      // Only as many children as the walk still has room to look at: they
      // are looked at before anything already waiting, so no more could be.
      const room = Math.min(part.parts.length, PART_WALK.parts - looked);
      for (let index = room - 1; index >= 0; index -= 1) {
        stack.push({ part: part.parts[index], depth: depth + 1 });
      }
    }
  }
  return html === null ? '' : cutText(htmlToText(html), WORD_LIMITS.body);
}

// The words of a message in the `full` format.
export function wordsOfFull(payload: unknown): MessageWords {
  const headers = isFields(payload) ? payload.headers : undefined;
  return {
    sender: cutText(headerOf(headers, 'from'), WORD_LIMITS.sender),
    subject: cutText(headerOf(headers, 'subject'), WORD_LIMITS.subject),
    body: bodyOf(payload),
  };
}

// The words of a message too large to read whole: its two headers, from the
// `metadata` format, and Gmail's own snippet as the body when it gave one.
export function wordsOfHeaders(payload: unknown, snippet: unknown): MessageWords {
  const headers = isFields(payload) ? payload.headers : undefined;
  return {
    sender: cutText(headerOf(headers, 'from'), WORD_LIMITS.sender),
    subject: cutText(headerOf(headers, 'subject'), WORD_LIMITS.subject),
    body: typeof snippet === 'string' ? cutText(decodeEntities(snippet), WORD_LIMITS.body) : '',
  };
}

// The most of each part of a message read for the Mail tab that is handed on
// (proposals made while building). The text is far longer than sorting's
// body: the person reads the whole mail. The HTML is never cut, because a cut
// page is not a page; it is bounded by the size of Gmail's answer instead.
// `from_html` is how much of an HTML part's data, as base64url, is turned
// into text when a message has no plain part: enough for any ordinary mail,
// and a bound on the work for one that is not.
export const READING_LIMITS = { header: 1_000, text: 200_000, attachments: 50, name: 200, type: 100, from_html: 262_144, charset: 40 } as const;

// One attachment of a message, by its name, type and size only. Reading a
// message never asks for its data; only readAttachment, in attachments.ts, does.
export type AttachmentSeen = { name: string; type: string; size: number | null };

// One attachment of a message as the walk finds it again, to read its data:
// the same name, type and size as AttachmentSeen, in the same order, with
// Gmail's part ID for it, the attachment ID Gmail gave it in this answer, and
// its data when Gmail put the data in the part itself. The part ID is the
// lasting reference: Gmail's message page gives it as "The immutable ID of
// the message part", and the attachment ID is only ever taken from an answer
// for the same message in the same mailbox, never from a caller.
export type AttachmentPart = AttachmentSeen & { part: string | null; attachment: string | null; data: string | null };

// Gmail's reference gives a part's ID and an attachment's ID as strings, and
// no form for either: MessagePart's `partId` is "The immutable ID of the
// message part.", and MessagePartBody's `attachmentId` "the ID of an external
// attachment that can be retrieved in a separate messages.attachments.get
// request". So neither is held to an alphabet. A part ID is only ever
// compared, whole, with the one a caller names, and an attachment ID is only
// ever sent back to Gmail as one escaped part of an address (google.ts). Each
// has a length bound of Diligent's own, so no answer makes a reference or an
// address of open length: a part ID has the bound every provider ID a caller
// gives has, and an attachment ID a bound on the address. One over its bound
// is treated as not there.
export const PART_ID_LIMIT = SOURCE_LIMITS.provider_id;
export const ATTACHMENT_ID_LIMIT = 4_096;

// A part ID as a caller may name one: text no longer than the bound. The
// empty text is the message itself, as Gmail's own answers write it.
export function isPartId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= PART_ID_LIMIT;
}

function isAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= ATTACHMENT_ID_LIMIT;
}
// How many bytes base64url data stands for, by the rule textOf reads it with,
// or null when it is not base64url. Nothing is decoded to count them.
export function decodedLength(data: string): number | null {
  const parts = BASE64URL.exec(data);
  if (parts === null) return null;
  const [, letters, padding] = parts as unknown as [string, string, string];
  const needs = (4 - (letters.length % 4)) % 4;
  if (letters.length % 4 === 1 || (padding !== '' && padding.length !== needs)) return null;
  return Math.floor((letters.length * 3) / 4);
}

// The attachments of a message in the `full` format, by the walk readingOf
// uses for them: the same parts in the same order, so the n-th here is the
// n-th AttachmentSeen. An ID or data not of its form is null.
export function attachmentPartsOf(payload: unknown): AttachmentPart[] {
  const found: AttachmentPart[] = [];
  const stack: { part: unknown; depth: number }[] = [{ part: payload, depth: 1 }];
  let looked = 0;
  while (stack.length > 0 && looked < PART_WALK.parts) {
    const { part, depth } = stack.pop()!;
    looked += 1;
    if (!isFields(part)) {
      continue;
    }
    const body = isFields(part.body) ? part.body : {};
    if (typeof part.filename === 'string' && part.filename !== '') {
      if (found.length < READING_LIMITS.attachments) {
        const type = typeof part.mimeType === 'string' ? part.mimeType.toLowerCase() : '';
        const size = typeof body.size === 'number' && Number.isSafeInteger(body.size) && body.size >= 0 ? body.size : null;
        found.push({
          name: cutText(part.filename, READING_LIMITS.name),
          type: cutText(type, READING_LIMITS.type),
          size,
          part: isPartId(part.partId) ? part.partId : null,
          attachment: isAttachmentId(body.attachmentId) ? body.attachmentId : null,
          data: typeof body.data === 'string' && decodedLength(body.data) !== null ? body.data : null,
        });
      }
      continue;
    }
    if (body.attachmentId !== undefined) {
      continue;
    }
    if (Array.isArray(part.parts) && depth < PART_WALK.depth) {
      const room = Math.min(part.parts.length, PART_WALK.parts - looked);
      for (let index = room - 1; index >= 0; index -= 1) {
        stack.push({ part: part.parts[index], depth: depth + 1 });
      }
    }
  }
  return found;
}

// A message as the Mail tab reads it: its headers, its text, its HTML when it
// has an HTML part, and the names of its attachments. `text` is the first
// plain text part, else the start of the HTML part turned into text, else
// empty, by the same walk as sorting's body; `text_cut` says the HTML was
// longer than READING_LIMITS.from_html, so the text is its start only. `html`
// is the first HTML part as Gmail sent it, base64url, with the character set
// its part names, not decoded here: decoding a large page is most of the work
// of reading it, so the screen that shows it decodes it. Null when there is none.
export type Reading = {
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  text: string;
  text_cut: boolean;
  html: { data: string; charset: string | null } | null;
  attachments: AttachmentSeen[];
};

// The headers the Mail tab shows, from one message's top-level headers.
export function headersSeen(headers: unknown): Pick<Reading, 'from' | 'to' | 'cc' | 'subject' | 'date'> {
  const one = (name: string) => cutText(headerOf(headers, name), READING_LIMITS.header);
  return { from: one('from'), to: one('to'), cc: one('cc'), subject: one('subject'), date: one('date') };
}

// A message in the `full` format, read for the Mail tab. The walk is
// sorting's: depth-first, in order, within PART_WALK. A part with a file name
// is an attachment, named and not read. A part whose body has an attachment
// ID and no file name, such as a picture sent inside the mail, is passed over.
export function readingOf(payload: unknown): Reading {
  const headers = isFields(payload) ? payload.headers : undefined;
  let plain: string | null = null;
  let html: { data: string; charset: string | null } | null = null;
  const attachments: AttachmentSeen[] = [];
  const stack: { part: unknown; depth: number }[] = [{ part: payload, depth: 1 }];
  let looked = 0;
  while (stack.length > 0 && looked < PART_WALK.parts) {
    const { part, depth } = stack.pop()!;
    looked += 1;
    if (!isFields(part)) {
      continue;
    }
    const body = isFields(part.body) ? part.body : {};
    const type = typeof part.mimeType === 'string' ? part.mimeType.toLowerCase() : '';
    if (typeof part.filename === 'string' && part.filename !== '') {
      if (attachments.length < READING_LIMITS.attachments) {
        const size = typeof body.size === 'number' && Number.isSafeInteger(body.size) && body.size >= 0 ? body.size : null;
        attachments.push({ name: cutText(part.filename, READING_LIMITS.name), type: cutText(type, READING_LIMITS.type), size });
      }
      continue;
    }
    if (body.attachmentId !== undefined) {
      continue;
    }
    const data = typeof body.data === 'string' && body.data !== '' ? body.data : null;
    if (data !== null && type === 'text/plain' && plain === null) {
      plain = textOf(data, charsetOf(part.headers));
    } else if (data !== null && type === 'text/html' && html === null && /^[A-Za-z0-9_-]+=*$/.test(data.slice(0, 64))) {
      const charset = charsetOf(part.headers);
      html = { data, charset: charset === null ? null : cutText(charset, READING_LIMITS.charset) };
    }
    if (Array.isArray(part.parts) && depth < PART_WALK.depth) {
      const room = Math.min(part.parts.length, PART_WALK.parts - looked);
      for (let index = room - 1; index >= 0; index -= 1) {
        stack.push({ part: part.parts[index], depth: depth + 1 });
      }
    }
  }
  // With no plain part, the start of the HTML, whole groups of four letters of
  // it, is turned into text.
  const cut = html !== null && plain === null && html.data.length > READING_LIMITS.from_html;
  const start = html === null || plain !== null ? null : textOf(cut ? html.data.slice(0, READING_LIMITS.from_html - (READING_LIMITS.from_html % 4)) : html.data, html.charset);
  const text = plain ?? (start === null ? '' : htmlToText(start));
  return { ...headersSeen(headers), text: cutText(text, READING_LIMITS.text), text_cut: cut, html, attachments };
}
