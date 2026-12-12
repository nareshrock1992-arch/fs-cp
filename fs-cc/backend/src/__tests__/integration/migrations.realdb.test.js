/**
 * Real PostgreSQL migration tests (OPS-4). Run only when FSCC_REAL_DB=1 and the DB_* env
 * points at a DISPOSABLE database (scripts/test-all.sh suite "cc-db" creates one on the
 * dev socket, port 5433). Skipped in normal unit runs.
 */
import { afterAll, describe, expect, it } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('fs-cc migrations on a real database', () => {
  let pool, runMigrations;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const viewUses = async (col) => (await q(`SELECT pg_get_viewdef('queue_history') ~ $1 AS ok`, [col]))[0].ok;

  afterAll(async () => { await pool?.end(); });

  it('safety: refuses anything but a disposable *_test_* database', () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
  });

  it('fresh install: baseline + every numbered migration apply in order', async () => {
    ({ pool } = await import('../../../db/pool.js'));
    ({ runMigrations } = await import('../../../db/migrationRunner.js'));
    await runMigrations();
    const applied = (await q('SELECT version FROM schema_migrations')).map((r) => r.version);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = path.resolve(import.meta.dirname, '../../../db/migrations');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql'))) expect(applied).toContain(f);
    expect(await viewUses('sla_seconds')).toBe(true);
  });

  it('existing install still on the old view: migration 016 switches it to sla_seconds', async () => {
    // Recreate the pre-016 state of a long-running deployment.
    await q(`DELETE FROM schema_migrations WHERE version = '016_queue_history_sla_seconds.sql'`);
    // Only the queue_history statement of the baseline (call_history was since extended by 011).
    const fs = await import('node:fs');
    const path = await import('node:path');
    const baseline = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrate_cdr_views.sql'), 'utf8');
    const oldView = baseline.slice(baseline.indexOf('CREATE OR REPLACE VIEW queue_history'));
    expect(oldView).toMatch(/q\.max_wait_time\s+AS queue_sla_threshold/);
    await pool.query(oldView);
    expect(await viewUses('max_wait_time')).toBe(true);
    await runMigrations();
    expect(await viewUses('sla_seconds')).toBe(true);
  });

  it('running migrations again changes nothing', async () => {
    const before = await q('SELECT count(*)::int AS n FROM schema_migrations');
    await runMigrations();
    const after = await q('SELECT count(*)::int AS n FROM schema_migrations');
    expect(after[0].n).toBe(before[0].n);
  });

  it('M4a 020 business hours: re-running the file twice is harmless; constraints hold', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/020_business_hours.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const tables = (await q(`SELECT table_name FROM information_schema.tables
      WHERE table_name IN ('schedules','schedule_hours','schedule_closures','queue_schedule') ORDER BY 1`)).map((r) => r.table_name);
    expect(tables).toEqual(['queue_schedule', 'schedule_closures', 'schedule_hours', 'schedules']);

    const [{ id: sid }] = await q(`INSERT INTO schedules (name, timezone) VALUES ('M4A Office', NULL) RETURNING id`);
    await expect(pool.query(`INSERT INTO schedules (name) VALUES ('m4a office')`)).rejects.toMatchObject({ code: '23505' });
    await q(`INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES ($1, 1, '09:00', '24:00'), ($1, 5, '22:00', '06:00')`, [sid]);
    expect((await q(`SELECT close_time::text AS c FROM schedule_hours WHERE schedule_id = $1 AND weekday = 1`, [sid]))[0].c).toBe('24:00:00');
    await expect(pool.query(`INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES ($1, 2, '09:00', '09:00')`, [sid])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES ($1, 7, '09:00', '10:00')`, [sid])).rejects.toMatchObject({ code: '23514' });
    await q(`INSERT INTO schedule_closures (schedule_id, name, start_date, end_date) VALUES ($1, 'Xmas', '2026-12-25', '2026-12-25')`, [sid]);
    await expect(pool.query(`INSERT INTO schedule_closures (schedule_id, name, start_date, end_date, open_time) VALUES ($1, 'Half', '2026-12-31', '2026-12-31', '09:00')`, [sid])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO schedule_closures (schedule_id, name, start_date, end_date) VALUES ($1, 'Back', '2026-12-25', '2026-12-24')`, [sid])).rejects.toMatchObject({ code: '23514' });

    const [{ id: qid }] = await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size)
      VALUES ('m4a_q@test', 'M4A', 'longest-idle-agent', 0, 10) RETURNING id`);
    await expect(pool.query(`INSERT INTO queue_schedule (queue_id, schedule_id, closed_action) VALUES ($1, $2, 'queue')`, [qid, sid])).rejects.toMatchObject({ code: '23514' });
    await q(`INSERT INTO queue_schedule (queue_id, schedule_id) VALUES ($1, $2)`, [qid, sid]);
    expect((await q(`SELECT closed_action FROM queue_schedule WHERE queue_id = $1`, [qid]))[0].closed_action).toBe('message');
    await expect(pool.query(`DELETE FROM schedules WHERE id = $1`, [sid])).rejects.toMatchObject({ code: '23001' }); // in use (RESTRICT)
    await q(`DELETE FROM queues WHERE id = $1`, [qid]);                                                                 // cascade
    expect(await q(`SELECT 1 FROM queue_schedule WHERE queue_id = $1`, [qid])).toEqual([]);
    await q(`DELETE FROM schedules WHERE id = $1`, [sid]);
    expect(await q(`SELECT 1 FROM schedule_hours WHERE schedule_id = $1 UNION ALL SELECT 1 FROM schedule_closures WHERE schedule_id = $1`, [sid])).toEqual([]);
  });

  it('M4c 021 schedule_usage: re-run harmless; key, kind check and cascade hold', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/021_schedule_usage.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const [{ id: sid }] = await q(`INSERT INTO schedules (name) VALUES ('M4C Usage') RETURNING id`);
    const [{ id: sid2 }] = await q(`INSERT INTO schedules (name) VALUES ('M4C Usage 2') RETURNING id`);
    await q(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES
      ('enrs', 'ivr', '12', 'Main menu', $1), ('enrs', 'ivr', '12', 'Main menu', $2), ('enrs', 'ens', '12', 'Outage', $1)`, [sid, sid2]);
    await expect(pool.query(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES ('enrs', 'ivr', '12', 'Dup', $1)`, [sid]))
      .rejects.toMatchObject({ code: '23505' });
    await expect(pool.query(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES ('enrs', 'queue', '1', 'X', $1)`, [sid]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES ('enrs', 'ivr', '1', 'X', -5)`))
      .rejects.toMatchObject({ code: '23503' });
    await q(`DELETE FROM schedules WHERE id = $1`, [sid]);                                     // cascade, never blocks
    expect((await q(`SELECT schedule_id FROM schedule_usage WHERE ref_id = '12'`)).map((r) => r.schedule_id)).toEqual([sid2]);
    await q(`DELETE FROM schedules WHERE id = $1`, [sid2]);
  });

  it('call reasons 022 call_tags: re-run harmless, last choice wins, cascade, report totals match Queue Performance', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/022_call_tags.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const { saveCallTags } = await import('../../../services/callTags.js');
    const { buildCallReasons, queuePerformance } = await import('../../../controllers/reportsController.js');
    const Q = 'cr_q@test';
    await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size, sla_seconds)
             VALUES ($1, 'CR', 'longest-idle-agent', 0, 10, 20) ON CONFLICT (name) DO NOTHING`, [Q]);
    const ids = ['cr-1', 'cr-2', 'cr-3'];
    await q(`INSERT INTO calls (call_uuid, queue_name, queue_enter_time, disposition, wait_seconds, talk_seconds) VALUES
      ('cr-1', $1, now(), 'answered', 5, 60), ('cr-2', $1, now(), 'answered', 30, 40), ('cr-3', $1, now(), 'waiting', NULL, NULL)`, [Q]);
    await q(`UPDATE calls SET abandoned = true, disposition = 'abandoned' WHERE call_uuid = 'cr-3'`);
    const t = (key, value, digit) => ({ key, category: key, value, digit, menuName: 'IVR' });
    await saveCallTags('cr-1', [t('language', 'English', '1'), t('service', 'Network', '2')]);
    await saveCallTags('cr-2', [t('language', 'Arabic', '2')]);
    await saveCallTags('cr-2', [t('language', 'French', '3')]);               // last wins
    expect(await q(`SELECT value, digit FROM call_tags WHERE call_uuid = 'cr-2'`)).toEqual([{ value: 'French', digit: '3' }]);

    const rep = await buildCallReasons({ query: { queue: Q, kpi_by: 'pair' } });
    const lang = rep.categories.find((c) => c.key === 'language');
    expect(lang.values.map((v) => v.value).sort()).toEqual(['English', 'French']);
    expect(lang.unclassified).toBe(1);
    expect(rep.kpis.groups.reduce((s, g) => s + g.offered, 0)).toBe(3);
    const perf = await new Promise((resolve) => queuePerformance({ query: {} }, { json: resolve }));
    const mine = perf.find((r) => r.queue_name === Q);
    expect(rep.kpis.total.offered).toBe(mine.offered);
    expect(rep.kpis.total.sla_pct).toBe(Number(mine.sla_pct));

    await q(`DELETE FROM calls WHERE call_uuid = ANY($1)`, [ids]);             // cascade
    expect(await q(`SELECT 1 FROM call_tags WHERE call_uuid = ANY($1)`, [ids])).toEqual([]);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
  });

  it('queue_history reports the service level target, not max wait time', async () => {
    await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size, sla_seconds)
             VALUES ('ops4_q@test', 'OPS4', 'longest-idle-agent', 0, 10, 25) ON CONFLICT (name) DO NOTHING`);
    await q(`INSERT INTO calls (call_uuid, queue_name, queue_enter_time) VALUES (gen_random_uuid()::text, 'ops4_q@test', now())`);
    const rows = await q(`SELECT queue_sla_threshold FROM queue_history WHERE queue_name = 'ops4_q@test'`);
    expect(rows[0].queue_sla_threshold).toBe(25);
  });
});
