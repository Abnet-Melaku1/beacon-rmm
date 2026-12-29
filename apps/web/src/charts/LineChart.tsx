import { type KeyboardEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import { formatTick, linearScale, nearestIndex, type Sample, splitIntoRuns } from './series.js';

const HEIGHT = 150;
// Room for the y-axis ticks on the left, the end label on the right, the time axis below.
const MARGIN = { top: 10, right: 44, bottom: 24, left: 40 };
const Y_TICKS = [0, 50, 100];

export interface TooltipRow {
  label: string;
  value: string;
}

interface LineChartProps {
  /** Names the chart for screen readers and the focus outline, e.g. "CPU". */
  title: string;
  samples: readonly Sample[];
  /** The time window shown, so an empty or partial range keeps its true width. */
  from: Date;
  to: Date;
  /** Samples further apart than this are drawn with a gap between them. */
  maxGapMs: number;
  /** Extra rows for the tooltip of sample `index`, under its main value. */
  details?: (index: number) => TooltipRow[];
}

/** Width of the element, following resizes; 0 until it is measured. */
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(entry?.contentRect.width ?? 0);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);
  return [ref, width] as const;
}

const formatPercent = (value: number) => `${value.toFixed(value < 10 ? 1 : 0)}%`;

/**
 * A single-series percentage line (0 to 100 %) with a crosshair tooltip that follows the pointer
 * or the arrow keys. One series, so no legend: the title names it, the end label gives its value.
 */
export function LineChart({ title, samples, from, to, maxGapMs, details }: LineChartProps) {
  const [containerRef, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);

  const plotRight = Math.max(width - MARGIN.right, MARGIN.left + 1);
  const x = linearScale([from.getTime(), to.getTime()], [MARGIN.left, plotRight]);
  const y = linearScale([0, 100], [HEIGHT - MARGIN.bottom, MARGIN.top]);

  const runs = useMemo(() => splitIntoRuns(samples, maxGapMs), [samples, maxGapMs]);
  // The crosshair only stops on samples with a value.
  const known = useMemo(
    () => samples.flatMap((sample, index) => (sample.value === null ? [] : [index])),
    [samples],
  );
  const knownTimes = useMemo(
    () => known.map((index) => samples[index]?.at.getTime() ?? 0),
    [known, samples],
  );
  const last = runs.at(-1)?.at(-1);
  const activeSample = active === null ? undefined : samples[active];

  const toPath = (run: readonly { at: Date; value: number }[]) =>
    run
      .map(
        (point, index) =>
          `${index === 0 ? 'M' : 'L'}${x(point.at.getTime()).toFixed(1)},${y(point.value).toFixed(1)}`,
      )
      .join('');

  const onPointerMove = (event: PointerEvent<SVGRectElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const time = linearScale(
      [MARGIN.left, plotRight],
      [from.getTime(), to.getTime()],
    )(MARGIN.left + event.clientX - bounds.left);
    const nearest = nearestIndex(knownTimes, time);
    setActive(nearest === -1 ? null : (known[nearest] ?? null));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (known.length === 0) return;
    const position = active === null ? -1 : known.indexOf(active);
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[event.key];
    if (event.key === 'Escape') {
      setActive(null);
      return;
    }
    if (step === undefined) return;
    event.preventDefault();
    const next =
      position === -1 && step === 1 ? 0 : Math.min(Math.max(position + step, 0), known.length - 1);
    setActive(known[next] ?? null);
  };

  return (
    <div
      ref={containerRef}
      className="line-chart"
      tabIndex={0}
      role="group"
      aria-label={`${title} chart. Arrow keys move through the values; the table view lists them all.`}
      onKeyDown={onKeyDown}
      onBlur={() => {
        setActive(null);
      }}
    >
      {width > 0 && (
        <svg width={width} height={HEIGHT} aria-hidden="true">
          {Y_TICKS.map((tick) => (
            <g key={tick}>
              <line className="grid" x1={MARGIN.left} x2={plotRight} y1={y(tick)} y2={y(tick)} />
              <text className="tick" x={MARGIN.left - 6} y={y(tick)} textAnchor="end" dy="0.32em">
                {tick}%
              </text>
            </g>
          ))}
          <text className="tick" x={MARGIN.left} y={HEIGHT - 6} textAnchor="start">
            {formatTick(from, to.getTime() - from.getTime())}
          </text>
          <text className="tick" x={plotRight} y={HEIGHT - 6} textAnchor="end">
            {formatTick(to, to.getTime() - from.getTime())}
          </text>
          {runs.map((run) =>
            run.length === 1 && run[0] ? (
              // A lone sample between gaps has no line to sit on: show it as a dot.
              <circle
                key={run[0].at.getTime()}
                className="series-dot"
                cx={x(run[0].at.getTime())}
                cy={y(run[0].value)}
                r={2}
              />
            ) : (
              <path key={run[0]?.at.getTime()} className="series-line" d={toPath(run)} />
            ),
          )}
          {last && (
            <text className="end-label" x={plotRight + 6} y={y(last.value)} dy="0.32em">
              {formatPercent(last.value)}
            </text>
          )}
          {activeSample?.value != null && (
            <g>
              <line
                className="crosshair"
                x1={x(activeSample.at.getTime())}
                x2={x(activeSample.at.getTime())}
                y1={MARGIN.top}
                y2={HEIGHT - MARGIN.bottom}
              />
              <circle
                className="series-marker"
                cx={x(activeSample.at.getTime())}
                cy={y(activeSample.value)}
                r={4}
              />
            </g>
          )}
          {/* The whole plot is the hit area: the reader aims at a time, not at a 2px line. */}
          <rect
            className="hit-area"
            x={MARGIN.left}
            y={MARGIN.top}
            width={plotRight - MARGIN.left}
            height={HEIGHT - MARGIN.top - MARGIN.bottom}
            onPointerMove={onPointerMove}
            onPointerLeave={() => {
              setActive(null);
            }}
          />
        </svg>
      )}
      {active !== null && activeSample?.value != null && (
        <div
          className="chart-tooltip"
          role="status"
          style={{
            left: Math.min(x(activeSample.at.getTime()) + 10, Math.max(width - 170, 0)),
          }}
        >
          <strong>{formatPercent(activeSample.value)}</strong>
          <span className="muted">
            {activeSample.at.toLocaleString(undefined, {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
          {details?.(active).map((row) => (
            <span key={row.label}>
              <strong>{row.value}</strong> <span className="muted">{row.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
