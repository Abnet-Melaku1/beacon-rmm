// Creates a tenant (if needed) and prints one enrollment token. A stand-in until admins can create
// tokens through the API. Usage: pnpm --filter api enrollment-token ["Tenant name"]
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { loadEnv } from '../src/config/env.js';
import { enrollmentTokens } from '../src/database/schema.js';
import { ENROLLMENT_TOKEN_PREFIX, generateSecret, hashSecret } from '../src/devices/secrets.js';
import { findOrCreateTenant } from './tenant.js';

const tenantName = process.argv[2] ?? 'Demo';
const token = generateSecret(ENROLLMENT_TOKEN_PREFIX);
const pool = new pg.Pool({
  connectionString: loadEnv(process.env).DATABASE_URL,
  connectionTimeoutMillis: 2_000,
});

try {
  await drizzle(pool).transaction(async (tx) => {
    await tx.insert(enrollmentTokens).values({
      tenantId: await findOrCreateTenant(tx, tenantName),
      tokenHash: hashSecret(token),
      expiresAt: sql`now() + interval '1 hour'`,
    });
  });
  process.stdout.write(`Tenant: ${tenantName}\nToken (single use, valid for 1 hour): ${token}\n`);
} finally {
  await pool.end();
}
