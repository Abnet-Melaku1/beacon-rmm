import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { tenants } from '../src/database/schema.js';

type Transaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

/** Returns the id of the oldest tenant with this name, creating the tenant if there is none. */
export async function findOrCreateTenant(tx: Transaction, name: string): Promise<string> {
  const [existing] = await tx
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.name, name))
    .orderBy(tenants.id)
    .limit(1);
  if (existing) return existing.id;

  const [created] = await tx.insert(tenants).values({ name }).returning({ id: tenants.id });
  if (created === undefined) throw new Error('Could not create the tenant');
  return created.id;
}
