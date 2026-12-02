import assert from 'node:assert/strict';

// The rules of a stylesheet, each with the media query it sits in ('' for
// none) and its declarations. Only plain rules, @media blocks and @supports
// blocks are read; a rule in an @supports block has the condition after its
// media query. A block or a comment left open fails at once, never reading
// past the end.
export function cssRules(text: string): { media: string; selectors: string[]; declarations: Map<string, string> }[] {
  const rules: { media: string; selectors: string[]; declarations: Map<string, string> }[] = [];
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
      } else if (head.startsWith('@supports')) {
        walk(inner, `${media} ${head}`.trim());
      } else {
        assert.ok(!head.startsWith('@'), `the stylesheet has only plain rules, @media and @supports blocks: ${head}`);
        const declarations = new Map(
          inner
            .split(';')
            .map((one) => one.split(':'))
            .filter((parts) => parts.length >= 2)
            .map(([property, ...value]) => [property!.trim(), value.join(':').trim()]),
        );
        rules.push({ media, selectors: head.split(',').map((one) => one.trim().replace(/\s+/g, ' ')), declarations });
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
