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

export async function draftRaw(mail: { from: string; to: readonly string[]; cc: readonly string[]; subject: string; text: string; reply: Reply | null }, now: Date): Promise<string | null> {
  const replyValues = [mail.reply?.message ?? '', ...(mail.reply?.references ?? [])];
  if (![mail.from, mail.subject, ...mail.to, ...mail.cc, ...replyValues].every(isHeaderText)) return null;
  const uuid = crypto.randomUUID();
  const text = mail.text.replaceAll('\n', '\r\n');
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  const html = `<div style="white-space: pre-wrap">${escaped}</div>`;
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
      messageId: `<${uuid}@diligent.invalid>`,
      inReplyTo: mail.reply?.message,
      references: mail.reply?.references,
      newline: 'win',
      textEncoding: 'base64',
      disableFileAccess: true,
      disableUrlAccess: true,
      alternatives: [
        { contentType: 'text/plain; charset=UTF-8', contentTransferEncoding: 'base64', content: Buffer.from(text) },
        { contentType: 'text/html; charset=UTF-8', contentTransferEncoding: 'base64', content: Buffer.from(html) },
      ],
    });
    return (await message.compile().build()).toString('base64url');
  } catch {
    return null;
  }
}
