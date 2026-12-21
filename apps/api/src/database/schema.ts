import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

// UUIDv7 is time-ordered, so new rows land at the end of the index instead of all over it.
const uuidv7PrimaryKey = () =>
  uuid()
    .primaryKey()
    .default(sql`uuidv7()`);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable(
  'tenants',
  {
    id: uuidv7PrimaryKey(),
    name: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [check('tenants_name_length', sql`char_length(${table.name}) BETWEEN 1 AND 200`)],
);

export const devices = pgTable(
  'devices',
  {
    id: uuidv7PrimaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    // Not unique: cloned machines and default names make duplicate hostnames normal.
    hostname: text().notNull(),
    os: text({ enum: ['windows', 'linux', 'darwin'] }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    // Lets child tables reference (tenant_id, id), so a row can't mix one tenant with another's
    // device. Also serves "list a tenant's devices", newest last.
    unique('devices_tenant_id_id_unique').on(table.tenantId, table.id),
    // RFC 1035 limits a full host name to 253 characters.
    check('devices_hostname_length', sql`char_length(${table.hostname}) BETWEEN 1 AND 253`),
    check('devices_os_supported', sql`${table.os} IN ('windows', 'linux', 'darwin')`),
  ],
);

// A JS number is exact up to 2^53 bytes (8 PiB), far above any single machine's memory or disk.
const byteCount = (name: string) => bigint(name, { mode: 'number' }).notNull();

/** A TimescaleDB hypertable; see the create_metrics_hypertable migration. */
export const metrics = pgTable(
  'metrics',
  {
    tenantId: uuid('tenant_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    // Server clock, set once when the API accepts the heartbeat. Agent clocks can't be trusted.
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    cpuPercent: real('cpu_percent').notNull(),
    memoryUsedBytes: byteCount('memory_used_bytes'),
    memoryTotalBytes: byteCount('memory_total_bytes'),
    diskUsedBytes: byteCount('disk_used_bytes'),
    diskTotalBytes: byteCount('disk_total_bytes'),
  },
  (table) => [
    // Makes queue redelivery harmless: the same heartbeat can't be stored twice.
    primaryKey({ name: 'metrics_pkey', columns: [table.deviceId, table.receivedAt] }),
    foreignKey({
      name: 'metrics_tenant_device_fk',
      columns: [table.tenantId, table.deviceId],
      foreignColumns: [devices.tenantId, devices.id],
    }),
    check('metrics_cpu_range', sql`${table.cpuPercent} BETWEEN 0 AND 100`),
    check(
      'metrics_memory_range',
      sql`${table.memoryUsedBytes} BETWEEN 0 AND ${table.memoryTotalBytes}`,
    ),
    check('metrics_disk_range', sql`${table.diskUsedBytes} BETWEEN 0 AND ${table.diskTotalBytes}`),
  ],
);
