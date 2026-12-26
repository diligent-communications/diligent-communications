export const SMS_UNKNOWN = 'Send status unknown — check your phone before sending again';

export function replySource(input) {
  const { line, ...source } = input;
  return line === undefined ? source : { ...source, source_line: line };
}

export function draftInput(source, choice, text, saved) {
  const { line, phone, sender_binding, revision, to } = choice;
  return { ...source, line, phone, sender_binding, revision, to, text,
    ...(saved === null ? {} : { id: saved.id, version: saved.version }) };
}

export function smsWordsFit(text) {
  return text.trim() !== '' && new TextEncoder().encode(text).length <= 2048;
}
