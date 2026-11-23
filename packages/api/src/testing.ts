import { createHash, randomUUID } from 'node:crypto';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Database } from './database.ts';
import type { createStorage } from './storage.ts';
import {
  isMobile, testingRules, type CheckinState, type EnrollmentStatus, type PointsEntry, type PointsSummary,
  type ProjectTesting, type TestCheckin, type TestEnrollment,
} from './contracts.ts';

type Storage = Awaited<ReturnType<typeof createStorage>>;
type Fail = (status: ContentfulStatusCode, message: string) => never;
type Evidence = { bytes: Uint8Array | null; type: string | null; path?: string; id?: string };
type Scope = { testerId?: string; projectId?: string; enrollmentId?: string };
type TestProject = { id: string; owner_id: string; requested_at: string | null; platforms: string[] };
type CheckinRow = { id: string; enrollment_id: string; day: number; state: CheckinState; note: string; reason: string | null; created_at: number };

const { days, graceDays, maxActiveTests, maxTestersPerApp, freeMobileApps, mobilePublishCost, pointsPerDay, completionBonus } = testingRules;
const reviewWindow = testingRules.reviewWindowHours * 3_600_000;
const mobileProject = `(p.platforms LIKE '%"android"%' OR p.platforms LIKE '%"ios"%')`;
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Os dias do teste seguem o calendário de São Paulo: cada data local vale um dia. */
export const localDate = (time = Date.now()) => calendar.format(time);
export const dayIndex = (start: string, time = Date.now()) => Math.round((Date.parse(localDate(time)) - Date.parse(start)) / 86_400_000) + 1;

/** Dias já vencidos sem evidência válida. Uma evidência recusada conta como falta. */
function missedDays(start: string, checkins: Pick<CheckinRow, 'day' | 'state'>[], time = Date.now()) {
  const counted = new Set(checkins.filter(item => item.state !== 'rejected').map(item => item.day));
  let missed = 0;
  for (let day = 1; day <= Math.min(dayIndex(start, time) - 1, days); day++) if (!counted.has(day)) missed++;
  return missed;
}

export function evaluate(start: string, checkins: Pick<CheckinRow, 'day' | 'state'>[], time = Date.now()): EnrollmentStatus {
  if (missedDays(start, checkins, time) > graceDays) return 'dropped';
  const lastDayDone = checkins.some(item => item.day === days && item.state !== 'rejected');
  if (dayIndex(start, time) <= days && !lastDayDone) return 'active';
  if (checkins.some(item => item.state === 'pending')) return 'active';
  return checkins.filter(item => item.state === 'approved').length >= days - graceDays ? 'completed' : 'dropped';
}

export async function createTesting(db: Database, storage: Storage, fail: Fail) {
  const { get, all, run, transaction } = db;
  const blob = db.postgres ? 'BYTEA' : 'BLOB';
  await db.migration('testing', async () => {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS test_enrollments (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), tester_id TEXT NOT NULL REFERENCES users(id),
        start_date TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','completed','dropped')),
        created_at BIGINT NOT NULL, ended_at BIGINT,
        UNIQUE(project_id, tester_id)
      );
      CREATE INDEX IF NOT EXISTS test_enrollments_tester ON test_enrollments(tester_id, status);
      CREATE INDEX IF NOT EXISTS test_enrollments_status ON test_enrollments(status);
      CREATE TABLE IF NOT EXISTS test_checkins (
        id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES test_enrollments(id), tester_id TEXT NOT NULL REFERENCES users(id),
        day INTEGER NOT NULL CHECK(day BETWEEN 1 AND ${days}),
        state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected')), note TEXT NOT NULL, reason TEXT,
        evidence_type TEXT NOT NULL, evidence_path TEXT, evidence ${blob}, evidence_hash TEXT NOT NULL,
        created_at BIGINT NOT NULL, reviewed_at BIGINT,
        UNIQUE(enrollment_id, day), UNIQUE(tester_id, evidence_hash)
      );
      CREATE INDEX IF NOT EXISTS test_checkins_pending ON test_checkins(state, created_at);
      CREATE INDEX IF NOT EXISTS test_checkins_approved ON test_checkins(tester_id, state);
      CREATE TABLE IF NOT EXISTS points_ledger (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), delta INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK(reason IN ('checkin','bonus','publish')), ref TEXT NOT NULL, created_at BIGINT NOT NULL,
        UNIQUE(reason, ref)
      );
      CREATE INDEX IF NOT EXISTS points_ledger_user ON points_ledger(user_id, created_at);
    `);
    await db.protectTables('test_enrollments', 'test_checkins', 'points_ledger');
  });

  /** O extrato só recebe lançamentos novos; (motivo, referência) único torna cada crédito idempotente. */
  async function credit(userId: string, delta: number, reason: PointsEntry['reason'], ref: string) {
    await run(`INSERT INTO points_ledger (id, user_id, delta, reason, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(reason, ref) DO NOTHING`, randomUUID(), userId, delta, reason, ref, Date.now());
  }

  async function balance(userId: string) {
    return (await get<{ total: number | null }>('SELECT SUM(delta) AS total FROM points_ledger WHERE user_id = ?', userId))?.total ?? 0;
  }

  async function approve(id: string, testerId: string) {
    const updated = await run("UPDATE test_checkins SET state = 'approved', reviewed_at = ? WHERE id = ? AND state = 'pending'", Date.now(), id);
    if (updated.changes) await credit(testerId, pointsPerDay, 'checkin', id);
    return updated.changes > 0;
  }

  function scoped(scope: Scope) {
    if (scope.enrollmentId) return { sql: ' AND e.id = ?', values: [scope.enrollmentId] };
    if (scope.testerId) return { sql: ' AND e.tester_id = ?', values: [scope.testerId] };
    if (scope.projectId) return { sql: ' AND e.project_id = ?', values: [scope.projectId] };
    return { sql: '', values: [] as string[] };
  }

  /** Aprova evidências cujo prazo de avaliação venceu e encerra testes concluídos ou abandonados. */
  async function settle(scope: Scope = {}) {
    const filter = scoped(scope);
    const due = await all<{ id: string; tester_id: string }>(`SELECT c.id, c.tester_id FROM test_checkins c
      JOIN test_enrollments e ON e.id = c.enrollment_id WHERE c.state = 'pending' AND c.created_at <= ?${filter.sql} LIMIT 200`,
      Date.now() - reviewWindow, ...filter.values);
    for (const item of due) await transaction(() => approve(item.id, item.tester_id));
    const active = await all<{ id: string; tester_id: string; start_date: string }>(`SELECT e.id, e.tester_id, e.start_date
      FROM test_enrollments e WHERE e.status = 'active'${filter.sql} LIMIT 500`, ...filter.values);
    if (!active.length) return;
    const rows = await all<{ enrollment_id: string; day: number; state: CheckinState }>(`SELECT enrollment_id, day, state FROM test_checkins
      WHERE enrollment_id IN (${active.map(() => '?').join(', ')})`, ...active.map(item => item.id));
    for (const enrollment of active) {
      if (evaluate(enrollment.start_date, rows.filter(row => row.enrollment_id === enrollment.id)) === 'active') continue;
      await transaction(async () => {
        // Reavalia dentro do lock: o dono pode ter recusado uma evidência entre as duas leituras.
        const current = await all<{ day: number; state: CheckinState }>('SELECT day, state FROM test_checkins WHERE enrollment_id = ?', enrollment.id);
        const outcome = evaluate(enrollment.start_date, current);
        if (outcome === 'active') return;
        const closed = await run("UPDATE test_enrollments SET status = ?, ended_at = ? WHERE id = ? AND status = 'active'", outcome, Date.now(), enrollment.id);
        if (closed.changes && outcome === 'completed') await credit(enrollment.tester_id, completionBonus, 'bonus', enrollment.id);
      });
    }
  }

  async function enrollments(where: string, ...values: string[]): Promise<TestEnrollment[]> {
    const rows = await all<{ id: string; project_id: string; project_name: string; tester_id: string; tester: string; status: EnrollmentStatus; start_date: string }>(
      `SELECT e.id, e.project_id, p.name AS project_name, e.tester_id, u.name AS tester, e.status, e.start_date
      FROM test_enrollments e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = e.tester_id
      WHERE ${where} ORDER BY e.status = 'active' DESC, e.created_at DESC LIMIT 100`, ...values);
    if (!rows.length) return [];
    const checkins = await all<CheckinRow>(`SELECT id, enrollment_id, day, state, note, reason, created_at FROM test_checkins
      WHERE enrollment_id IN (${rows.map(() => '?').join(', ')}) ORDER BY day`, ...rows.map(row => row.id));
    return rows.map(row => {
      const own = checkins.filter(item => item.enrollment_id === row.id);
      return {
        id: row.id, projectId: row.project_id, projectName: row.project_name, testerId: row.tester_id, tester: row.tester,
        status: row.status, startDate: row.start_date, today: dayIndex(row.start_date), missed: missedDays(row.start_date, own),
        checkins: own.map((item): TestCheckin => ({ id: item.id, day: item.day, state: item.state, note: item.note, reason: item.reason, createdAt: item.created_at })),
      };
    });
  }

  async function publishedMobile(ownerId: string, exceptId = '') {
    return (await get<{ total: number }>(`SELECT COUNT(*) AS total FROM projects p
      WHERE p.owner_id = ? AND p.id <> ? AND p.requested_at IS NOT NULL AND ${mobileProject}`, ownerId, exceptId))?.total ?? 0;
  }

  async function publishCost(ownerId: string, projectId: string) {
    if (await get("SELECT 1 FROM points_ledger WHERE reason = 'publish' AND ref = ?", projectId)) return 0;
    return await publishedMobile(ownerId, projectId) >= freeMobileApps ? mobilePublishCost : 0;
  }

  /** Cobra a publicação de um app mobile além dos gratuitos. Deve rodar dentro da transação da publicação. */
  async function chargePublish(ownerId: string, projectId: string) {
    const cost = await publishCost(ownerId, projectId);
    if (!cost) return;
    const available = await balance(ownerId);
    if (available < cost) {
      fail(402, `Seus ${freeMobileApps} apps mobile gratuitos já foram usados. Publicar outro custa ${cost} pontos e você tem ${available}. Teste apps de outros devs para ganhar pontos.`);
    }
    await credit(ownerId, -cost, 'publish', projectId);
  }

  async function enroll(userId: string, verified: boolean, project: TestProject) {
    if (!project.requested_at) fail(409, 'O app ainda não foi publicado.');
    if (!isMobile(project.platforms)) fail(400, 'O teste de 14 dias vale para apps Android ou iOS.');
    if (project.owner_id === userId) fail(403, 'Você não pode testar o próprio app.');
    if (!verified) fail(403, 'Verifique o e-mail da conta para ganhar pontos testando.');
    await settle({ testerId: userId });
    await transaction(async () => {
      const counts = await get<{ mine: number; testers: number }>(`SELECT
        COUNT(CASE WHEN tester_id = ? AND status = 'active' THEN 1 END) AS mine,
        COUNT(CASE WHEN project_id = ? AND status <> 'dropped' THEN 1 END) AS testers
        FROM test_enrollments WHERE tester_id = ? OR project_id = ?`, userId, project.id, userId, project.id);
      if ((counts?.mine ?? 0) >= maxActiveTests) fail(409, `Você já participa de ${maxActiveTests} testes ao mesmo tempo. Conclua um antes de entrar em outro.`);
      if ((counts?.testers ?? 0) >= maxTestersPerApp) fail(409, 'Este app já tem testadores suficientes.');
      const inserted = await run(`INSERT INTO test_enrollments (id, project_id, tester_id, start_date, status, created_at)
        VALUES (?, ?, ?, ?, 'active', ?) ON CONFLICT(project_id, tester_id) DO NOTHING`,
        randomUUID(), project.id, userId, localDate(), Date.now());
      if (!inserted.changes) fail(409, 'Você já participou do teste deste app.');
    });
  }

  async function activeEnrollment(projectId: string, userId: string) {
    return get<{ id: string; start_date: string; status: EnrollmentStatus }>(
      'SELECT id, start_date, status FROM test_enrollments WHERE project_id = ? AND tester_id = ?', projectId, userId);
  }

  async function checkin(userId: string, projectId: string, evidence: Evidence, note: string) {
    await settle({ testerId: userId });
    const enrollment = await activeEnrollment(projectId, userId);
    if (!enrollment) fail(404, 'Entre no teste deste app antes de enviar evidências.');
    if (enrollment.status !== 'active') fail(409, 'Este teste já foi encerrado.');
    const day = dayIndex(enrollment.start_date);
    if (day > days) fail(409, 'O período de teste terminou.');
    if (!evidence.type?.startsWith('image/')) fail(400, 'Envie uma captura de tela do app em PNG, JPEG ou WebP.');
    const bytes = evidence.path && storage ? await storage.read(evidence.path) : evidence.bytes;
    if (!bytes?.length) fail(400, 'Envie uma captura de tela do app de hoje.');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const id = randomUUID();
    await transaction(async () => {
      if (await get('SELECT 1 FROM test_checkins WHERE enrollment_id = ? AND day = ?', enrollment.id, day)) {
        fail(409, 'Você já enviou a evidência de hoje. Volte amanhã.');
      }
      if (await get('SELECT 1 FROM test_checkins WHERE tester_id = ? AND evidence_hash = ?', userId, digest)) {
        fail(409, 'Esta imagem já foi enviada antes. Tire uma captura nova do app hoje.');
      }
      await storage?.consume(evidence);
      await run(`INSERT INTO test_checkins (id, enrollment_id, tester_id, day, state, note, evidence_type, evidence_path, evidence, evidence_hash, created_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        id, enrollment.id, userId, day, note, evidence.type, evidence.path ?? null, evidence.path ? null : bytes, digest, Date.now());
    });
    return { id, day };
  }

  async function review(userId: string, id: string, accept: boolean, reason: string) {
    const item = await get<{ tester_id: string; owner_id: string; enrollment_id: string }>(`SELECT c.tester_id, p.owner_id, c.enrollment_id
      FROM test_checkins c JOIN test_enrollments e ON e.id = c.enrollment_id JOIN projects p ON p.id = e.project_id WHERE c.id = ?`, id);
    if (!item || item.owner_id !== userId) fail(404, 'Evidência não encontrada.');
    if (!accept && !reason) fail(400, 'Explique por que a evidência foi recusada.');
    await transaction(async () => {
      if (accept) {
        if (!await approve(id, item.tester_id)) fail(409, 'Esta evidência já foi avaliada.');
        return;
      }
      const updated = await run(`UPDATE test_checkins SET state = 'rejected', reason = ?, reviewed_at = ?
        WHERE id = ? AND state = 'pending' AND created_at > ?`, reason, Date.now(), id, Date.now() - reviewWindow);
      if (!updated.changes) fail(409, 'O prazo para recusar terminou ou a evidência já foi avaliada.');
    });
    await settle({ enrollmentId: item.enrollment_id });
  }

  async function evidence(userId: string, id: string) {
    const item = await get<{ type: string; path: string | null; bytes: Uint8Array | null; tester_id: string; owner_id: string }>(
      `SELECT c.evidence_type AS type, c.evidence_path AS path, c.evidence AS bytes, c.tester_id, p.owner_id FROM test_checkins c
      JOIN test_enrollments e ON e.id = c.enrollment_id JOIN projects p ON p.id = e.project_id WHERE c.id = ?`, id);
    if (!item || ![item.tester_id, item.owner_id].includes(userId)) fail(404, 'Evidência não encontrada.');
    return item;
  }

  async function projectTesting(userId: string, project: TestProject): Promise<ProjectTesting | null> {
    if (!isMobile(project.platforms)) return null;
    await settle({ projectId: project.id });
    const owner = project.owner_id === userId;
    const testers = (await get<{ total: number }>("SELECT COUNT(*) AS total FROM test_enrollments WHERE project_id = ? AND status <> 'dropped'", project.id))?.total ?? 0;
    return {
      enrollments: owner ? await enrollments('e.project_id = ?', project.id) : await enrollments('e.project_id = ? AND e.tester_id = ?', project.id, userId),
      testers,
      publishCost: owner && !project.requested_at ? await publishCost(userId, project.id) : 0,
      balance: owner ? await balance(userId) : 0,
    };
  }

  async function summary(userId: string): Promise<PointsSummary> {
    await settle({ testerId: userId });
    const stats = await get<{ pending: number; given: number; completed: number; dropped: number }>(`SELECT
      (SELECT COUNT(*) FROM test_checkins WHERE tester_id = ? AND state = 'pending') AS pending,
      (SELECT COUNT(*) FROM test_checkins WHERE tester_id = ? AND state = 'approved') AS given,
      (SELECT COUNT(*) FROM test_enrollments WHERE tester_id = ? AND status = 'completed') AS completed,
      (SELECT COUNT(*) FROM test_enrollments WHERE tester_id = ? AND status = 'dropped') AS dropped`, userId, userId, userId, userId);
    const received = await get<{ total: number }>(`SELECT COUNT(*) AS total FROM test_checkins c JOIN test_enrollments e ON e.id = c.enrollment_id
      JOIN projects p ON p.id = e.project_id WHERE p.owner_id = ? AND c.state = 'approved'`, userId);
    const history = await all<{ id: string; delta: number; reason: PointsEntry['reason']; created_at: number; project_name: string | null }>(
      `SELECT l.id, l.delta, l.reason, l.created_at, COALESCE(cp.name, bp.name, pp.name) AS project_name FROM points_ledger l
      LEFT JOIN test_checkins c ON l.reason = 'checkin' AND c.id = l.ref
      LEFT JOIN test_enrollments ce ON ce.id = c.enrollment_id LEFT JOIN projects cp ON cp.id = ce.project_id
      LEFT JOIN test_enrollments be ON l.reason = 'bonus' AND be.id = l.ref LEFT JOIN projects bp ON bp.id = be.project_id
      LEFT JOIN projects pp ON l.reason = 'publish' AND pp.id = l.ref
      WHERE l.user_id = ? ORDER BY l.created_at DESC LIMIT 50`, userId);
    return {
      balance: await balance(userId),
      pending: stats?.pending ?? 0, given: stats?.given ?? 0, received: received?.total ?? 0,
      completed: stats?.completed ?? 0, dropped: stats?.dropped ?? 0,
      freeMobileLeft: Math.max(0, freeMobileApps - await publishedMobile(userId)),
      enrollments: await enrollments('e.tester_id = ?', userId),
      history: history.map(row => ({ id: row.id, delta: row.delta, reason: row.reason, projectName: row.project_name, createdAt: row.created_at })),
    };
  }

  return { settle, balance, chargePublish, enroll, activeEnrollment, checkin, review, evidence, projectTesting, summary };
}
