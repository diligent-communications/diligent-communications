import assert from 'node:assert/strict';

export type CssRule = { media: string; selectors: string[]; declarations: Map<string, string> };

// The selectors of a rule's head, split at the commas between them and never
// at a comma inside brackets, as in `:is(a, b)`.
function selectorsOf(head: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < head.length; at += 1) {
    depth += head[at] === '(' ? 1 : head[at] === ')' ? -1 : 0;
    if (head[at] === ',' && depth === 0) {
      selectors.push(head.slice(from, at));
      from = at + 1;
    }
  }
  selectors.push(head.slice(from));
  return selectors.map((one) => one.trim().replace(/\s+/g, ' '));
}

// The rules of a stylesheet, each with the media query it sits in ('' for
// none) and its declarations. Plain rules, @media, @supports and @container
// blocks are read; a rule in a supports or container block has that condition after its media
// query. A registered name (`@property`) and a named place to try
// (`@position-try`) are read as rules whose one selector is their whole head.
// Any other at-rule fails, and so does a block or a comment left open, at
// once, never reading past the end. This reads what is declared. It does not
// work out which declaration wins, and it lays nothing out.
export function cssRules(text: string): CssRule[] {
  const rules: CssRule[] = [];
  const walk = (body: string, media: string): void => {
    let at = 0;
    while (true) {
      const open = body.indexOf('{', at);
      if (open < 0) {
        return;
      }
      let depth = 1;
      let end = open + 1;
      while (depth > 0) {
        if (end >= body.length) {
          throw new Error(`A block of the stylesheet is left open: ${body.slice(at, open).trim()} {`);
        }
        depth += body[end] === '{' ? 1 : body[end] === '}' ? -1 : 0;
        end += 1;
      }
      const head = body.slice(at, open).trim();
      const inner = body.slice(open + 1, end - 1);
      if (head.startsWith('@media')) {
        walk(inner, head.slice('@media'.length).trim());
      } else if (head.startsWith('@supports') || head.startsWith('@container')) {
        walk(inner, `${media} ${head}`.trim());
      } else {
        const named = head.startsWith('@property ') || head.startsWith('@position-try ');
        assert.ok(named || !head.startsWith('@'), `the stylesheet has only plain rules, @media, @supports, @container, @property and @position-try blocks: ${head}`);
        const declarations = new Map(
          inner
            .split(';')
            .map((one) => one.split(':'))
            .filter((parts) => parts.length >= 2)
            .map(([property, ...value]) => [property!.trim(), value.join(':').trim()]),
        );
        rules.push({ media, selectors: named ? [head.replace(/\s+/g, ' ')] : selectorsOf(head), declarations });
      }
      at = end;
    }
  };
  const plain = text.replace(/\/\*[\s\S]*?\*\//g, '');
  if (plain.includes('/*')) {
    throw new Error('A comment of the stylesheet is left open.');
  }
  walk(plain, '');
  return rules;
}

// A length the stylesheet declares, worked out in CSS pixels: its named
// values are followed to their ends as `:root` declares them, first with no
// media query and then in each of `medias` in turn, and the sum is done. It
// knows rem (16 px), px, the window's height and width, a percentage of
// `percentOf`, and calc, min, max and clamp; a phone's safe area is 0. This is
// the stylesheet's own arithmetic, not a browser's layout.
export function cssPx(rules: CssRule[], medias: string[], value: string, window: { width: number; height: number }, percentOf = 0): number {
  const named = new Map<string, string>();
  for (const media of ['', ...medias]) {
    for (const rule of rules.filter((one) => one.media === media && one.selectors.includes(':root'))) {
      for (const [name, declared] of rule.declarations) {
        if (name.startsWith('--')) {
          named.set(name, declared);
        }
      }
    }
  }
  let text = value;
  for (let turns = 0; /var\(/.test(text); turns += 1) {
    assert.ok(turns < 20, `a named value of the stylesheet goes round in a circle: ${value}`);
    text = text.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_, name: string) => {
      assert.ok(named.has(name), `the stylesheet names ${name}`);
      return `(${named.get(name)!})`;
    });
  }
  const sum = text
    .replace(/env\([^)]*\)/g, '0px')
    .replace(/(\d*\.?\d+)(rem|px|dvh|vh|vw|%)/g, (_, number: string, unit: string) => {
      const each = unit === 'rem' ? 16 : unit === 'px' ? 1 : unit === 'vw' ? window.width / 100 : unit === '%' ? percentOf / 100 : window.height / 100;
      return `(${number}*${each})`;
    })
    .replace(/\bcalc\(/g, '(')
    .replace(/\bmin\(/g, 'Math.min(')
    .replace(/\bmax\(/g, 'Math.max(')
    .replace(/\bclamp\(/g, 'clamp(');
  assert.match(sum, /^[\d\s.+\-*/(),a-zA-Z]*$/, `a length this helper can work out: ${value}`);
  const clamp = (least: number, wanted: number, most: number): number => Math.max(least, Math.min(wanted, most));
  const px = new Function('clamp', `return ${sum};`)(clamp) as unknown;
  assert.ok(typeof px === 'number' && Number.isFinite(px), `a length this helper can work out: ${value}`);
  return Math.round(px * 1000) / 1000;
}
