import { REPO } from '@/lib/site';

export function SiteHeader() {
  return (
    <header className="site-header">
      <a href="#main-content" className="skip-link">Skip to content</a>
      <div className="shell nav-shell">
        <a className="wordmark" href="/">
          <img src="/icon.svg" width="32" height="32" alt="" />
          Lexicon
        </a>
        <nav className="section-nav" aria-label="Main navigation">
          <a href="/#demo">Demo</a>
          <a href="/#integrations">Integrations</a>
          <a href="/#use-cases">Guides</a>
          <a href="#ecosystem">Ecosystem</a>
        </nav>
        <div className="nav-actions">
          <a href={REPO} className="repo-link">GitHub <span aria-hidden="true">↗</span></a>
          <a href="/#install" className="nav-install">Install Lexicon</a>
        </div>
      </div>
    </header>
  );
}
