// Decision chart for the Title II exceptions (28 CFR 35.201). Drawn as inline SVG with the
// site's color tokens so it follows light and dark mode. Every outcome is spelled out in
// text, so color is never the only cue, and the article repeats the steps as a list.

type Outcome = { lines: string[]; exempt: boolean };
type Step = { question: string[]; exit: 'Yes' | 'No'; outcome: Outcome };

const STEPS: Step[] = [
  {
    question: [
      'A document file about',
      'one person or account,',
      'password-protected or',
      'otherwise secured?',
    ],
    exit: 'Yes',
    outcome: { lines: ['Exempt:', 'individualized'], exempt: true },
  },
  {
    question: [
      'Posted by a member of',
      'the public, not anyone',
      'working for you?',
    ],
    exit: 'Yes',
    outcome: { lines: ['Exempt:', 'third-party'], exempt: true },
  },
  {
    question: [
      'Created before your',
      'compliance date (or a',
      'copy of older paper',
      'records)?',
    ],
    exit: 'No',
    outcome: { lines: ['Must conform'], exempt: false },
  },
  {
    question: [
      'Do people currently use',
      'it to apply for, access',
      'or take part in a',
      'service?',
    ],
    exit: 'Yes',
    outcome: { lines: ['Must conform'], exempt: false },
  },
  {
    question: [
      'A PDF, Word, slide or',
      'spreadsheet file posted',
      'before your compliance',
      'date?',
    ],
    exit: 'Yes',
    outcome: { lines: ['Exempt:', 'preexisting', 'document'], exempt: true },
  },
  {
    question: [
      'In a clearly labeled',
      'archive, kept only for',
      'reference, and unchanged',
      'since archiving?',
    ],
    exit: 'Yes',
    outcome: { lines: ['Exempt:', 'archived'], exempt: true },
  },
];

const W = 480;
const Q_X = 10;
const Q_W = 264;
const O_X = 334;
const O_W = 136;
const BOX_H = 112;
const STEP = 150;
const TOP = 10;
const LINE = 23;

const ink = { fill: 'var(--color-ink)' };
const muted = { fill: 'var(--color-muted)' };

function Lines({
  lines,
  x,
  y,
  anchor = 'start',
  bold = false,
  size = 18,
}: {
  lines: string[];
  x: number;
  y: number;
  anchor?: 'start' | 'middle';
  bold?: boolean;
  size?: number;
}) {
  const first = y + BOX_H / 2 - ((lines.length - 1) * LINE) / 2 + 6;
  return (
    <text
      x={x}
      y={first}
      textAnchor={anchor}
      fontSize={size}
      fontWeight={bold ? 700 : 400}
      style={ink}
    >
      {lines.map((line, i) => (
        <tspan key={line} x={x} dy={i === 0 ? 0 : LINE}>
          {line}
        </tspan>
      ))}
    </text>
  );
}

export function ExceptionsDiagram() {
  const finalY = TOP + STEPS.length * STEP;
  const height = finalY + 64 + TOP;
  const arrow = { stroke: 'var(--color-field)', strokeWidth: 2 };

  return (
    <figure className="my-10">
      <svg
        viewBox={`0 0 ${W} ${height}`}
        className="h-auto w-full max-w-[480px]"
        role="img"
        aria-labelledby="exceptions-chart-title exceptions-chart-desc"
      >
        <title id="exceptions-chart-title">
          Does this document have to meet WCAG 2.1 AA?
        </title>
        <desc id="exceptions-chart-desc">
          A six-question decision chart for the Title II exceptions. The same
          questions and outcomes are listed in text after the chart.
        </desc>
        <defs>
          <marker
            id="exceptions-arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path
              d="M0,0 L10,5 L0,10 z"
              style={{ fill: 'var(--color-field)' }}
            />
          </marker>
        </defs>

        {STEPS.map((step, i) => {
          const y = TOP + i * STEP;
          const mid = y + BOX_H / 2;
          const down = step.exit === 'Yes' ? 'No' : 'Yes';
          return (
            <g key={step.question[0]}>
              <rect
                x={Q_X}
                y={y}
                width={Q_W}
                height={BOX_H}
                rx={6}
                style={{
                  fill: 'var(--color-surface)',
                  stroke: 'var(--color-field)',
                  strokeWidth: 1.5,
                }}
              />
              <Lines lines={step.question} x={Q_X + 14} y={y} />

              <line
                x1={Q_X + Q_W}
                y1={mid}
                x2={O_X - 2}
                y2={mid}
                markerEnd="url(#exceptions-arrow)"
                style={arrow}
              />
              <text
                x={(Q_X + Q_W + O_X) / 2}
                y={mid - 8}
                textAnchor="middle"
                fontSize={16}
                fontWeight={600}
                style={muted}
              >
                {step.exit}
              </text>

              <rect
                x={O_X}
                y={y}
                width={O_W}
                height={BOX_H}
                rx={6}
                strokeDasharray={step.outcome.exempt ? '6 4' : undefined}
                style={{
                  fill: step.outcome.exempt
                    ? 'var(--color-bg)'
                    : 'var(--color-tint)',
                  stroke: step.outcome.exempt
                    ? 'var(--color-accent)'
                    : 'var(--color-ink)',
                  strokeWidth: 2,
                }}
              />
              <Lines
                lines={step.outcome.lines}
                x={O_X + O_W / 2}
                y={y}
                anchor="middle"
                bold
                size={16}
              />

              <line
                x1={Q_X + Q_W / 2}
                y1={y + BOX_H}
                x2={Q_X + Q_W / 2}
                y2={y + STEP - 2}
                markerEnd="url(#exceptions-arrow)"
                style={arrow}
              />
              <text
                x={Q_X + Q_W / 2 + 10}
                y={y + BOX_H + 26}
                fontSize={16}
                fontWeight={600}
                style={muted}
              >
                {down}
              </text>
            </g>
          );
        })}

        <rect
          x={Q_X}
          y={finalY}
          width={Q_W}
          height={64}
          rx={6}
          style={{
            fill: 'var(--color-tint)',
            stroke: 'var(--color-ink)',
            strokeWidth: 2,
          }}
        />
        <text
          x={Q_X + Q_W / 2}
          y={finalY + 38}
          textAnchor="middle"
          fontSize={16}
          fontWeight={700}
          style={ink}
        >
          Must conform
        </text>
      </svg>
      <figcaption className="mt-3 text-sm text-muted">
        The chart simplifies the rule; the list below gives the full wording. If
        someone with a disability asks for an exempt document, you will usually
        still need to provide it in a form they can use.
      </figcaption>
    </figure>
  );
}
