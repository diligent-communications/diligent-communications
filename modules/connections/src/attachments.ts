// Reading one attachment of one message, in one open mailbox. The caller
// names the message by Gmail's ID and the attachment by its part ID, the
// lasting reference; the attachment ID Gmail needs is found again, each time,
// in an answer for that message from that mailbox, and never taken from the
// caller. The message ID is held to the form every message request holds it
// to; the part ID is only compared with Gmail's own. A message from another mailbox, or a part that names no file, is
// gone, and nothing is asked for its data. The data is handed to the caller
// as base64url, for this call only: nothing here keeps, logs or counts it.
// Which callers may ask, and how the file reaches the person, is the
// operation's to decide: see the contract, under Attachments.
import { ATTACHMENT_FILE_LIMIT, MESSAGE_ID } from './google.ts';
import type { AttachmentCall, MailAnswer } from './google.ts';
import { decodedLength, isPartId } from './mail-words.ts';
import type { AttachmentPart } from './mail-words.ts';

// What reading one attachment came to. `attachment` is the file: its name,
// type and size as the message names it, and its data as base64url.
// `invalid` is a message or part ID not of its form: nothing was asked.
// `gone` is a message this mailbox does not hold, or a part of it that is
// not an attachment, or an attachment Gmail no longer has. `too_large` is a
// file over ATTACHMENT_FILE_LIMIT, or an answer over its limit. The rest are
// Gmail's refusals as the client reads them; anything unclear is not reachable.
export type AttachmentRead =
  | { kind: 'attachment'; name: string; type: string; size: number; data: string }
  | { kind: 'invalid' }
  | { kind: 'gone' }
  | { kind: 'too_large' }
  | { kind: 'rate_limited'; wait_seconds: number | null }
  | { kind: 'domain_policy' }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' };

type Asks = { ask(request: AttachmentCall): Promise<MailAnswer> };

// A refusal as it stands, and anything else as not reachable.
function refusal(answer: MailAnswer): AttachmentRead {
  switch (answer.kind) {
    case 'gone':
    case 'too_large':
    case 'domain_policy':
    case 'refused_address':
      return { kind: answer.kind };
    case 'rate_limited':
      return { kind: 'rate_limited', wait_seconds: answer.wait_seconds };
    default:
      return { kind: 'not_reachable' };
  }
}

// The one attachment at `part`, or a reading of why there is none.
function partOf(answer: MailAnswer, part: string): AttachmentPart | AttachmentRead {
  if (answer.kind !== 'parts') return refusal(answer);
  const named = answer.attachments.filter((one) => one.part === part);
  // Two parts with one ID is not a message as Gmail describes one.
  if (named.length > 1) return { kind: 'not_reachable' };
  return named[0] ?? { kind: 'gone' };
}

function isRead(value: AttachmentPart | AttachmentRead): value is AttachmentRead {
  return 'kind' in value;
}

export async function readAttachment(mailbox: Asks, message: string, part: string): Promise<AttachmentRead> {
  if (!MESSAGE_ID.test(message) || !isPartId(part)) return { kind: 'invalid' };
  const found = partOf(await mailbox.ask({ call: 'parts', id: message, data: false }), part);
  if (isRead(found)) return found;
  if (found.size !== null && found.size > ATTACHMENT_FILE_LIMIT) return { kind: 'too_large' };
  const { name, type } = found;
  if (found.attachment !== null) {
    const answer = await mailbox.ask({ call: 'attachment', message, id: found.attachment });
    if (answer.kind !== 'attachment_data') return refusal(answer);
    // The data must be the size the message gives its part, when it gives one.
    if (found.size !== null && found.size !== answer.size) return { kind: 'not_reachable' };
    return { kind: 'attachment', name, type, size: answer.size, data: answer.data };
  }
  // A file Gmail put inside its part: the parts again, with their data. It
  // must still be the same file at the same part.
  const again = partOf(await mailbox.ask({ call: 'parts', id: message, data: true }), part);
  if (isRead(again)) return again;
  if (again.name !== name || again.type !== type || again.attachment !== null || again.data === null) return { kind: 'not_reachable' };
  const size = decodedLength(again.data);
  if (size === null || (found.size !== null && found.size !== size)) return { kind: 'not_reachable' };
  if (size > ATTACHMENT_FILE_LIMIT) return { kind: 'too_large' };
  return { kind: 'attachment', name, type, size, data: again.data };
}
