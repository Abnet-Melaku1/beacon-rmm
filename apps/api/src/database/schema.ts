import {
  ALERT_RULE_KINDS,
  ALERT_RULE_THRESHOLDS,
  ALERT_STATUSES,
  AUDIT_ACTIONS,
  COMMAND_LIMITS,
  COMMAND_SHELLS,
  COMMAND_STATUSES,
  DEVICE_OPERATING_SYSTEMS,
  USER_ROLES,
} from '@beacon/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// Defined in the shared package, so the dashboard uses the same lists; re-exported for the API.
export {
  ALERT_RULE_KINDS,
  DEVICE_OPERATING_SYSTEMS,
  USER_ROLES,
  type UserRole,
} from '@beacon/shared';

// UUIDv7 is time-ordered, so new rows land at the end of the index instead of all over it.
const uuidv7PrimaryKey = () =>
  uuid()
    .primaryKey()
    .default(sql`uuidv7()`);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

// SHA-256 in hex. The CHECK also stops a raw secret from being stored here by mistake.
const secretHash = (name: string) => text(name).notNull().unique();
const isSha256Hex = (column: AnyPgColumn) => sql`${column} ~ '^[0-9a-f]{64}$'`;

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
    os: text({ enum: DEVICE_OPERATING_SYSTEMS }).notNull(),
    credentialHash: secretHash('credential_hash'),
    createdAt: createdAt(),
  },
  (table) => [
    // Lets child tables reference (tenant_id, id), so a row can't mix one tenant with another's
    // device. Also serves "list a tenant's devices", newest last.
    unique('devices_tenant_id_id_unique').on(table.tenantId, table.id),
    // RFC 1035 limits a full host name to 253 characters.
    check('devices_hostname_length', sql`char_length(${table.hostname}) BETWEEN 1 AND 253`),
    check('devices_credential_hash_format', isSha256Hex(table.credentialHash)),
    check('devices_os_supported', sql`${table.os} IN ('windows', 'linux', 'darwin')`),
  ],
);

/** Single-use secrets that let a new device join a tenant. */
export const enrollmentTokens = pgTable(
  'enrollment_tokens',
  {
    id: uuidv7PrimaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    tokenHash: secretHash('token_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [check('enrollment_tokens_token_hash_format', isSha256Hex(table.tokenHash))],
);

export const users = pgTable(
  'users',
  {
    id: uuidv7PrimaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    // Unique across tenants, so login needs only an email. Stored lowercased, see the CHECK.
    email: text('email').notNull().unique(),
    // PHC string, e.g. $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>
    passwordHash: text('password_hash').notNull(),
    role: text('role', { enum: USER_ROLES }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    // Target of foreign keys that record who did something, so the user is of the same tenant.
    unique('users_tenant_id_id_unique').on(table.tenantId, table.id),
    check('users_email_lowercase', sql`${table.email} = lower(${table.email})`),
    check('users_email_length', sql`char_length(${table.email}) BETWEEN 3 AND 254`),
    check('users_password_hash_format', sql`${table.passwordHash} LIKE '$argon2id$%'`),
    check('users_role_known', sql`${table.role} IN ('owner', 'admin', 'technician', 'viewer')`),
  ],
);

/**
 * Each login starts a family; every refresh uses up one token and adds the next. A used token
 * presented again means someone kept a copy, so the whole family is revoked.
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuidv7PrimaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').notNull(),
    tokenHash: secretHash('token_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    check('refresh_tokens_token_hash_format', isSha256Hex(table.tokenHash)),
    // Revoking a family looks tokens up by family.
    index('refresh_tokens_family_id_idx').on(table.familyId),
  ],
);

// A JS number is exact up to 2^53 bytes (8 PiB), far above any single machine's memory or disk.
const byteCount = (name: string) => bigint(name, { mode: 'number' }).notNull();

const metricColumns = () => ({
  tenantId: uuid('tenant_id').notNull(),
  deviceId: uuid('device_id').notNull(),
  // Server clock, set once when the API accepts the heartbeat. Agent clocks can't be trusted.
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  cpuPercent: real('cpu_percent').notNull(),
  memoryUsedBytes: byteCount('memory_used_bytes'),
  memoryTotalBytes: byteCount('memory_total_bytes'),
  diskUsedBytes: byteCount('disk_used_bytes'),
  diskTotalBytes: byteCount('disk_total_bytes'),
});

/**
 * A TimescaleDB hypertable; see the create_metrics_hypertable migration. Only the system role may
 * use it: the app reads through `tenantMetrics` (see the add_metric_rollups_and_retention migration).
 */
export const metrics = pgTable('metrics', metricColumns(), (table) => [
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
]);

const { device_offline: offlineLimits, disk_usage: diskLimits } = ALERT_RULE_THRESHOLDS;

/** At most one rule of each kind per tenant; a missing row means "no alerts of that kind". */
export const alertRules = pgTable(
  'alert_rules',
  {
    id: uuidv7PrimaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    kind: text({ enum: ALERT_RULE_KINDS }).notNull(),
    // Seconds of silence for device_offline, percent of disk used for disk_usage.
    threshold: integer().notNull(),
    enabled: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('alert_rules_tenant_id_kind_unique').on(table.tenantId, table.kind),
    // Target of the alerts foreign key, so an alert can't point at another tenant's rule.
    unique('alert_rules_tenant_id_id_unique').on(table.tenantId, table.id),
    check('alert_rules_kind_known', sql`${table.kind} IN ('device_offline', 'disk_usage')`),
    check(
      'alert_rules_threshold_range',
      sql`(${table.kind} = 'device_offline' AND ${table.threshold} BETWEEN ${sql.raw(String(offlineLimits.min))} AND ${sql.raw(String(offlineLimits.max))})
        OR (${table.kind} = 'disk_usage' AND ${table.threshold} BETWEEN ${sql.raw(String(diskLimits.min))} AND ${sql.raw(String(diskLimits.max))})`,
    ),
  ],
);

export const alerts = pgTable(
  'alerts',
  {
    id: uuidv7PrimaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    ruleId: uuid('rule_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    status: text({ enum: ALERT_STATUSES }).notNull().default('open'),
    // What was measured when the alert opened: percent of disk used, or seconds of silence.
    observedValue: real('observed_value').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    acknowledgedBy: uuid('acknowledged_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    // Null when the worker resolved it because the condition cleared.
    resolvedBy: uuid('resolved_by'),
  },
  (table) => [
    foreignKey({
      name: 'alerts_tenant_rule_fk',
      columns: [table.tenantId, table.ruleId],
      foreignColumns: [alertRules.tenantId, alertRules.id],
    }),
    foreignKey({
      name: 'alerts_tenant_device_fk',
      columns: [table.tenantId, table.deviceId],
      foreignColumns: [devices.tenantId, devices.id],
    }),
    foreignKey({
      name: 'alerts_tenant_acknowledged_by_fk',
      columns: [table.tenantId, table.acknowledgedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'alerts_tenant_resolved_by_fk',
      columns: [table.tenantId, table.resolvedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    // The alert list: a tenant's alerts, newest first.
    index('alerts_tenant_id_opened_at_idx').on(table.tenantId, table.openedAt),
    // One active alert per rule and device: evaluating again, or in two workers at once, can't
    // open a duplicate. A resolved alert leaves room for the next one.
    uniqueIndex('alerts_one_active_per_rule_device')
      .on(table.ruleId, table.deviceId)
      .where(sql`${table.status} <> 'resolved'`),
    check('alerts_status_known', sql`${table.status} IN ('open', 'acknowledged', 'resolved')`),
    check(
      'alerts_resolved_at_matches_status',
      sql`(${table.status} = 'resolved') = (${table.resolvedAt} IS NOT NULL)`,
    ),
    // Open = never acknowledged; acknowledged = has an acknowledge time. A resolved alert may have
    // been acknowledged first, or not.
    check(
      'alerts_acknowledged_at_matches_status',
      sql`CASE ${table.status}
        WHEN 'open' THEN ${table.acknowledgedAt} IS NULL
        WHEN 'acknowledged' THEN ${table.acknowledgedAt} IS NOT NULL
        ELSE true
      END`,
    ),
    check(
      'alerts_acknowledged_by_with_time',
      sql`(${table.acknowledgedAt} IS NULL) = (${table.acknowledgedBy} IS NULL)`,
    ),
    check(
      'alerts_resolved_by_only_when_resolved',
      sql`${table.resolvedBy} IS NULL OR ${table.status} = 'resolved'`,
    ),
  ],
);

const { timeoutSeconds: timeoutLimits, scriptMaxLength } = COMMAND_LIMITS;
const quotedList = (values: readonly string[]) =>
  sql.raw(values.map((value) => `'${value}'`).join(', '));

/** A script to run on one device. Written with its audit entry, in the same transaction. */
export const commands = pgTable(
  'commands',
  {
    id: uuidv7PrimaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    deviceId: uuid('device_id').notNull(),
    requestedBy: uuid('requested_by').notNull(),
    shell: text({ enum: COMMAND_SHELLS }).notNull(),
    script: text().notNull(),
    timeoutSeconds: integer('timeout_seconds').notNull(),
    status: text({ enum: COMMAND_STATUSES }).notNull().default('pending'),
    // Chosen by the client; a retry with the same key finds this command instead of making another.
    idempotencyKey: uuid('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    // Not delivered by then: never delivered. An agent back after a day must not run old orders.
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    // The exact bytes that were signed, the signature and the key that made it: sent to the agent
    // as stored. Null only for commands created before signing existed; those are never sent.
    signedPayload: text('signed_payload'),
    signature: text(),
    signingKeyId: text('signing_key_id'),
    // First handed to the agent's socket. Delivery is at least once: the agent drops repeats.
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'commands_tenant_device_fk',
      columns: [table.tenantId, table.deviceId],
      foreignColumns: [devices.tenantId, devices.id],
    }),
    foreignKey({
      name: 'commands_tenant_requested_by_fk',
      columns: [table.tenantId, table.requestedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    // A device's command history, newest first.
    index('commands_tenant_device_created_at_idx').on(
      table.tenantId,
      table.deviceId,
      table.createdAt,
    ),
    // Finding what to deliver: small, since commands leave `pending` within seconds.
    index('commands_pending_device_idx')
      .on(table.deviceId)
      .where(sql`${table.status} = 'pending'`),
    uniqueIndex('commands_tenant_idempotency_key_unique')
      .on(table.tenantId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    check('commands_shell_known', sql`${table.shell} IN (${quotedList(COMMAND_SHELLS)})`),
    check('commands_status_known', sql`${table.status} IN (${quotedList(COMMAND_STATUSES)})`),
    check(
      'commands_script_length',
      sql`char_length(${table.script}) BETWEEN 1 AND ${sql.raw(String(scriptMaxLength))}`,
    ),
    check(
      'commands_timeout_range',
      sql`${table.timeoutSeconds} BETWEEN ${sql.raw(String(timeoutLimits.min))} AND ${sql.raw(String(timeoutLimits.max))}`,
    ),
    check('commands_expires_after_creation', sql`${table.expiresAt} > ${table.createdAt}`),
    check(
      'commands_signature_complete',
      sql`(${table.signedPayload} IS NULL) = (${table.signature} IS NULL)
        AND (${table.signature} IS NULL) = (${table.signingKeyId} IS NULL)`,
    ),
    check(
      'commands_sent_only_when_signed',
      sql`${table.sentAt} IS NULL OR ${table.signature} IS NOT NULL`,
    ),
  ],
);

/**
 * Who did what, when. Append-only: the app's roles may only INSERT and SELECT, and a trigger
 * refuses UPDATE, DELETE and TRUNCATE from everyone (see the add_commands_and_audit_log migration).
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuidv7PrimaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    action: text({ enum: AUDIT_ACTIONS }).notNull(),
    // Null when the system acted. No foreign key: an entry must outlive the user who made it.
    actorUserId: uuid('actor_user_id'),
    targetId: uuid('target_id').notNull(),
    details: jsonb().$type<Record<string, unknown>>().notNull(),
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    index('audit_log_tenant_id_at_idx').on(table.tenantId, table.at),
    check('audit_log_action_known', sql`${table.action} IN (${quotedList(AUDIT_ACTIONS)})`),
  ],
);

// The views below are created by hand in add_metric_rollups_and_retention; `.existing()` tells
// drizzle-kit not to manage them. Each shows only the current tenant's rows (current_tenant_id()).

/** Raw metrics of the current tenant. */
export const tenantMetrics = pgView('tenant_metrics', metricColumns()).existing();

const rollupColumns = () => ({
  tenantId: uuid('tenant_id').notNull(),
  deviceId: uuid('device_id').notNull(),
  bucket: timestamp('bucket', { withTimezone: true }).notNull(),
  cpuAvg: doublePrecision('cpu_avg').notNull(),
  cpuMax: doublePrecision('cpu_max').notNull(),
  memoryUsedAvg: doublePrecision('memory_used_avg').notNull(),
  memoryTotalMax: byteCount('memory_total_max'),
  diskUsedAvg: doublePrecision('disk_used_avg').notNull(),
  diskTotalMax: byteCount('disk_total_max'),
  samples: bigint('samples', { mode: 'number' }).notNull(),
});

/** One row per device and minute (continuous aggregate metrics_1m), current tenant only. */
export const tenantMetrics1m = pgView('tenant_metrics_1m', rollupColumns()).existing();

/** One row per device and hour (continuous aggregate metrics_1h), current tenant only. */
export const tenantMetrics1h = pgView('tenant_metrics_1h', rollupColumns()).existing();
