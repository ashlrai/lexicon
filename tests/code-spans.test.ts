import { describe, expect, it } from 'vitest';
import { normalize } from '../src/core/normalize.js';
import { codeSpanRanges, collectRanges } from '../src/core/matcher/tokenize.js';
import type { Lexicon } from '../src/core/types.js';

function cpuMs(fn: () => void): number {
  const before = process.cpuUsage();
  fn();
  const diff = process.cpuUsage(before);
  return (diff.user + diff.system) / 1000;
}

const LEX: Lexicon = {
  version: 1,
  terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'] }],
};

const out = (text: string): string => normalize(text, LEX).output;

describe('code the matcher leaves alone', () => {
  it('preserves an alias in a backtick fence and normalizes it in following prose', () => {
    const text = '```sh\nashler deploy\n```\nask ashler';
    expect(collectRanges(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      '```sh\nashler deploy\n```',
    ]);
    expect(out(text)).toBe('```sh\nashler deploy\n```\nask Ashlr.AI');
  });

  it('skips a tilde fence, the other fenced code block', () => {
    expect(out('~~~\nashler deploy\n~~~\nand ashler')).toBe('~~~\nashler deploy\n~~~\nand Ashlr.AI');
    expect(out('Run this:\n\n  ~~~sh\n  ashler run\n  ~~~\n')).toBe('Run this:\n\n  ~~~sh\n  ashler run\n  ~~~\n');
  });

  it('runs an unclosed tilde fence to the end, as an unclosed backtick fence does', () => {
    expect(out('ashler said:\n~~~\nashler run')).toBe('Ashlr.AI said:\n~~~\nashler run');
  });

  it('does not treat tildes inside a line as a fence', () => {
    expect(out('about ~~~ ashler ~~~ here')).toBe('about ~~~ Ashlr.AI ~~~ here');
  });

  it('skips a code span opened by two or more backticks', () => {
    expect(out('try ``ashler `x` run`` then ashler')).toBe('try ``ashler `x` run`` then Ashlr.AI');
    expect(out('```ashler``` and ashler')).toBe('```ashler``` and Ashlr.AI');
  });

  it('pairs backtick runs only with a run of the same length', () => {
    // The single backtick in the middle neither opens nor closes the double span.
    expect(out('``a ` ashler`` ashler')).toBe('``a ` ashler`` Ashlr.AI');
    // An unmatched run is literal text; the single-backtick span after it still counts.
    expect(out('`` stray, ashler and `ashler`')).toBe('`` stray, Ashlr.AI and `ashler`');
  });

  it('treats an unmatched backtick in prose as literal text', () => {
    const text = 'ask ashler about `the deploy, then tell Ashlar';
    expect(collectRanges(text)).toEqual([]);
    expect(out(text)).toBe('ask Ashlr.AI about `the deploy, then tell Ashlr.AI');
  });

  it('keeps punctuation between adjacent inline code spans outside both spans', () => {
    const text = 'ashler `ashler run`,/`Ashlar stop` ashler';
    const ranges = collectRanges(text);
    expect(ranges.map(({ start, end }) => text.slice(start, end))).toEqual([
      '`ashler run`',
      '`Ashlar stop`',
    ]);
    expect(text.slice(ranges[0].end, ranges[1].start)).toBe(',/');
    expect(out(text)).toBe('Ashlr.AI `ashler run`,/`Ashlar stop` Ashlr.AI');
  });

  it('recognizes each inline span independently and corrects the prose between them', () => {
    const text = '`ashler` and ashler then ``Ashlar `x` `` before `ashler`';
    const ranges = collectRanges(text);
    expect(ranges.map(({ start, end }) => text.slice(start, end))).toEqual([
      '`ashler`',
      '``Ashlar `x` ``',
      '`ashler`',
    ]);
    expect(text.slice(ranges[0].end, ranges[1].start)).toBe(' and ashler then ');
    expect(text.slice(ranges[1].end, ranges[2].start)).toBe(' before ');
    expect(out(text)).toBe('`ashler` and Ashlr.AI then ``Ashlar `x` `` before `ashler`');
  });

  it('keeps a code span on one line, as before', () => {
    expect(out('``ashler\nashler``')).toBe('``Ashlr.AI\nAshlr.AI``');
  });

  it('finds backtick spans in linear time', () => {
    // Many unmatched runs of different lengths on one line, and many lines with
    // no backticks (or one trailing backtick) so line scanning never goes quadratic.
    const line = Array.from({ length: 4000 }, (_, i) => '`'.repeat((i % 50) + 1) + ' x ').join('');
    const manyLines = 'Ashler Ashlr.AI\n\n'.repeat(25_000);
    expect(cpuMs(() => {
      collectRanges(line);
      expect(codeSpanRanges(manyLines)).toEqual([]);
      expect(codeSpanRanges(`${manyLines}\``)).toEqual([]);
    })).toBeLessThan(500);
  });
});

describe('HTML code elements', () => {
  it('skips a real <code> or <pre> element, attributes and any case included', () => {
    expect(out('<p>ashler is <code>ashler run</code></p>')).toBe('<p>Ashlr.AI is <code>ashler run</code></p>');
    expect(out('<pre class="sh">\nashler deploy\n</pre> then ashler')).toBe('<pre class="sh">\nashler deploy\n</pre> then Ashlr.AI');
    expect(out('<CODE>ashler</CODE> and <pre><code>ashler</code></pre> and ashler')).toBe(
      '<CODE>ashler</CODE> and <pre><code>ashler</code></pre> and Ashlr.AI',
    );
  });

  it('corrects escaped markup, which is text the page shows, not code', () => {
    expect(out('wrap &lt;code&gt;ashler&lt;/code&gt; here')).toBe('wrap &lt;code&gt;Ashlr.AI&lt;/code&gt; here');
    // ...unless the escaped sample itself sits inside a real code element.
    expect(out('<pre>&lt;code&gt;ashler&lt;/code&gt;</pre>')).toBe('<pre>&lt;code&gt;ashler&lt;/code&gt;</pre>');
  });

  it('treats an unclosed tag, or a longer tag name, as text', () => {
    expect(out('the <code> tag holds ashler')).toBe('the <code> tag holds Ashlr.AI');
    expect(out('<codex>ashler</codex> <code-block>ashler</code-block>')).toBe(
      '<codex>Ashlr.AI</codex> <code-block>Ashlr.AI</code-block>',
    );
  });

  // Catches: only <code> and <pre> were protected, so a keyboard shortcut,
  // sample output, a script or a stylesheet had its identifiers rewritten.
  it('skips <kbd>, <samp>, <script> and <style> elements too', () => {
    expect(out('press <kbd>ashler</kbd> then ashler')).toBe('press <kbd>ashler</kbd> then Ashlr.AI');
    expect(out('<SAMP class="out">ashler: ok</SAMP> ashler')).toBe('<SAMP class="out">ashler: ok</SAMP> Ashlr.AI');
    expect(out('<script type="module">\nconst ashler = 1;\n</script> ashler')).toBe('<script type="module">\nconst ashler = 1;\n</script> Ashlr.AI');
    expect(out('<style>.ashler { color: red }</style > ashler')).toBe('<style>.ashler { color: red }</style > Ashlr.AI');
    // Unclosed, or a longer name: text, as for <code>.
    expect(out('the <kbd> key and <scripts>ashler</scripts>')).toBe('the <kbd> key and <scripts>Ashlr.AI</scripts>');
    expect(out('<sampler>ashler</sampler> <styles>ashler</styles>')).toBe('<sampler>Ashlr.AI</sampler> <styles>Ashlr.AI</styles>');
  });

  it('finds HTML code elements in linear time', () => {
    const unclosed = '<code> ashler <pre> '.repeat(20000);
    const closed = '<code>x</code> <pre> '.repeat(20000);
    const mixed = '<kbd> <samp> <script> <style> <code> <pre> ashler '.repeat(20000);
    const mixedClosed = '<kbd>x</kbd> <samp> <script>y</script> <style> '.repeat(20000);
    expect(cpuMs(() => {
      collectRanges(unclosed);
      collectRanges(closed);
      collectRanges(mixed);
      collectRanges(mixedClosed);
    })).toBeLessThan(500);
  });
});
