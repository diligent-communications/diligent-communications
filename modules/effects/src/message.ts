// The only mail written here is a draft. Nothing from the caller becomes an
// HTML tag or a mail header name. Folding is added here, after validation.
import { Buffer } from 'node:buffer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { ACCOUNT_ADDRESS_LIMIT } from '../../../contracts/account.ts';

export const DRAFT_LIMITS = { text: 40_000, recipients: 100, subject: 500 } as const;
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOT_ATOM = `${ATOM}(?:\\.${ATOM})*`;
const DOMAIN_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ADDRESS = new RegExp(`^${DOT_ATOM}@${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})+$`);
const MESSAGE_ID = new RegExp(`^<${DOT_ATOM}@${DOT_ATOM}>$`);
const HEADER_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

export function isHeaderText(value: string): boolean {
  return !HEADER_CONTROL.test(value);
}

export async function replyAttemptDigest(request: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(request)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function draftAddress(value: string): boolean {
  return value.length <= ACCOUNT_ADDRESS_LIMIT && !HEADER_CONTROL.test(value) && ADDRESS.test(value);
}

export function draftAddresses(value: string): string[] | null {
  if (HEADER_CONTROL.test(value)) return null;
  const addresses = value === '' ? [] : value.split(',').map((address) => address.replace(/^ +| +$/g, ''));
  return addresses.every(draftAddress) ? addresses : null;
}

type Parent = { message_id: string; references: string; subject: string };
type Reply = { message?: string; references?: string[] };
const unfold = (value: string) => value.replace(/\r\n[ \t]+/g, ' ').replaceAll('\t', ' ');

// Unfold only RFC folding, then validate the complete parent values. A bare
// line break, a missing Message-ID or a malformed References field cannot be
// used to ask Gmail to join a conversation.
export function replyHeaders(parent: Parent): (Reply & { subject: string }) | null {
  const message = unfold(parent.message_id).trim();
  const prior = unfold(parent.references);
  const subject = unfold(parent.subject);
  const ids = prior.trim() === '' ? [] : prior.trim().split(/ +/);
  if ([unfold(parent.message_id), prior, subject].some((value) => HEADER_CONTROL.test(value)) ||
    !MESSAGE_ID.test(message) || message.length > 980 || prior.length > 8192 ||
    ids.some((id) => id.length > 980 || !MESSAGE_ID.test(id)) || subject.length > DRAFT_LIMITS.subject) return null;
  return { message, references: [...ids, message], subject: /^re:/i.test(subject) ? subject : `Re: ${subject}` };
}

// A replacement already has its parent IDs. Keep each header's own list,
// including an absent header, without appending anything to References.
export function savedReplyHeaders(inReplyTo: string, references: string): Reply | null {
  const parent = unfold(inReplyTo);
  const prior = unfold(references);
  const ids = (value: string) => value.trim() === '' ? [] : value.trim().split(/ +/);
  const parents = ids(parent);
  const earlier = ids(prior);
  if (!isHeaderText(parent) || !isHeaderText(prior) || parent.length > 8192 || prior.length > 9173 ||
    [...parents, ...earlier].some((id) => id.length > 980 || !MESSAGE_ID.test(id))) return null;
  return { message: parents.length === 0 ? undefined : parents.join(' '), references: earlier.length === 0 ? undefined : earlier };
}

const PLAIN = 'text/plain';
const HTML = 'text/html';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function draftHtml(plain: string): string {
  const escaped = plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  return `<div style="white-space: pre-wrap">${escaped}</div>`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unnamed(part: Record<string, unknown>): boolean {
  return part.filename === undefined || part.filename === '';
}

function inlineUtf8(part: unknown, type: string): string | null {
  if (!record(part) || part.mimeType !== type || !unnamed(part) ||
      (part.parts !== undefined && (!Array.isArray(part.parts) || part.parts.length !== 0)) ||
      !Array.isArray(part.headers) || !record(part.body) || part.body.attachmentId !== undefined ||
      typeof part.body.data !== 'string') return null;
  const contentType = new RegExp(`^${type};[ \t]*charset[ \t]*=[ \t]*(?:UTF-8|"UTF-8")$`, 'i');
  let hasType = false;
  let hasEncoding = false;
  for (const header of part.headers) {
    if (!record(header) || typeof header.name !== 'string' || typeof header.value !== 'string') return null;
    const name = header.name.toLowerCase();
    if (name === 'content-type' && !hasType && contentType.test(header.value)) hasType = true;
    else if (name === 'content-transfer-encoding' && !hasEncoding && /^base64$/i.test(header.value)) hasEncoding = true;
    else return null;
  }
  if (!hasType) return null;

  const { data, size } = part.body;
  const bytes = Buffer.from(data, 'base64url');
  const encoding = bytes.toString('base64url');
  const padded = encoding + '='.repeat((4 - encoding.length % 4) % 4);
  if (size !== bytes.length || (data !== encoding && data !== padded)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

// Recognise only the body we can recreate without loss. Work from Gmail's
// parsed MIME parts and compare complete decoded text, never a display excerpt.
export function editableDraftText(payload: Record<string, unknown>): string | null {
  if (payload.mimeType !== 'multipart/alternative' || !unnamed(payload) ||
      !Array.isArray(payload.parts) || payload.parts.length !== 2 ||
      !Array.isArray(payload.headers) || payload.headers.some((header: unknown) =>
        !record(header) || typeof header.name !== 'string' || /^content-(?!type$)/i.test(header.name))) return null;
  const { body } = payload;
  if (body !== undefined && (!record(body) || body.attachmentId !== undefined ||
      (body.size !== undefined && body.size !== 0) || (body.data !== undefined && body.data !== ''))) return null;

  const plain = inlineUtf8(payload.parts[0], PLAIN);
  if (plain === null || /\r(?!\n)/.test(plain) || inlineUtf8(payload.parts[1], HTML) !== draftHtml(plain)) return null;
  const text = plain.replaceAll('\r\n', '\n');
  return Buffer.byteLength(text) <= DRAFT_LIMITS.text ? text : null;
}

export async function draftRaw(mail: { from: string; to: readonly string[]; cc: readonly string[]; subject: string; text: string; reply: Reply | null; replyAttempt?: string }, now: Date): Promise<string | null> {
  const replyValues = [mail.reply?.message ?? '', ...(mail.reply?.references ?? [])];
  if (![mail.from, mail.subject, ...mail.to, ...mail.cc, ...replyValues].every(isHeaderText)) return null;
  const text = mail.text.replaceAll('\n', '\r\n');
  const html = draftHtml(text);
  // Explicit alternatives keep both parts even when the plain text is empty.
  // Only byte buffers are passed in as body parts, and neither files nor URLs
  // can be used as content. Import the composer alone, with no mail transport.
  try {
    const message = new MailComposer({
      from: { address: mail.from, name: '' },
      to: mail.to.map((address) => ({ address, name: '' })),
      cc: mail.cc.map((address) => ({ address, name: '' })),
      subject: mail.subject,
      date: now,
      messageId: `<${crypto.randomUUID()}@diligent.invalid>`,
      ...(mail.replyAttempt === undefined ? {} : { headers: { 'X-Diligent-Reply-Attempt': mail.replyAttempt } }),
      inReplyTo: mail.reply?.message,
      references: mail.reply?.references,
      newline: 'win',
      textEncoding: 'base64',
      disableFileAccess: true,
      disableUrlAccess: true,
      alternatives: [
        { contentType: `${PLAIN}; charset=UTF-8`, contentTransferEncoding: 'base64', content: Buffer.from(text) },
        { contentType: `${HTML}; charset=UTF-8`, contentTransferEncoding: 'base64', content: Buffer.from(html) },
      ],
    });
    return (await message.compile().build()).toString('base64url');
  } catch {
    return null;
  }
}
