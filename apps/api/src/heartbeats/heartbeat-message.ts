import { z } from 'zod';
import { heartbeatSchema } from './heartbeat.schema.js';

export const HEARTBEAT_STREAM = 'heartbeats';
/** Each stream entry has one field holding the JSON message. */
export const HEARTBEAT_MESSAGE_FIELD = 'data';

/**
 * The contract between the API (writer) and the ingestion worker (reader). The worker validates
 * it again: a queue is a boundary too, and an older API version may still be writing.
 */
export const heartbeatMessageSchema = heartbeatSchema.extend({
  tenantId: z.uuid(),
  deviceId: z.uuid(),
  /** Set once by the API: redelivery must keep the same time, or the metric is stored twice. */
  receivedAt: z.iso.datetime(),
});

export type HeartbeatMessage = z.infer<typeof heartbeatMessageSchema>;
