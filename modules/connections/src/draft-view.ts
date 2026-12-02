import { Buffer } from 'node:buffer';

type Tag = 'draft' | 'message' | 'payload' | 'parts' | 'headers' | 'header' | 'other';
type Frame = {
  tag: Tag;
  object: boolean;
  wantsKey: boolean;
  key?: string;
  header?: { name?: string; value?: HeaderValue };
};
type HeaderValue = { text: string | null; bytes: number; populated: boolean };

function tagOf(parent: Frame | undefined, object: boolean): Tag {
  if (object) {
    if (parent === undefined) return 'draft';
    if (parent.tag === 'draft' && parent.key === 'message') return 'message';
    if ((parent.tag === 'message' && parent.key === 'payload') || parent.tag === 'parts') return 'payload';
    if (parent.tag === 'headers') return 'header';
  } else if (parent?.tag === 'payload') {
    if (parent.key === 'parts') return 'parts';
    if (parent.key === 'headers') return 'headers';
  }
  return 'other';
}

// Read the JSON as it arrives so the size limit applies to the draft the
// agent can see. A Bcc value becomes one fixed-size JSON string. Other
// values and the original JSON structure go on to the normal draft reader.
export class DraftAgentView {
  private readonly limit: number;
  private readonly frames: Frame[] = [];
  private readonly pieces: (string | HeaderValue)[] = [];
  private readonly structure = /["{}\[\]:,]|[^"{}\[\]:,]+/y;
  private readonly stringPart = /"|[^"\\\u0000-\u001f]+|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y;
  private text = '';
  private bytes = 0;
  private escape = '';
  private string: { key?: string; name?: string; value?: HeaderValue } | null = null;

  constructor(limit: number) {
    this.limit = limit;
  }

  append(part: string): boolean {
    const chunk = this.escape + part;
    this.escape = '';
    for (let offset = 0; offset < chunk.length;) {
      const pattern = this.string === null ? this.structure : this.stringPart;
      pattern.lastIndex = offset;
      const token = pattern.exec(chunk)?.[0];
      if (token === undefined) {
        // Only a split JSON escape can need another chunk.
        if (chunk[offset] !== '\\' || chunk.length - offset >= 6) throw new SyntaxError('Invalid draft JSON.');
        this.escape = chunk.slice(offset);
        break;
      }
      offset = pattern.lastIndex;
      if (this.string === null) this.addStructure(token);
      else this.addStringPart(token);
      if (this.bytes > this.limit) return false;
    }
    return true;
  }

  finish(): string {
    if (this.string !== null || this.frames.length !== 0) throw new SyntaxError('Incomplete draft JSON.');
    return this.pieces.map((piece) => typeof piece === 'string' ? piece : piece.text).join('') + this.text;
  }

  private keep(token: string): void {
    this.bytes += Buffer.byteLength(token);
    this.text += token;
  }

  private addStructure(token: string): void {
    const frame = this.frames.at(-1);
    if (token === '"') {
      if (frame?.header !== undefined && !frame.wantsKey && frame.key === 'value') {
        // The name can follow the value. Hold at most the output budget
        // while it is unknown, and track only whether the value has text.
        if (frame.header.value !== undefined) throw new SyntaxError('Duplicate draft header value.');
        const value = { text: frame.header.name?.toLowerCase() === 'bcc' ? null : '"', bytes: 1, populated: false };
        frame.header.value = value;
        this.pieces.push(this.text, value);
        this.text = '';
        this.string = { value };
        return;
      }
      this.string = frame?.wantsKey ? { key: '"' } : frame?.header !== undefined && frame.key === 'name' ? { name: '"' } : {};
    } else if (token === '{' || token === '[') {
      const object = token === '{';
      const tag = tagOf(frame, object);
      this.frames.push({ tag, object, wantsKey: object, ...(tag === 'header' ? { header: {} } : {}) });
    } else if (token === '}' || token === ']') {
      if (frame?.object !== (token === '}')) throw new SyntaxError('Invalid draft JSON.');
      const header = this.frames.pop()!.header;
      if (header?.value !== undefined) {
        if (header.name?.toLowerCase() === 'bcc') {
          header.value.text = header.value.populated ? '"1"' : '" "';
          this.bytes += 3;
        } else {
          this.bytes += header.value.bytes;
        }
      }
    } else if (token === ',' && frame !== undefined) {
      frame.wantsKey = frame.object;
    }
    this.keep(token);
  }

  private addStringPart(token: string): void {
    const current = this.string!;
    if (current.value !== undefined) {
      const value = current.value;
      value.bytes += Buffer.byteLength(token);
      if (value.text !== null) value.text = value.bytes <= this.limit ? value.text + token : null;
      if (token !== '"' && !value.populated) {
        const decoded = token.startsWith('\\') ? JSON.parse(`"${token}"`) as string : token;
        value.populated = decoded.trim() !== '';
      }
    } else {
      this.keep(token);
      if (current.key !== undefined) current.key += token;
      if (current.name !== undefined) current.name += token;
      if (token === '"') {
        const frame = this.frames.at(-1)!;
        if (current.key !== undefined) {
          frame.key = JSON.parse(current.key) as string;
          frame.wantsKey = false;
          // The name in a Gmail header is a single string field.
          if (frame.header !== undefined && frame.key === 'name' && frame.header.name !== undefined) {
            throw new SyntaxError('Duplicate draft header name.');
          }
        } else if (current.name !== undefined) {
          frame.header!.name = JSON.parse(current.name) as string;
        }
      }
    }
    if (token === '"') this.string = null;
  }
}
