import { Fragment } from 'react';
import proof from '@/lib/generated/demo-proof.json';

function Transcript({ corrected }: { corrected: boolean }) {
  return (
    <p className="proof-line">
      {proof.replacements.map((match, index) => (
        <Fragment key={match.start}>
          {proof.input.slice(proof.replacements[index - 1]?.end ?? 0, match.start)}
          {corrected ? <strong>{match.replacement}</strong> : <s>{match.original}</s>}
        </Fragment>
      ))}
      {proof.input.slice(proof.replacements.at(-1)?.end ?? 0)}
    </p>
  );
}

/** One tick per input character. The raised bars mark the spans the matcher replaced. */
function MatchRanges() {
  return (
    <svg className="match-ranges" viewBox={`0 0 ${proof.input.length * 6} 24`} preserveAspectRatio="none" aria-hidden="true">
      {Array.from(proof.input, (_, offset) => {
        const matched = proof.replacements.some(({ start, end }) => start <= offset && offset < end);
        return (
          <rect
            key={offset}
            x={offset * 6}
            y={matched ? 3 : 15}
            width="2"
            height={matched ? 18 : 6}
            fill={matched ? 'var(--color-blue)' : 'var(--color-paper-3)'}
          />
        );
      })}
    </svg>
  );
}

export function CorrectionProof() {
  return (
    <figure className="panel proof" data-correction-proof>
      <figcaption className="proof-head">
        <span aria-hidden="true" className="terminal-prompt">❯_</span>
        <code>lexicon normalize --diff</code>
      </figcaption>
      <div className="proof-body">
        <div>
          <div className="micro mb-3">Speech-to-text</div>
          <Transcript corrected={false} />
        </div>
        <div className="proof-output">
          <div className="micro mb-3">Agent receives</div>
          <Transcript corrected />
        </div>
      </div>
      <div className="proof-footer">
        <MatchRanges />
        <span>{proof.replacements.length} corrections</span>
      </div>
    </figure>
  );
}
