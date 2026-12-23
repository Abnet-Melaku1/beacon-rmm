import { z } from 'zod';

/** From most to least privileged; each role can do everything the roles after it can. */
export const USER_ROLES = ['owner', 'admin', 'technician', 'viewer'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const loginRequestSchema = z.object({
  email: z.string().trim().toLowerCase().max(254),
  // Capped so nobody can make the server hash megabytes; far above any real password.
  password: z.string().min(1).max(1024),
});
export type LoginRequest = z.input<typeof loginRequestSchema>;

export const loginResponseSchema = z.object({
  accessToken: z.string().min(1),
  tokenType: z.literal('Bearer'),
  expiresIn: z.number().int().positive(),
});
export type LoginResponse = z.infer<typeof loginResponseSchema>;

export const userProfileSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  email: z.string(),
  role: z.enum(USER_ROLES),
});
export type UserProfile = z.infer<typeof userProfileSchema>;
