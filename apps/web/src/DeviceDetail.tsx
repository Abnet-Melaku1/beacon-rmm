import { METRIC_RANGES, type MetricPoint, type MetricRange } from '@beacon/shared';
import { useState } from 'react';
import { ApiError } from './api/client.js';
import { useMetricHistory } from './api/queries.js';
import { LineChart } from './charts/LineChart.js';

const RANGE_LABELS: Record<MetricRange, string> = {
  '1h': 'Last hour',
  '6h': '6 hours',
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
};

const RANGE_MS: Record<MetricRange, number> = {
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  '30d': 30 * 24 * 3_600_000,
};

const BUCKET_MS = { '1m': 60_000, '1h': 3_600_000 } as const;

const percent = (value: number | null) => (value === null ? '–' : `${value.toFixed(1)}%`);

const formatTime = (at: Date) =>
  at.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

/** Every value of the charts, for reading without a pointer or with a screen reader. */
function HistoryTable({ points }: { points: readonly MetricPoint[] }) {
  return (
    <div className="history-table">
      <table>
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">CPU (avg)</th>
            <th scope="col">CPU (peak)</th>
            <th scope="col">Memory</th>
            <th scope="col">Disk</th>
          </tr>
        </thead>
        <tbody>
          {/* Newest first: that is what a reader of the table looks for. */}
          {[...points].reverse().map((point) => (
            <tr key={point.at.getTime()}>
              <th scope="row">{formatTime(point.at)}</th>
              <td>{percent(point.cpuAvg)}</td>
              <td>{percent(point.cpuMax)}</td>
              <td>{percent(point.memoryPercent)}</td>
              <td>{percent(point.diskPercent)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DeviceDetail({
  deviceId,
  hostname,
  onBack,
}: {
  deviceId: string;
  hostname: string;
  onBack: () => void;
}) {
  const [range, setRange] = useState<MetricRange>('1h');
  const [showTable, setShowTable] = useState(false);
  const history = useMetricHistory(deviceId, range);

  const to = history.dataUpdatedAt > 0 ? new Date(history.dataUpdatedAt) : new Date();
  const from = new Date(to.getTime() - RANGE_MS[history.data?.range ?? range]);
  const points = history.data?.points ?? [];
  // A missing bucket means the device was silent; one bucket of slack absorbs timing jitter.
  const maxGapMs = 2 * BUCKET_MS[history.data?.resolution ?? '1m'];

  return (
    <section className="device-detail" aria-labelledby="device-detail-title">
      <div className="detail-header">
        <button type="button" onClick={onBack}>
          ← All devices
        </button>
        <h2 id="device-detail-title">{hostname}</h2>
      </div>

      {/* One row of controls above everything it changes. */}
      <div className="range-picker" role="group" aria-label="Time range">
        {METRIC_RANGES.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === range}
            onClick={() => {
              setRange(option);
            }}
          >
            {RANGE_LABELS[option]}
          </button>
        ))}
        <button
          type="button"
          className="table-toggle"
          aria-pressed={showTable}
          onClick={() => {
            setShowTable(!showTable);
          }}
        >
          {showTable ? 'Hide table' : 'Show table'}
        </button>
      </div>

      {history.isPending ? (
        <p className="muted">Loading history…</p>
      ) : history.isLoadingError ? (
        <p className="error" role="alert">
          {history.error instanceof ApiError
            ? history.error.detail
            : 'History could not be loaded. Retrying…'}
        </p>
      ) : (
        <div className={history.isPlaceholderData ? 'charts stale' : 'charts'}>
          {points.length === 0 && (
            <p className="muted">No data in this range. The device may not have reported yet.</p>
          )}
          {history.isRefetchError && <p className="error">Showing older data: refresh failed</p>}
          <figure className="chart-card">
            <figcaption>CPU</figcaption>
            <LineChart
              title="CPU"
              samples={points.map((point) => ({ at: point.at, value: point.cpuAvg }))}
              from={from}
              to={to}
              maxGapMs={maxGapMs}
              details={(index) => {
                const point = points[index];
                return point ? [{ label: 'peak', value: percent(point.cpuMax) }] : [];
              }}
            />
          </figure>
          <figure className="chart-card">
            <figcaption>Memory</figcaption>
            <LineChart
              title="Memory"
              samples={points.map((point) => ({ at: point.at, value: point.memoryPercent }))}
              from={from}
              to={to}
              maxGapMs={maxGapMs}
            />
          </figure>
          <figure className="chart-card">
            <figcaption>Disk</figcaption>
            <LineChart
              title="Disk"
              samples={points.map((point) => ({ at: point.at, value: point.diskPercent }))}
              from={from}
              to={to}
              maxGapMs={maxGapMs}
            />
          </figure>
          {showTable && <HistoryTable points={points} />}
        </div>
      )}
    </section>
  );
}
