// M3: every monitoring route is supervisor/admin only; the listening-phone route is admin only.
import { describe, it, expect, vi } from 'vitest';
vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: {} }));
vi.mock('../../../services/eslService.js', () => ({ eslApi: vi.fn(), eslBgapi: vi.fn(), cc: { agentList: vi.fn() } }));

const { requireSupervisor, requireAdmin } = await import('../../../middleware/auth.js');
const { default: calls } = await import('../../../routes/calls.js');
const { default: users } = await import('../../../routes/users.js');

const route = (router, method, path) => router.stack.find((l) => l.route?.path === path && l.route.methods[method]);

describe('monitoring routes are guarded', () => {
  it.each([
    ['get', '/monitor/current'], ['post', '/:callUuid/monitor'], ['put', '/:callUuid/monitor'], ['delete', '/:callUuid/monitor'],
  ])('%s %s runs requireSupervisor first', (method, path) => {
    const layer = route(calls, method, path);
    expect(layer).toBeTruthy();
    expect(layer.route.stack[0].handle).toBe(requireSupervisor);
  });

  it('PUT /users/:id/monitor-extension sits behind the admin-only router guard', () => {
    const guardIdx = users.stack.findIndex((l) => !l.route && l.handle === requireAdmin);
    const routeIdx = users.stack.findIndex((l) => l.route?.path === '/:id/monitor-extension' && l.route.methods.put);
    expect(guardIdx).toBeGreaterThanOrEqual(0);
    expect(routeIdx).toBeGreaterThan(guardIdx);
  });
});
