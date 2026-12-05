// M3: admin sets / clears a supervisor's "phone for listening".
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
vi.mock('../../../db/pool.js', () => ({ query: (...a) => mockQuery(...a) }));
vi.mock('bcryptjs', () => ({ default: { hash: vi.fn() } }));

const { setMonitorExtension } = await import('../../../controllers/usersController.js');

const res = () => { const r = {}; r.status = vi.fn(() => r); r.json = vi.fn(() => r); return r; };
const req = (id, body) => ({ params: { id: String(id) }, body, user: { id: 1, username: 'admin', role: 'admin' } });

describe('setMonitorExtension', () => {
  beforeEach(() => mockQuery.mockReset());

  it('sets the extension, returns the user without the helper column, and logs old → new', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 2, username: 'sara', role: 'supervisor', monitor_extension: '2001', previous_monitor_extension: null }] })
      .mockResolvedValueOnce({ rows: [] });
    const r = res();
    await setMonitorExtension(req(2, { extension: ' 2001 ' }), r);
    expect(mockQuery.mock.calls[0][0]).toMatch(/UPDATE users SET monitor_extension=\$1, monitor_gateway=\$2 WHERE id=\$3/);
    expect(mockQuery.mock.calls[0][1]).toEqual(['2001', null, 2]);
    expect(r.json).toHaveBeenCalledWith({ id: 2, username: 'sara', role: 'supervisor', monitor_extension: '2001' });
    const audit = mockQuery.mock.calls[1];
    expect(audit[0]).toMatch(/INSERT INTO audit_log/i);
    expect(JSON.stringify(audit[1])).toContain('USER_MONITOR_EXTENSION_SET');
  });

  it('clears with null or an empty string', async () => {
    for (const extension of [null, '']) {
      mockQuery.mockReset();
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 2, username: 'sara', monitor_extension: null, previous_monitor_extension: '2001' }] })
        .mockResolvedValueOnce({ rows: [] });
      await setMonitorExtension(req(2, { extension, gateway: 'avaya_gw' }), res());   // clearing also clears the gateway
      expect(mockQuery.mock.calls[0][1]).toEqual([null, null, 2]);
    }
  });

  it('400 for anything that is not 2–15 digits (no DB call)', async () => {
    for (const extension of ['1', 'abc', '2001; reloadxml', '1234567890123456', '20 01']) {
      const r = res();
      await setMonitorExtension(req(2, { extension }), r);
      expect(r.status).toHaveBeenCalledWith(400);
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('phone on another phone system: gateway + number (digits or +E.164), logged with the gateway', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 2, username: 'sara', monitor_extension: '5001', monitor_gateway: 'avaya_gw',
        previous_monitor_extension: '2001', previous_monitor_gateway: null }] })
      .mockResolvedValueOnce({ rows: [] });
    const r = res();
    await setMonitorExtension(req(2, { extension: '5001', gateway: ' avaya_gw ' }), r);
    expect(mockQuery.mock.calls[0][1]).toEqual(['5001', 'avaya_gw', 2]);
    expect(r.json).toHaveBeenCalledWith({ id: 2, username: 'sara', monitor_extension: '5001', monitor_gateway: 'avaya_gw' });
    const audit = JSON.stringify(mockQuery.mock.calls[1][1]);
    expect(audit).toContain('avaya_gw');
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 2 }] }).mockResolvedValueOnce({ rows: [] });
    await setMonitorExtension(req(2, { extension: '+4915112345678', gateway: 'mobile_gw' }), res());
    expect(mockQuery.mock.calls[0][1]).toEqual(['+4915112345678', 'mobile_gw', 2]);
  });

  it('400 for an unsafe gateway name, or + on this system (no DB call)', async () => {
    for (const body of [{ extension: '5001', gateway: 'gw/../x' }, { extension: '5001', gateway: 'a b' },
      { extension: '5001', gateway: 'gw,x=y' }, { extension: '+5001' }, { extension: '+5001; x', gateway: 'gw' }]) {
      const r = res();
      await setMonitorExtension(req(2, body), r);
      expect(r.status).toHaveBeenCalledWith(400);
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('404 for an unknown user', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const r = res();
    await setMonitorExtension(req(99, { extension: '2001' }), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });
});
