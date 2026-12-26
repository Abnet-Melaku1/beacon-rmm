import type { UserProfile } from '@beacon/shared';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service.js';
import { users } from '../database/schema.js';

@Injectable()
export class UsersRepository {
  constructor(private readonly database: DatabaseService) {}

  // Runs as the tenant, so a token whose user id belongs to another tenant finds nothing.
  async findProfile(tenantId: string, userId: string): Promise<UserProfile | undefined> {
    const [user] = await this.database.withTenant(tenantId, (tx) =>
      tx
        .select({ id: users.id, tenantId: users.tenantId, email: users.email, role: users.role })
        .from(users)
        .where(eq(users.id, userId)),
    );
    return user;
  }
}
