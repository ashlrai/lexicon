import { describe, expect, it } from 'vitest';
import { xmlEscape, xmlUnescape } from '../src/util/xml.js';
import { launchAgentPlist, scheduledTaskXml } from '../src/cli/cmd-serve.js';
import { programPathFromPlist, programPathFromTaskXml } from '../src/cli/serve-paths.js';

describe('xmlEscape', () => {
  it('handles all five predefined entities, ampersand first', () => {
    expect(xmlEscape(`<a href="x">Tom & 'Jerry'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;');
    expect(xmlEscape('&amp;')).toBe('&amp;amp;');
  });
});

describe('xmlUnescape', () => {
  it('decodes the five named entities and numeric references', () => {
    expect(xmlUnescape('&lt;&gt;&quot;&apos;&amp;')).toBe(`<>"'&`);
    expect(xmlUnescape('&#65;&#x42;&amp;')).toBe('AB&');
    // XML spells the hex form with a lowercase x only; `&#X43;` is not a reference.
    expect(xmlUnescape('&#X43;')).toBe('&#X43;');
  });

  it('decodes one level only: an escaped ampersand stays an entity', () => {
    expect(xmlUnescape('&amp;lt;')).toBe('&lt;');
  });

  it('leaves an out-of-range numeric reference as text instead of throwing a RangeError', () => {
    expect(xmlUnescape('A&#99999999;B')).toBe('A&#99999999;B');
    expect(xmlUnescape('A&#x110000;B')).toBe('A&#x110000;B');
    expect(xmlUnescape('A&#xD800;B')).toBe('A&#xD800;B');
    expect(xmlUnescape('A&#0;B')).toBe('A&#0;B');
  });

  it('leaves an unknown named entity as written', () => {
    expect(xmlUnescape('&nbsp;&copy;')).toBe('&nbsp;&copy;');
  });

  it('inverts xmlEscape', () => {
    const raw = `C:\\Tom's & "Jerry's" <dir>\\index.js &amp;`;
    expect(xmlUnescape(xmlEscape(raw))).toBe(raw);
  });
});

describe('lexicon serve service files share the one escaper', () => {
  it('a launchd plist round-trips a program path holding every special character', () => {
    const cli = `/Users/o'neil/a & b/<x>/"q"/index.js`;
    const plist = launchAgentPlist('/usr/local/bin/node', cli, '/tmp/serve.log');
    expect(plist).toContain(`<string>${xmlEscape(cli)}</string>`);
    expect(programPathFromPlist(plist)).toBe(cli);
  });

  it('a Scheduled Task round-trips its program path, including references Windows writes', () => {
    const cli = `C:\\Users\\o'neil\\lex & co\\index.js`;
    expect(programPathFromTaskXml(scheduledTaskXml('C:\\node.exe', cli))).toBe(cli);
    // `schtasks /Query /XML` output is Windows' own serialization, which may use numeric references.
    expect(programPathFromTaskXml('<Arguments>&#34;C:\\o&#39;neil\\index.js&#34; serve</Arguments>')).toBe("C:\\o'neil\\index.js");
  });
});
