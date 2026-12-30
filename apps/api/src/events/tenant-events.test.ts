import { Logger } from '@nestjs/common';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { RedisService } from '../redis/redis.service.js';
import { TenantEventPublisher } from './tenant-events.js';

describe('TenantEventPublisher', () => {
  beforeAll(() => {
    Logger.overrideLogger(false);
  });

  it('publishes once per tenant, however many changes it had', async () => {
    const publish = vi.fn<RedisService['publish']>(() => Promise.resolve(1));
    const publisher = new TenantEventPublisher({ publish } as unknown as RedisService);

    await publisher.publish(['a', 'b', 'a', 'a'], 'devices.changed');

    expect(publish.mock.calls).toEqual([
      ['tenant-events:a', '{"type":"devices.changed"}'],
      ['tenant-events:b', '{"type":"devices.changed"}'],
    ]);
  });

  it('does not throw when Redis fails, and still tries the other tenants', async () => {
    const publish = vi.fn<RedisService['publish']>((channel) =>
      channel.endsWith(':a') ? Promise.reject(new Error('down')) : Promise.resolve(1),
    );
    const publisher = new TenantEventPublisher({ publish } as unknown as RedisService);

    await expect(publisher.publish(['a', 'b'], 'alerts.changed')).resolves.toBeUndefined();
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('publishes nothing when nothing changed', async () => {
    const publish = vi.fn<RedisService['publish']>(() => Promise.resolve(1));
    await new TenantEventPublisher({ publish } as unknown as RedisService).publish(
      [],
      'alerts.changed',
    );
    expect(publish).not.toHaveBeenCalled();
  });
});
