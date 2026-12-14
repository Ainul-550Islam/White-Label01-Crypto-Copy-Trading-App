// # Why a spec for one method: `markRead` used to throw a bare `Error('Notification not found: …')`, which the
// # exception filter turned into a **500**. That is the worst of both worlds - the caller is told the server
// # broke, and a foreign identifier becomes indistinguishable from a broken deployment. The tenant-isolation
// # matrix caught it by demanding a 403/404 from a foreign id; this spec pins the status so it cannot regress
// # the next time someone tidies the service.

import { NotFoundException } from '@nestjs/common';

import { InAppNotificationService } from './in-app-notification.service';
import type { PrismaService } from '../../../infrastructure/prisma/prisma.service';

/** The three Prisma calls `markRead` and `markAllRead` make, and nothing else. */
function prismaStub(overrides: {
  findFirst?: (args: unknown) => Promise<unknown>;
  update?: (args: unknown) => Promise<unknown>;
  updateMany?: (args: unknown) => Promise<unknown>;
}): PrismaService {
  return {
    notification: {
      findFirst: overrides.findFirst ?? (async () => null),
      update: overrides.update ?? (async () => ({})),
      updateMany: overrides.updateMany ?? (async () => ({ count: 0 })),
    },
  } as unknown as PrismaService;
}

describe('InAppNotificationService.markRead', () => {
  it('refuses a notification that is not the caller\u2019s with 404, not 500', async () => {
    const service = new InAppNotificationService(prismaStub({ findFirst: async () => null }));

    await expect(service.markRead('tenant-1', 'user-1', '00000000-0000-4000-8000-000000000000')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('answers 404 without echoing the identifier back', async () => {
    const service = new InAppNotificationService(prismaStub({ findFirst: async () => null }));

    await expect(service.markRead('tenant-1', 'user-1', 'secret-looking-id')).rejects.toMatchObject({
      message: 'Notification not found',
    });
  });

  it('marks a notification that does belong to the caller', async () => {
    const updates: unknown[] = [];
    const service = new InAppNotificationService(
      prismaStub({
        findFirst: async () => ({ id: 'notification-1' }),
        update: async (args) => {
          updates.push(args);
          return { id: 'notification-1', readAt: new Date() };
        },
      }),
    );

    const result = await service.markRead('tenant-1', 'user-1', 'notification-1');

    expect(result).toMatchObject({ id: 'notification-1' });
    // The lookup is scoped to the caller on both axes: a row belonging to another tenant or another user is
    // never found, which is what makes the 404 above the correct answer rather than a lie.
    expect(updates).toHaveLength(1);
  });

  it('scopes the lookup by tenant and user, not by id alone', async () => {
    const lookups: unknown[] = [];
    const service = new InAppNotificationService(
      prismaStub({
        findFirst: async (args) => {
          lookups.push(args);
          return null;
        },
      }),
    );

    await expect(service.markRead('tenant-1', 'user-1', 'notification-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(lookups).toEqual([
      { where: { id: 'notification-1', tenantId: 'tenant-1', userId: 'user-1' }, select: { id: true } },
    ]);
  });
});

describe('InAppNotificationService.markAllRead', () => {
  it('reports how many rows it changed, scoped to the caller', async () => {
    const filters: unknown[] = [];
    const service = new InAppNotificationService(
      prismaStub({
        updateMany: async (args) => {
          filters.push(args);
          return { count: 3 };
        },
      }),
    );

    const result = await service.markAllRead('tenant-1', 'user-1');

    expect(result).toEqual({ updated: 3 });
    expect(filters).toHaveLength(1);
  });
});
