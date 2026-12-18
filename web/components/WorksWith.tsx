import icons from '@/lib/generated/brand-icons.json';

// Brand permissions and attribution are recorded in public/brands/MANIFEST.md.
// Unavailable marks use text initials in the same slot as the monochrome paths.
type Mark = { title: string; path: string };
const MARKS = icons as Record<string, Mark>;

type Item = {
  name: string;
  /** A simple-icons slug, only where that project ships a CC0 path for it. */
  slug?: string;
  /** Wider or thin-stroked marks need a little more ink in the same slot. */
  size?: 20;
  /** The monogram for a brand we may not reproduce. Two letters, our type. */
  mono?: string;
};

type Row = {
  label: string;
  items: Item[];
  note: string;
};

const ROWS: Row[] = [
  {
    label: 'Agent clients',
    // src/cli/cmd-install.ts, INSTALL_CLIENTS
    items: [
      { name: 'Claude Code', slug: 'claudecode', size: 20 },
      { name: 'Claude Desktop', slug: 'claude' },
      { name: 'Cursor', slug: 'cursor' },
      { name: 'Windsurf', slug: 'windsurf', size: 20 },
      { name: 'Gemini CLI', slug: 'googlegemini' },
      { name: 'OpenAI Codex', mono: 'CX' },
      { name: 'VS Code', mono: 'VS' },
    ],
    note: 'Use lexicon install to register the MCP server. For other clients, lexicon install generic prints the configuration.',
  },
  {
    label: 'Browser chats',
    // extension/manifest.json host_permissions, extension/src/adapters.ts
    items: [
      { name: 'ChatGPT', mono: 'CG' },
      { name: 'Claude', slug: 'claude' },
      { name: 'Gemini', slug: 'googlegemini' },
      { name: 'Grok', mono: 'GK' },
      { name: 'Perplexity', slug: 'perplexity', size: 20 },
      { name: 'Microsoft Copilot', mono: 'MC' },
      { name: 'Poe', slug: 'poe', size: 20 },
    ],
    note: 'The extension corrects the message before you send it in Chrome, Edge, Brave and Firefox. You can enable it for other text fields.',
  },
  {
    label: 'Dictionary exports',
    // src/core/exporters: 16 formats
    items: [
      { name: 'Wispr Flow', mono: 'WF' },
      { name: 'Superwhisper', mono: 'SW' },
      { name: 'Whisper', mono: 'WH' },
      { name: 'Deepgram', slug: 'deepgram' },
      { name: 'AssemblyAI', mono: 'AA' },
      { name: 'Azure Speech', mono: 'AZ' },
      { name: 'Google Speech-to-Text', slug: 'googlecloud' },
      { name: 'espanso', mono: 'ES' },
      { name: 'macOS Text Replacement', mono: 'TR' },
    ],
    note: 'Export your vocabulary as a dictionary, keyword list or prompt in sixteen formats. Eight importers can read dictionaries back in.',
  },
];

function initials(name: string): string {
  const words = name.split(/[\s.-]+/).filter(Boolean);
  const two = words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2);
  return two.toUpperCase();
}

/** The fixed leading slot. A mark where one is licensed, a monogram where not. */
function Slot({ item }: { item: Item }) {
  const mark = item.slug ? MARKS[item.slug] : undefined;

  const size = item.size ?? 18;
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded bg-ink-3">
      {mark ? (
        <svg viewBox="0 0 24 24" aria-hidden="true" width={size} height={size} className="fill-paper-2">
          <path d={mark.path} />
        </svg>
      ) : (
        <span
          aria-hidden="true"
          className="font-mono text-[0.65rem] font-medium uppercase leading-none tracking-[0.01em] text-caption"
        >
          {item.mono ?? initials(item.name)}
        </span>
      )}
    </span>
  );
}

export function WorksWith() {
  return (
    <div className="panel grid overflow-hidden lg:grid-cols-3">
      {ROWS.map((row) => (
        <section key={row.label} className="flex flex-col border-rule p-5 max-lg:border-b max-lg:last:border-b-0 sm:p-7 lg:border-r lg:last:border-r-0">
          <h3 className="display text-xl">{row.label}</h3>
          <ul className="my-5 grid gap-x-3 gap-y-2 sm:grid-cols-2 lg:grid-cols-1">
            {row.items.map((item) => (
              <li key={item.name} className="flex items-center gap-3">
                <Slot item={item} />
                <span className="text-sm leading-snug">{item.name}</span>
              </li>
            ))}
          </ul>
          <p className="mt-auto border-t border-rule pt-4 text-sm leading-relaxed text-paper-2">
            {row.note}
          </p>
        </section>
      ))}
    </div>
  );
}
