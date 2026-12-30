import type { DeviceSummary, UserProfile } from '@beacon/shared';
import { useEffect, useState } from 'react';
import { ApiError } from './api/client.js';
import type { LiveStatus } from './api/live-updates.js';
import { useDevices, useLiveUpdates, useLogout } from './api/queries.js';
import { DeviceDetail } from './DeviceDetail.js';
import { formatAgo, formatBytes, percentOf } from './format.js';

/** The current time, updated every few seconds, so "12 s ago" keeps counting between fetches. */
function useNow(intervalMs: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
    }, intervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}

function Usage({ percent, label }: { percent: number; label: string }) {
  const level = percent >= 90 ? 'high' : percent >= 75 ? 'raised' : 'normal';
  return (
    <div className="usage" title={label}>
      <div className="usage-bar">
        <div className={`usage-fill ${level}`} style={{ width: `${String(percent)}%` }} />
      </div>
      <span>{label}</span>
    </div>
  );
}

type SelectDevice = (device: DeviceSummary) => void;

function DeviceRow({
  device,
  now,
  onSelect,
}: {
  device: DeviceSummary;
  now: Date;
  onSelect: SelectDevice;
}) {
  const metrics = device.latestMetrics;
  return (
    <tr>
      <th scope="row">
        <button
          type="button"
          className="link"
          onClick={() => {
            onSelect(device);
          }}
        >
          {device.hostname}
        </button>
      </th>
      <td>
        {/* Text as well as color, so the status is readable without telling colors apart. */}
        <span className={`status ${device.isOnline ? 'online' : 'offline'}`}>
          {device.isOnline ? 'Online' : 'Offline'}
        </span>
      </td>
      <td>{device.lastSeenAt ? formatAgo(device.lastSeenAt, now) : 'Never'}</td>
      <td>{device.os}</td>
      {metrics ? (
        <>
          <td>
            <Usage
              percent={Math.round(metrics.cpuPercent)}
              label={`${metrics.cpuPercent.toFixed(0)}%`}
            />
          </td>
          <td>
            <Usage
              percent={percentOf(metrics.memoryUsedBytes, metrics.memoryTotalBytes)}
              label={`${formatBytes(metrics.memoryUsedBytes)} / ${formatBytes(metrics.memoryTotalBytes)}`}
            />
          </td>
          <td>
            <Usage
              percent={percentOf(metrics.diskUsedBytes, metrics.diskTotalBytes)}
              label={`${formatBytes(metrics.diskUsedBytes)} / ${formatBytes(metrics.diskTotalBytes)}`}
            />
          </td>
        </>
      ) : (
        <td colSpan={3} className="muted">
          No metrics yet
        </td>
      )}
    </tr>
  );
}

function DeviceTable({ isLive, onSelect }: { isLive: boolean; onSelect: SelectDevice }) {
  const devices = useDevices(isLive);
  const now = useNow(5000);

  if (devices.isPending) return <p className="muted">Loading devices…</p>;
  // Only when nothing has loaded yet. A failed refetch keeps the last data, shown with a warning.
  if (devices.isLoadingError) {
    return (
      <p className="error" role="alert">
        {devices.error instanceof ApiError
          ? devices.error.detail
          : 'Devices could not be loaded. Retrying…'}
      </p>
    );
  }

  const list = devices.data.devices;
  const online = list.filter((device) => device.isOnline).length;
  if (list.length === 0) {
    return <p className="muted">No devices yet. Enroll one with the agent to see it here.</p>;
  }

  return (
    <>
      <p className="summary">
        <strong>{online}</strong> of {list.length} online
        {devices.isRefetchError && (
          <span className="error"> · Showing older data: refresh failed</span>
        )}
      </p>
      <table>
        <thead>
          <tr>
            <th scope="col">Device</th>
            <th scope="col">Status</th>
            <th scope="col">Last seen</th>
            <th scope="col">OS</th>
            <th scope="col">CPU</th>
            <th scope="col">Memory</th>
            <th scope="col">Disk</th>
          </tr>
        </thead>
        <tbody>
          {list.map((device) => (
            <DeviceRow key={device.id} device={device} now={now} onSelect={onSelect} />
          ))}
        </tbody>
      </table>
      {devices.data.truncated && <p className="muted">Showing the first {list.length} devices.</p>}
    </>
  );
}

const LIVE_LABELS: Record<LiveStatus, string> = {
  connecting: 'Connecting…',
  live: 'Live',
  offline: 'Reconnecting…',
};

export function DevicesPage({ user }: { user: UserProfile }) {
  const logout = useLogout();
  const live = useLiveUpdates();
  const [selected, setSelected] = useState<DeviceSummary | null>(null);
  return (
    <main className="page">
      <header className="topbar">
        <h1>Devices</h1>
        <div className="account">
          <span className={`live-status ${live}`} role="status">
            {LIVE_LABELS[live]}
          </span>
          <span>
            {user.email} <span className="muted">({user.role})</span>
          </span>
          <button
            type="button"
            onClick={() => {
              logout.mutate();
            }}
            disabled={logout.isPending}
          >
            Log out
          </button>
        </div>
      </header>
      {selected === null ? (
        <DeviceTable isLive={live === 'live'} onSelect={setSelected} />
      ) : (
        <DeviceDetail
          deviceId={selected.id}
          hostname={selected.hostname}
          onBack={() => {
            setSelected(null);
          }}
        />
      )}
    </main>
  );
}
