import { ImageResponse } from 'next/og';
import { SITE_URL } from '@/lib/site';

export const alt =
  'Lexicon. Your words, spelled right. ' +
  'A transcript reading "tell ashler to ship it" corrected to "tell Ashlr.AI to ship it".';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const INK = '#07090F';
const PANEL = '#0B0F1A';
const RULE = 'rgba(255, 255, 255, 0.08)';
const PAPER = '#F4F6FB';
const SECONDARY = '#9BA5BC';
const INDIGO = '#818CF8';

/**
 * Google serves TTF to an old user agent and WOFF2 to a modern one, and satori
 * cannot read WOFF2. If the fetch fails (offline build, Google hiccup) the card
 * still renders in the bundled fallback face rather than failing the build.
 */
async function googleFont(family: string, weight: number): Promise<ArrayBuffer | null> {
  try {
    const url = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@${weight}`;
    const css = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_6_8) AppleWebKit/533.21.1 (KHTML, like Gecko) Version/5.0.5 Safari/533.21.1',
      },
    }).then((r) => (r.ok ? r.text() : ''));
    const src = /src: url\((.+?)\) format\('(?:opentype|truetype)'\)/.exec(css)?.[1];
    if (!src) return null;
    const res = await fetch(src);
    return res.ok ? await res.arrayBuffer() : null;
  } catch {
    return null;
  }
}

export default async function Image() {
  const [display, mono] = await Promise.all([
    googleFont('Inter Tight', 600),
    googleFont('JetBrains Mono', 500),
  ]);

  const fonts = [
    display ? { name: 'Inter Tight', data: display, weight: 600 as const, style: 'normal' as const } : null,
    mono ? { name: 'JetBrains Mono', data: mono, weight: 500 as const, style: 'normal' as const } : null,
  ].filter((f): f is NonNullable<typeof f> => f !== null);

  const display_ = display ? 'Inter Tight' : 'sans-serif';
  const mono_ = mono ? 'JetBrains Mono' : 'monospace';

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          background: INK,
          padding: '64px 72px',
        }}
      >
        {/* masthead */}
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 16 }}>
          <div style={{ fontFamily: display_, fontSize: 40, color: PAPER, letterSpacing: '-0.02em' }}>
            Lexicon
          </div>
          <div style={{ flex: 1 }} />
          <div style={{ fontFamily: mono_, fontSize: 19, color: SECONDARY, letterSpacing: '0.14em' }}>
            {SITE_URL.replace('https://', '').toUpperCase()}
          </div>
        </div>

        {/* headline */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
          <div
            style={{
              fontFamily: display_,
              fontSize: 86,
              fontWeight: 600,
              lineHeight: 1.06,
              color: PAPER,
              letterSpacing: '-0.03em',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <span>Your words,</span>
            <span>spelled right.</span>
          </div>
          <div style={{ fontSize: 26, lineHeight: 1.45, color: SECONDARY, maxWidth: 780, display: 'flex' }}>
            One YAML file of the names you say out loud, applied to every transcript
            before an agent reads it.
          </div>
        </div>

        {/* the correction itself */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            border: `1px solid ${RULE}`,
            borderRadius: 12,
            background: PANEL,
            padding: '24px 28px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 18 }}>
            <div style={{ fontFamily: mono_, fontSize: 16, color: SECONDARY, letterSpacing: '0.14em', width: 168 }}>
              SPEECH-TO-TEXT
            </div>
            <div
              style={{
                fontFamily: mono_,
                fontSize: 27,
                color: SECONDARY,
                textDecoration: 'line-through',
                textDecorationColor: SECONDARY,
                display: 'flex',
              }}
            >
              tell ashler to ship it
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 18 }}>
            <div style={{ fontFamily: mono_, fontSize: 16, color: SECONDARY, letterSpacing: '0.14em', width: 168 }}>
              AGENT RECEIVES
            </div>
            <div style={{ fontFamily: mono_, fontSize: 27, color: INDIGO, display: 'flex' }}>
              tell Ashlr.AI to ship it
            </div>
          </div>
        </div>
      </div>
    ),
    { ...size, fonts: fonts.length ? fonts : undefined },
  );
}
