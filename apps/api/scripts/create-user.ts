// Creates a user with a generated password and prints the password once. A stand-in until owners
// can invite users through the API.
// Usage: pnpm --filter api create-user <email> [owner|admin|technician|viewer] ["Tenant name"]
import { randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';
import { hashPassword } from '../src/auth/password.js';
import { loadEnv } from '../src/config/env.js';
import { USER_ROLES, users } from '../src/database/schema.js';
import { findOrCreateTenant } from './tenant.js';

const args = z
  .tuple([
    z.email().toLowerCase(),
    z.enum(USER_ROLES).default('owner'),
    z.string().min(1).default('Demo'),
  ])
  .safeParse(process.argv.slice(2));
if (!args.success) {
  process.stderr.write(
    'Usage: create-user <email> [owner|admin|technician|viewer] ["Tenant name"]\n',
  );
  process.exit(1);
}
const [email, role, tenantName] = args.data;

// 144 random bits; typed once by a person, then changed when password changes exist.
const password = randomBytes(18).toString('base64url');
const pool = new pg.Pool({
  connectionString: loadEnv(process.env).DATABASE_URL,
  connectionTimeoutMillis: 2_000,
});

try {
  const passwordHash = await hashPassword(password);
  await drizzle(pool).transaction(async (tx) => {
    const tenantId = await findOrCreateTenant(tx, tenantName);
    await tx.insert(users).values({ tenantId, email, passwordHash, role });
  });
  process.stdout.write(
    `Tenant: ${tenantName}\nUser: ${email} (${role})\nPassword (shown once): ${password}\n`,
  );
} catch (error) {
  // drizzle wraps the driver's error; 23505 is a unique violation, here on the email.
  if (
    error instanceof Error &&
    error.cause instanceof pg.DatabaseError &&
    error.cause.code === '23505'
  ) {
    process.stderr.write(`A user with the email ${email} already exists\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
} finally {
  await pool.end();
}
