import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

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
