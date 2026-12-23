import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service.js';
import { type UserRole, users } from '../database/schema.js';

export interface UserProfile {
  readonly id: string;
  readonly tenantId: string;
  readonly email: string;
  readonly role: UserRole;
}

@Injectable()
export class UsersRepository {
  constructor(private readonly database: DatabaseService) {}

  // Scoped by tenant as well as id, so a token can only ever read its own tenant's rows.
  async findProfile(tenantId: string, userId: string): Promise<UserProfile | undefined> {
    const [user] = await this.database.db
      .select({ id: users.id, tenantId: users.tenantId, email: users.email, role: users.role })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)));
    return user;
  }
}
