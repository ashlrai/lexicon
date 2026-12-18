import { BENCHMARK, DEMO, DOC, REPO, SITE_URL } from '@/lib/site';

const sites = [
  ['Ashlr.AI', 'https://ashlr.ai'],
  ['Phantom', 'https://phm.dev'],
  ['Phantom Secrets', 'https://phm.dev/secrets'],
  ['Phantom World', 'https://github.com/ashlrai/phantom-world'],
  ['Ashlr Stack', 'https://stack.ashlr.ai'],
  ['Lexicon', SITE_URL],
  ['Ashlr Plugin', 'https://plugin.ashlr.ai'],
  ['Locus', 'https://locus.ashlr.ai'],
  ['Ashlr MD', 'https://md.ashlr.ai'],
] as const;

const resources = [
  ['GitHub', REPO],
  ['Quickstart', DOC('docs/QUICKSTART.md')],
  ['CLI reference', DOC('docs/CLI.md')],
  ['Architecture', DOC('docs/ARCHITECTURE.md')],
  ['Benchmark', BENCHMARK],
  ['FAQ', DOC('docs/FAQ.md')],
  ['Browser demo', DEMO],
  ['Contribute with an agent', DOC('CONTRIBUTING.md#contribute-with-an-agent')],
] as const;

export function Ecosystem() {
  return (
    <footer id="ecosystem" className="border-t border-rule bg-ink-2">
      <div className="shell py-12 sm:py-16">
        <div className="footer-columns">
          <div>
            <a className="wordmark" href="/">
              <img src="/icon.svg" width="32" height="32" alt="" /> Lexicon
            </a>
            <p className="mt-4 max-w-[26ch] text-sm leading-relaxed text-paper-2">
              A personal dictionary for the words you dictate.
            </p>
            <p className="mt-4 max-w-[29ch] text-sm leading-relaxed text-paper-2">
              Run <code>lexicon doctor</code> to check for Locus and <code>mdopener-mcp</code> on your machine.
            </p>
            <a className="link-quiet mt-4 inline-block text-sm" href={DOC('LICENSE')}>MIT license</a>
          </div>
          <nav aria-labelledby="ecosystem-title">
            <h2 id="ecosystem-title" className="micro">Ashlr &amp; Phantom</h2>
            <ul className="footer-list sm:grid-cols-2">
              {sites.map(([name, href]) => (
                <li key={href}><a href={href}>{name}</a></li>
              ))}
            </ul>
          </nav>
          <nav aria-labelledby="resources-title">
            <h2 id="resources-title" className="micro">Resources</h2>
            <ul className="footer-list sm:grid-cols-2">
              {resources.map(([label, href]) => (
                <li key={href}><a href={href}>{label}</a></li>
              ))}
            </ul>
          </nav>
        </div>

        <nav aria-label="Machine-readable" className="mt-10 flex flex-wrap items-baseline gap-x-5 gap-y-2 border-y border-rule py-5 font-mono text-xs">
          <span className="micro">For agents</span>
          {['/llms.txt', '/llms-full.txt', '/mcp.json'].map((path) => (
            <a key={path} className="link-quiet" href={path}>{path}</a>
          ))}
          <a className="link-quiet" href={DOC('docs/AGENTS.md')}>Agent guide</a>
          <a className="link-quiet" href={DOC('AGENTS.md')}>AGENTS.md</a>
          <a className="link-quiet" href={DOC('CLAUDE.md')}>CLAUDE.md</a>
        </nav>
        <div className="mt-6 max-w-[95ch] space-y-2 text-xs leading-relaxed text-paper-2">
          <p>
            All product names, logos and brands are the property of their respective owners. Their
            use here indicates compatibility only, and does not imply endorsement, sponsorship or affiliation.
          </p>
          <p>
            The penguin is Tux, the Linux mascot: Larry Ewing, lewing@isc.tamu.edu, created with
            The GIMP. Used and modified with permission, from the{' '}
            <a className="link-quiet" href="https://commons.wikimedia.org/wiki/File:Tux.svg">copy on Wikimedia Commons</a>.
            Other third-party marks use CC0 paths from simple-icons.
          </p>
        </div>
      </div>
    </footer>
  );
}
