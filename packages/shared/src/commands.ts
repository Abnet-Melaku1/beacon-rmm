import { z } from 'zod';
import { isoDate } from './iso-date.js';

/** The interpreter that runs a script on the device. The agent refuses one its OS doesn't have. */
export const COMMAND_SHELLS = ['powershell', 'cmd', 'bash', 'sh'] as const;
export type CommandShell = (typeof COMMAND_SHELLS)[number];

export const COMMAND_LIMITS = {
  scriptMaxLength: 16_384,
  timeoutSeconds: { min: 1, max: 3_600, default: 300 },
} as const;

/**
 * Stored statuses. `pending` waits for the agent; `sent` was delivered; the last three are results
 * (slice 3.5). The database enforces the same list.
 */
export const COMMAND_STATUSES = ['pending', 'sent', 'succeeded', 'failed', 'timed_out'] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];

export const createCommandRequestSchema = z.strictObject({
  shell: z.enum(COMMAND_SHELLS),
  script: z.string().min(1).max(COMMAND_LIMITS.scriptMaxLength),
  timeoutSeconds: z
    .int()
    .min(COMMAND_LIMITS.timeoutSeconds.min)
    .max(COMMAND_LIMITS.timeoutSeconds.max)
    .default(COMMAND_LIMITS.timeoutSeconds.default),
});
export type CreateCommandRequest = z.infer<typeof createCommandRequestSchema>;

/**
 * The optional `Idempotency-Key` header of a create request: a retry with the same key returns
 * the command created the first time instead of running the script twice.
 */
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
export const idempotencyKeySchema = z.uuid();

export const commandSchema = z.object({
  id: z.uuid(),
  deviceId: z.uuid(),
  shell: z.enum(COMMAND_SHELLS),
  script: z.string(),
  timeoutSeconds: z.int(),
  /** `expired`: never delivered before `expiresAt`, so it will never run. Not stored: derived. */
  status: z.enum([...COMMAND_STATUSES, 'expired']),
  /** Email of the user who issued it. */
  requestedBy: z.string(),
  createdAt: isoDate,
  expiresAt: isoDate,
});
export type CommandResponse = z.input<typeof commandSchema>;
export type Command = z.output<typeof commandSchema>;

export const commandListSchema = z.object({
  commands: z.array(commandSchema),
  truncated: z.boolean(),
});
export type CommandListResponse = z.input<typeof commandListSchema>;

/** Every privileged action. Adding one needs a migration: the database checks this list. */
export const AUDIT_ACTIONS = ['command.created', 'alert_rule.changed'] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const auditEntrySchema = z.object({
  id: z.uuid(),
  action: z.enum(AUDIT_ACTIONS),
  /** Email of the user who acted; null for the system. */
  actor: z.string().nullable(),
  targetId: z.uuid(),
  /** What was done, as it was at that moment: the audit log doesn't change when the target does. */
  details: z.record(z.string(), z.unknown()),
  at: isoDate,
});
export type AuditEntryResponse = z.input<typeof auditEntrySchema>;

export const auditLogSchema = z.object({
  entries: z.array(auditEntrySchema),
  truncated: z.boolean(),
});
export type AuditLogResponse = z.input<typeof auditLogSchema>;
