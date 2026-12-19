import type { Metadata, Viewport } from 'next';
import { Inter, Inter_Tight, JetBrains_Mono } from 'next/font/google';
import { SiteHeader } from '@/components/SiteHeader';
import { Ecosystem } from '@/components/Ecosystem';
import { DESCRIPTION, SITE_URL, TAGLINE } from '@/lib/site';
import './globals.css';

const display = Inter_Tight({ subsets: ['latin'], display: 'swap', variable: '--font-inter-tight' });
const sans = Inter({ subsets: ['latin'], display: 'swap', variable: '--font-inter' });
const mono = JetBrains_Mono({ subsets: ['latin'], display: 'swap', variable: '--font-jetbrains' });

const TITLE = `Lexicon: ${TAGLINE}`;

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: TITLE,
    template: '%s | Lexicon',
  },
  description: DESCRIPTION,
  applicationName: 'Lexicon',
  category: 'technology',
  keywords: [
    'dictation', 'speech to text', 'transcription errors', 'proper nouns',
    'MCP', 'Model Context Protocol', 'MCP server', 'Claude Code', 'Cursor',
    'Codex', 'custom dictionary', 'Wispr Flow', 'Superwhisper', 'whisper.cpp',
    'voice to text', 'brand name', 'vocabulary',
  ],
  authors: [{ name: 'Ashlr.AI', url: 'https://ashlr.ai' }],
  creator: 'Ashlr.AI',
  publisher: 'Ashlr.AI',
  openGraph: {
    type: 'website',
    url: SITE_URL,
    siteName: 'Lexicon',
    locale: 'en_US',
    title: TITLE,
    description: DESCRIPTION,
    // No `images` here on purpose: app/opengraph-image.tsx supplies a generated
    // 1200x630 card that always matches the current copy. Setting images here
    // would override it with a file that goes stale the moment the page changes.
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
  },
  alternates: {
    canonical: '/',
    types: {
      // The llms.txt convention: a clean, linkable summary for models, advertised
      // from the head so a crawler finds it without being told.
      'text/plain': [
        { url: '/llms.txt', title: 'Lexicon for language models (index)' },
        { url: '/llms-full.txt', title: 'Lexicon for language models (full text)' },
      ],
      'application/json': [
        { url: '/mcp.json', title: 'Lexicon MCP server install manifest' },
      ],
    },
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-image-preview': 'large',
      'max-snippet': -1,
      'max-video-preview': -1,
    },
  },
  icons: {
    icon: [{ url: '/icon.svg', type: 'image/svg+xml' }],
  },
};

export const viewport: Viewport = {
  themeColor: '#07090F',
  colorScheme: 'dark',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${display.variable} ${sans.variable} ${mono.variable}`}
    >
      {/*
        * The llms.txt v2 discovery convention (llmstxt.org): `rel="describedby"`
        * points at the llms.txt that covers this path. Next's metadata API has
        * no field for a custom `rel`, so it is written here and React hoists it
        * into the head. The `rel="alternate"` pair in `metadata.alternates` says
        * the same thing in the older form; both are cheap, and which one a given
        * crawler honours is not something we get to find out.
        */}
      <link rel="describedby" type="text/plain" href="/llms.txt" />
      <body>
        <SiteHeader />
        <main id="main-content">{children}</main>
        <Ecosystem />
      </body>
    </html>
  );
}
