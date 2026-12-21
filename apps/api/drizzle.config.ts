import { defineConfig } from 'drizzle-kit';

const url = process.env['DATABASE_URL'];

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/database/schema.ts',
  out: './migrations',
  // Only `migrate` connects to a database; `generate` works without one.
  ...(url === undefined ? {} : { dbCredentials: { url } }),
});
