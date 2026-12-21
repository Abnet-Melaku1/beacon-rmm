import { z } from 'zod';

const usageSchema = z
  .object({ usedBytes: z.int().min(0), totalBytes: z.int().min(0) })
  .refine(({ usedBytes, totalBytes }) => usedBytes <= totalBytes, {
    path: ['usedBytes'],
    error: 'Must not be greater than totalBytes',
  });

// Same limits as the CHECK constraints on the metrics table: one invalid row accepted here would
// make the worker's whole batch insert fail later.
export const heartbeatSchema = z.object({
  cpuPercent: z.number().min(0).max(100),
  memory: usageSchema,
  disk: usageSchema,
});

export type Heartbeat = z.infer<typeof heartbeatSchema>;
