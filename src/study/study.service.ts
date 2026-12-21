import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
} from '@nestjs/common';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { DatabaseService } from '../database/database.service.js';
import {
  addDays,
  computeStreak,
  isDateKey,
  pointRef,
  toIsoFromSql,
  toSqlDateTime,
  todayKey,
  weekStart,
} from './domain.js';
import { POINTS } from './domain.js';
import type {
  RedemptionInput,
  SessionInput,
  SnapshotInput,
} from './schemas.js';

type Conn = Awaited<ReturnType<DatabaseService['pool']['getConnection']>>;

interface StateRow extends RowDataPacket {
  revision: string;
  points: number;
  start_date: string | null;
  settings: Record<string, unknown> | string | null;
}

/** 只增不减的账本写入：ref_id 撞唯一键即被忽略，天然幂等。 */
async function grant(
  conn: Conn,
  userId: number,
  refId: string,
  delta: number,
  reason:
    | 'task_done'
    | 'daily_bonus'
    | 'review_correct'
    | 'review_mastered'
    | 'redeem'
    | 'manual',
): Promise<boolean> {
  if (delta === 0) return false;
  const [result] = await conn.execute<ResultSetHeader>(
    `INSERT IGNORE INTO study_point_events (user_id, ref_id, delta, reason)
     VALUES (?, ?, ?, ?)`,
    [userId, refId, delta, reason],
  );
  return result.affectedRows > 0;
}

/** points 永远是流水汇总的物化结果，不接受任何外部赋值。 */
async function recomputePoints(conn: Conn, userId: number): Promise<number> {
  const [rows] = await conn.execute<(RowDataPacket & { total: number })[]>(
    'SELECT COALESCE(SUM(delta), 0) AS total FROM study_point_events WHERE user_id = ?',
    [userId],
  );
  const total = Number(rows[0]?.total ?? 0);
  await conn.execute('UPDATE study_state SET points = ? WHERE user_id = ?', [
    total,
    userId,
  ]);
  return total;
}

/** 确保状态行存在并返回当前值（只读路径用，不加锁）。 */
async function ensureState(conn: Conn, userId: number): Promise<StateRow> {
  await conn.execute(
    `INSERT INTO study_state (user_id, revision, points, settings)
     VALUES (?, 0, 0, JSON_OBJECT('autoCollectErrors', TRUE, 'ttsSlow', FALSE))
     ON DUPLICATE KEY UPDATE user_id = user_id`,
    [userId],
  );
  const [rows] = await conn.execute<StateRow[]>(
    'SELECT revision, points, start_date, settings FROM study_state WHERE user_id = ?',
    [userId],
  );
  return rows[0];
}

/**
 * 写路径专用：在同一事务里对该行加排他锁再读。
 * 没有它，两个并发 PUT /snapshot 会读到同一个 revision、双双通过 If-Match，
 * 然后各自"读-改-写"把彼此的更新吞掉；redeem 的余额检查也会双花。
 */
async function lockState(conn: Conn, userId: number): Promise<StateRow> {
  await conn.execute(
    `INSERT INTO study_state (user_id, revision, points, settings)
     VALUES (?, 0, 0, JSON_OBJECT('autoCollectErrors', TRUE, 'ttsSlow', FALSE))
     ON DUPLICATE KEY UPDATE user_id = user_id`,
    [userId],
  );
  const [rows] = await conn.execute<StateRow[]>(
    'SELECT revision, points, start_date, settings FROM study_state WHERE user_id = ? FOR UPDATE',
    [userId],
  );
  return rows[0];
}

function parseJson<T>(value: T | string | null): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  return value;
}

@Injectable()
export class StudyService {
  constructor(private readonly db: DatabaseService) {}

  // ---------------------------------------------------------------- 读取

  async getSnapshot(userId: number) {
    const conn = await this.db.pool.getConnection();
    try {
      const state = await ensureState(conn, userId);
      const [taskRows] = await conn.execute<
        (RowDataPacket & {
          date: string;
          task_key: string;
          completed_at: string;
        })[]
      >(
        `SELECT date, task_key, completed_at FROM study_task_done
          WHERE user_id = ? ORDER BY date, task_key`,
        [userId],
      );
      const [bonusRows] = await conn.execute<
        (RowDataPacket & { date: string })[]
      >(
        `SELECT date FROM study_bonus_days WHERE user_id = ? ORDER BY date`,
        [userId],
      );
      const [rewardRows] = await conn.execute<
        (RowDataPacket & {
          id: string;
          name: string;
          cost: number;
          custom: number;
        })[]
      >(
        `SELECT id, name, cost, custom FROM study_rewards
          WHERE user_id = ? ORDER BY created_at, id`,
        [userId],
      );
      const [redemptionRows] = await conn.execute<
        (RowDataPacket & {
          id: string;
          reward_name: string;
          cost: number;
          date: string;
          created_at: string;
        })[]
      >(
        `SELECT id, reward_name, cost, date, created_at FROM study_redemptions
          WHERE user_id = ? ORDER BY date DESC, id DESC LIMIT 500`,
        [userId],
      );
      return {
        version: 1 as const,
        revision: String(state.revision),
        points: state.points,
        startDate: state.start_date ?? todayKey(),
        settings: parseJson<Record<string, unknown>>(state.settings) ?? {
          autoCollectErrors: true,
          ttsSlow: false,
        },
        bonusDates: bonusRows.map((row) => row.date),
        taskDone: taskRows.map((row) => ({
          date: row.date,
          taskKey: row.task_key,
          // 必须归一成 ISO：否则客户端把 GET 的结果原样 PUT 回来，
          // 会被自家校验器以"时间必须是带毫秒的 ISO 8601"拒掉（读写不自洽）。
          completedAt: toIsoFromSql(row.completed_at) ?? row.completed_at,
        })),
        rewards: rewardRows.map((row) => ({
          id: row.id,
          name: row.name,
          cost: row.cost,
          custom: row.custom === 1,
        })),
        redemptions: redemptionRows.map((row) => ({
          id: row.id,
          rewardName: row.reward_name,
          cost: row.cost,
          date: row.date,
          createdAt: toIsoFromSql(row.created_at) ?? row.created_at,
        })),
      };
    } finally {
      conn.release();
    }
  }

  /**
   * 冷启动恢复用的明细读取。快照 PUT 不接受这两类，
   * 但 GET 必须带上，否则换设备后练习历史与错题本拉不回来。
   */
  async listSessions(userId: number) {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & {
        id: string;
        date: string;
        content_id: string;
        title: string;
        subject: string;
        skill: string;
        correct: number | null;
        total: number | null;
        short_total: number | null;
        short_passed: number | null;
        created_at_ms: string;
      })[]
    >(
      `SELECT id, date, content_id, title, subject, skill, correct, total,
              short_total, short_passed, created_at_ms
         FROM study_sessions WHERE user_id = ?
        ORDER BY date ASC, created_at_ms ASC`,
      [userId],
    );
    return rows.map((row) => ({
      id: row.id,
      date: row.date,
      contentId: row.content_id,
      title: row.title,
      subject: row.subject,
      skill: row.skill,
      correct: row.correct === null ? undefined : Number(row.correct),
      total: row.total === null ? undefined : Number(row.total),
      shortTotal: row.short_total === null ? undefined : Number(row.short_total),
      shortPassed:
        row.short_passed === null ? undefined : Number(row.short_passed),
      createdAt: Number(row.created_at_ms),
    }));
  }

  // ---------------------------------------------------------------- 写入

  /**
   * 快照只覆盖低频状态；taskDone 做双向差分以维持账本一致：
   *   新增 → 记 +10（撞 ref_id 唯一键则忽略）
   *   移除 → 撤销该 task 的 +10 事件（App 里没有"取消打卡"，出现移除即视为纠错）
   */
  async putSnapshot(
    userId: number,
    input: SnapshotInput,
    ifMatch: string | undefined,
  ) {
    if (!ifMatch)
      // Nest 12 没有 428 的具名异常，用 HttpException 保住状态码。
      throw new HttpException(
        '缺少 If-Match：请先 GET /api/snapshot 取得 ETag',
        428,
      );
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const state = await lockState(conn, userId);
      if (ifMatch.replace(/^"|"$/g, '') !== String(state.revision)) {
        await conn.rollback();
        throw new ConflictException('快照版本已过期，请重新读取后合并');
      }

      const [existingRows] = await conn.execute<
        (RowDataPacket & { date: string; task_key: string })[]
      >('SELECT date, task_key FROM study_task_done WHERE user_id = ?', [
        userId,
      ]);
      const existing = new Set(
        existingRows.map((row) => `${row.date}|${row.task_key}`),
      );
      const incoming = new Set(
        input.taskDone.map((item) => `${item.date}|${item.taskKey}`),
      );

      for (const item of input.taskDone) {
        const key = `${item.date}|${item.taskKey}`;
        await conn.execute(
          `INSERT INTO study_task_done (user_id, date, task_key, completed_at)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE completed_at = VALUES(completed_at)`,
          [
            userId,
            item.date,
            item.taskKey,
            toSqlDateTime(item.completedAt),
          ],
        );
        if (existing.has(key)) continue;
        await grant(
          conn,
          userId,
          pointRef.taskDone(item.date, item.taskKey),
          POINTS.taskDone,
          'task_done',
        );
      }

      for (const row of existingRows) {
        const key = `${row.date}|${row.task_key}`;
        if (incoming.has(key)) continue;
        await conn.execute(
          'DELETE FROM study_task_done WHERE user_id = ? AND date = ? AND task_key = ?',
          [userId, row.date, row.task_key],
        );
        await conn.execute(
          'DELETE FROM study_point_events WHERE user_id = ? AND ref_id = ?',
          [userId, pointRef.taskDone(row.date, row.task_key)],
        );
      }

      // 奖励清单整体替换（兑换记录不动，它们已进账本）。
      await conn.execute('DELETE FROM study_rewards WHERE user_id = ?', [
        userId,
      ]);
      for (const reward of input.rewards) {
        await conn.execute(
          `INSERT INTO study_rewards (user_id, id, name, cost, custom)
           VALUES (?, ?, ?, ?, ?)`,
          [userId, reward.id, reward.name, reward.cost, reward.custom ? 1 : 0],
        );
      }

      await conn.execute(
        `UPDATE study_state
            SET settings = ?, start_date = ?, revision = revision + 1
          WHERE user_id = ?`,
        [JSON.stringify(input.settings), input.startDate, userId],
      );
      const points = await recomputePoints(conn, userId);
      // 快照回收任务分会连带扣账本。若孩子已经把这些分兑换掉，
      // 回收后余额会变负——这不是可以静默发生的事，必须明确拒绝。
      if (points < 0) {
        await conn.rollback();
        throw new BadRequestException(
          `本次修改会回收 ${-points} 分，但已消耗的积分更多，会导致积分为负。` +
            '请先在云端撤销相关兑换，或保留对应的打卡记录。',
        );
      }
      await conn.commit();
      return { revision: Number(state.revision) + 1, points };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  /** 客户端判定"今天全做完了"，服务端靠唯一键保证 +20 只发一次。 */
  async awardDailyBonus(userId: number, date: string) {
    // 必须用真历法校验：只写 \d{4}-\d{2}-\d{2} 会放过 2026-13-45，
    // 而 INSERT IGNORE 又把 MySQL 的日期错误降级成警告，最终静默返回 200。
    if (!isDateKey(date)) throw new BadRequestException('date 必须是合法日历日');
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      await lockState(conn, userId);
      const [inserted] = await conn.execute<ResultSetHeader>(
        'INSERT IGNORE INTO study_bonus_days (user_id, date) VALUES (?, ?)',
        [userId, date],
      );
      const granted =
        inserted.affectedRows > 0 &&
        (await grant(
          conn,
          userId,
          pointRef.dailyBonus(date),
          POINTS.dailyBonus,
          'daily_bonus',
        ));
      const revision = await this.touchRevision(conn, userId);
      const points = await recomputePoints(conn, userId);
      await conn.commit();
      return { granted, date, points, revision };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  /** 只追加：重复 id 直接被 INSERT IGNORE 吃掉。 */
  async appendSessions(userId: number, sessions: SessionInput[]) {
    if (!Array.isArray(sessions) || sessions.length === 0)
      return { inserted: 0, skipped: 0 };
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      await lockState(conn, userId);
      let inserted = 0;
      for (const item of sessions) {
        const [result] = await conn.execute<ResultSetHeader>(
          `INSERT IGNORE INTO study_sessions
             (user_id, id, date, content_id, title, subject, skill,
              correct, total, short_total, short_passed, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            userId,
            item.id,
            item.date,
            item.contentId,
            item.title,
            item.subject,
            item.skill,
            item.correct ?? null,
            item.total ?? null,
            item.shortTotal ?? null,
            item.shortPassed ?? null,
            item.createdAt,
          ],
        );
        inserted += result.affectedRows;
      }
      const revision = await this.touchRevision(conn, userId);
      await conn.commit();
      return {
        inserted,
        skipped: sessions.length - inserted,
        revision,
      };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  async redeem(userId: number, input: RedemptionInput) {
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      // 行锁后再读余额，否则两个并发兑换可以双双通过余额检查。
      const state = await lockState(conn, userId);
      const [existing] = await conn.execute<
        (RowDataPacket & { id: string })[]
      >('SELECT id FROM study_redemptions WHERE user_id = ? AND id = ?', [
        userId,
        input.id,
      ]);
      if (existing.length > 0) {
        await conn.rollback();
        return {
          deduplicated: true,
          points: state.points,
          revision: Number(state.revision),
        };
      }
      if (state.points < input.cost) {
        await conn.rollback();
        throw new ConflictException(
          `积分不足，还差 ${input.cost - state.points} 分`,
        );
      }
      await conn.execute(
        `INSERT INTO study_redemptions (user_id, id, reward_name, cost, date, created_at)
         VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
        [userId, input.id, input.rewardName, input.cost, input.date],
      );
      await grant(
        conn,
        userId,
        pointRef.redeem(input.id),
        -input.cost,
        'redeem',
      );
      const revision = await this.touchRevision(conn, userId);
      const points = await recomputePoints(conn, userId);
      await conn.commit();
      return { deduplicated: false, points, revision };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  private async touchRevision(conn: Conn, userId: number): Promise<number> {
    // 原子自增，不做"读-改-写"：行可能只被部分路径锁住，交给 InnoDB 保证不丢增量。
    await conn.execute(
      'UPDATE study_state SET revision = revision + 1 WHERE user_id = ?',
      [userId],
    );
    const [rows] = await conn.execute<(RowDataPacket & { revision: string })[]>(
      'SELECT revision FROM study_state WHERE user_id = ?',
      [userId],
    );
    return Number(rows[0]?.revision ?? 0);
  }

  // ---------------------------------------------------------------- 统计

  /**
   * 服务端为唯一统计口径（DESIGN.md 第 1 节）。
   * 天粒度全部走 DATE 列，不做时区换算，与前端 todayKey 语义一致。
   */
  async getStats(userId: number, days = 7) {
    const bounded = Math.min(Math.max(Math.trunc(days) || 7, 1), 366);
    const today = todayKey();
    const start = addDays(today, -(bounded - 1));
    const weekFrom = weekStart(today);
    const conn = await this.db.pool.getConnection();
    try {
      const [sessionRows] = await conn.execute<
        (RowDataPacket & {
          subject: string;
          skill: string;
          correct: number | null;
          total: number | null;
        })[]
      >(
        `SELECT subject, skill, correct, total FROM study_sessions
          WHERE user_id = ? AND date >= ? AND date <= ?`,
        [userId, weekFrom, today],
      );
      const [allSessionRows] = await conn.execute<
        (RowDataPacket & { skill: string })[]
      >(
        'SELECT skill FROM study_sessions WHERE user_id = ?',
        [userId],
      );
      const [taskRows] = await conn.execute<
        (RowDataPacket & { date: string; task_key: string })[]
      >(
        `SELECT date, task_key FROM study_task_done
          WHERE user_id = ? AND date >= ? AND date <= ?`,
        [userId, weekFrom, today],
      );
      const [streakRows] = await conn.execute<
        (RowDataPacket & { date: string })[]
      >(
        `SELECT DISTINCT date FROM study_task_done
          WHERE user_id = ? AND date >= ? AND date <= ?`,
        [userId, addDays(today, -364), today],
      );
      const [errorRows] = await conn.execute<
        (RowDataPacket & { total: number; mastered: number })[]
      >(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(mastered = 1), 0) AS mastered
           FROM study_errors WHERE user_id = ?`,
        [userId],
      );
      const [causeRows] = await conn.execute<
        (RowDataPacket & { cause: string; n: number })[]
      >(
        `SELECT cause, COUNT(*) AS n FROM study_errors
          WHERE user_id = ? AND mastered = 0 GROUP BY cause`,
        [userId],
      );
      const [stateRows] = await conn.execute<
        (RowDataPacket & { points: number })[]
      >('SELECT points FROM study_state WHERE user_id = ?', [userId]);
      const [allTaskRows] = await conn.execute<
        (RowDataPacket & { date: string })[]
      >('SELECT DISTINCT date FROM study_task_done WHERE user_id = ?', [userId]);

      const rate = (filter: (row: (typeof sessionRows)[number]) => boolean) => {
        const hit = sessionRows.filter(
          (row) => filter(row) && Number(row.total ?? 0) > 0,
        );
        if (hit.length === 0) return { accuracy: null, count: 0 };
        const correct = hit.reduce((sum, row) => sum + Number(row.correct ?? 0), 0);
        const total = hit.reduce((sum, row) => sum + Number(row.total ?? 0), 0);
        return {
          accuracy: total > 0 ? Math.round((correct / total) * 100) : null,
          count: hit.length,
        };
      };
      const reading = rate(
        (row) => row.skill === 'reading' && row.subject === 'chinese',
      );
      const listening = rate(
        (row) => row.skill === 'listening' && row.subject === 'english',
      );
      const quiz = rate((row) => row.skill === 'quiz');
      const countSkill = (skill: string) =>
        allSessionRows.filter((row) => row.skill === skill).length;
      const weekDates = new Set(taskRows.map((row) => row.date));
      const errorsTotal = Number(errorRows[0]?.total ?? 0);
      const errorsMastered = Number(errorRows[0]?.mastered ?? 0);
      const streak = computeStreak(
        streakRows.map((row) => row.date),
        today,
      );

      return {
        weekStart: weekFrom,
        daysStudied: weekDates.size,
        tasksDone: taskRows.length,
        readingAccuracy: reading.accuracy,
        listeningAccuracy: listening.accuracy,
        quizAccuracy: quiz.accuracy,
        readingCount: countSkill('reading'),
        listeningCount: countSkill('listening'),
        writingCount: countSkill('writing'),
        speakingCount: countSkill('speaking'),
        errorsTotal,
        errorsMastered,
        errorsUnmastered: errorsTotal - errorsMastered,
        errorsByCause: Object.fromEntries(
          causeRows.map((row) => [row.cause, Number(row.n)]),
        ),
        streak,
        points: Number(stateRows[0]?.points ?? 0),
        totalDaysStudied: allTaskRows.length,
        range: { days: bounded, start, end: today },
      };
    } finally {
      conn.release();
    }
  }

  /** 徽章判定：复刻前端 getBadges() 的六条规则，改一处要同步改两处。 */
  async getBadges(userId: number) {
    const stats = await this.getStats(userId);
    const conn = await this.db.pool.getConnection();
    try {
      const [lifetime] = await conn.execute<
        (RowDataPacket & { skill: string; n: number })[]
      >(
        'SELECT skill, COUNT(*) AS n FROM study_sessions WHERE user_id = ? GROUP BY skill',
        [userId],
      );
      const of = (skill: string) =>
        Number(lifetime.find((row) => row.skill === skill)?.n ?? 0);
      const mastered = stats.errorsMastered;
      return [
        {
          id: 'first',
          label: '第一次打卡',
          icon: 'flag-outline',
          hint: '完成今天的第一个任务',
          earned: stats.totalDaysStudied > 0,
        },
        {
          id: 'streak3',
          label: '连续 3 天',
          icon: 'flame-outline',
          hint: '连续 3 天打开学习',
          earned: stats.streak >= 3,
        },
        {
          id: 'reader',
          label: '阅读小侦探',
          icon: 'search-outline',
          hint: '完成 3 次阅读',
          earned: of('reading') >= 3,
        },
        {
          id: 'listener',
          label: '听力小耳朵',
          icon: 'ear-outline',
          hint: '完成 3 次听力',
          earned: of('listening') >= 3,
        },
        {
          id: 'speaker',
          label: '口语小主播',
          icon: 'mic-outline',
          hint: '完成 2 次口语',
          earned: of('speaking') >= 2,
        },
        {
          id: 'master',
          label: '错题消灭者',
          icon: 'sparkles-outline',
          hint: '掌握 3 道错题',
          earned: mastered >= 3,
        },
      ];
    } finally {
      conn.release();
    }
  }

}
