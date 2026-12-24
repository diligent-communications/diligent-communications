import { createHash } from 'node:crypto';

// One invented PDF for the joined tests: a real cross-referenced document, not
// just bytes that start with a PDF marker. Its text is printable ASCII only.

export type TestPdf = {
  name: string;
  bytes: Uint8Array;
  data: string;
  digest: string;
  size: number;
};

const encoder = new TextEncoder();

function escaped(line: string): string {
  if (/[^\x20-\x7e]/.test(line)) {
    throw new Error('A test PDF holds printable ASCII only.');
  }
  return line.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
}

export function makePdf(lines: readonly string[]): Uint8Array {
  const body = lines.map((line, index) => `${index === 0 ? '' : '0 -18 Td '}(${escaped(line)}) Tj`).join(' ');
  const content = `BT /F1 12 Tf 24 150 Td ${body} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return encoder.encode(out);
}

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function testPdf(name: string, lines: readonly string[]): TestPdf {
  const bytes = makePdf(lines);
  return { name, bytes, data: base64url(bytes), digest: sha256Hex(bytes), size: bytes.length };
}

// Opens the document the way a reader does: the header, the cross-reference
// table at the offset startxref names, every in-use object at its recorded
// offset, the trailer's catalog, its page tree, and each page's content stream
// with its declared length.
export function opensAsPdf(bytes: Uint8Array): boolean {
  const text = new TextDecoder().decode(bytes);
  if (!text.startsWith('%PDF-') || !/%%EOF\s*$/.test(text)) {
    return false;
  }
  const marker = text.lastIndexOf('startxref');
  const start = marker < 0 ? null : /^startxref\s+(\d+)\s+%%EOF\s*$/.exec(text.slice(marker));
  if (!start) {
    return false;
  }
  const at = Number(start[1]);
  if (text.slice(at, at + 4) !== 'xref') {
    return false;
  }
  const head = /^xref\s+0\s+(\d+)\s/.exec(text.slice(at));
  if (!head) {
    return false;
  }
  const count = Number(head[1]);
  const entries: string[] = [];
  for (let index = 0; index < count; index++) {
    const entry = text.slice(at + head[0].length + index * 20, at + head[0].length + index * 20 + 20);
    if (!/^\d{10} \d{5} [nf] \n$/.test(entry)) {
      return false;
    }
    entries.push(entry);
  }
  const trailer = text.slice(at + head[0].length + count * 20);
  const size = /\/Size (\d+)/.exec(trailer)?.[1];
  const root = /\/Root (\d+) 0 R/.exec(trailer)?.[1];
  if (Number(size) !== count || root === undefined || entries[0]![17] !== 'f') {
    return false;
  }
  const objectAt = (number: string): string | null => {
    const entry = entries[Number(number)];
    if (entry === undefined || entry[17] !== 'n') {
      return null;
    }
    const offset = Number(entry.slice(0, 10));
    if (!text.startsWith(`${number} 0 obj`, offset)) {
      return null;
    }
    const end = text.indexOf('endobj', offset);
    return end < 0 ? null : text.slice(offset, end);
  };
  for (let number = 1; number < count; number++) {
    if (objectAt(String(number)) === null) {
      return false;
    }
  }
  const catalog = objectAt(root);
  const pages = catalog === null ? undefined : /\/Type \/Catalog[\s\S]*\/Pages (\d+) 0 R/.exec(catalog)?.[1];
  const tree = pages === undefined ? null : objectAt(pages);
  const pageCount = tree === null ? undefined : /\/Count (\d+)/.exec(tree)?.[1];
  const kids = tree === null ? undefined : /\/Kids \[([^\]]*)\]/.exec(tree);
  if (!kids || Number(pageCount) !== kids[1]!.trim().split(/\s+/).length / 3) {
    return false;
  }
  for (const kid of kids[1]!.matchAll(/(\d+) 0 R/g)) {
    const page = objectAt(kid[1]!);
    const contents = page === null ? undefined : /\/Contents (\d+) 0 R/.exec(page)?.[1];
    const stream = contents === undefined ? null : objectAt(contents);
    const length = stream === null ? undefined : /\/Length (\d+)[\s\S]*stream\n([\s\S]*)\nendstream/.exec(stream);
    if (!length || length[2]!.length !== Number(length[1])) {
      return false;
    }
  }
  return true;
}
