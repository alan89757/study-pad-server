import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { DatabaseService } from '../database/database.service.js';
import { config } from '../config.js';
import { todayKey } from '../study/domain.js';
import {
  DEFAULT_MIX,
  QUESTION_TYPES,
  drawSeed,
  paperCode,
  pickQuestions,
  type DrawCandidate,
  type QuestionType,
} from './domain.js';
import { toAdminDTO, type QuestionDTO } from './questions.service.js';
import type { PaperDrawInput } from './schemas.js';

const SELECT_QUESTION_COLUMNS = `
  q.id, q.code, q.course, q.grade, q.volume, q.unit, q.knowledge, q.textbook,
  q.type, q.stem, q.options, q.answer, q.answer_raw, q.explanation, q.material,
  q.audio_script, q.sort_order, q.batch_id, q.source_row, q.dedup_hash, q.status,
  q.created_at, q.updated_at`;

/** 答题视图要抹掉的字段：答案与解析都不能在提交前下发到端上。 */
const ANSWER_FIELDS = [
  'answer',
  'answerRaw',
  'explanation',
  'audioScript',
] as const;

export function toAnswerView(
  question: QuestionDTO,
): Omit<QuestionDTO, (typeof ANSWER_FIELDS)[number]> {
  const copy = { ...question } as Record<string, unknown>;
  for (const field of ANSWER_FIELDS) delete copy[field];
  return copy as Omit<QuestionDTO, (typeof ANSWER_FIELDS)[number]>;
}

@Injectable()
export class PapersService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * 抽一卷。
   * 同日幂等：同一 (用户,课程,年级,册次) 当天已有 active 卷就直接返回它（reused:true），
   * 否则孩子多点一次会刷出两卷、把「最近 N 天不重复」的账搅乱。
   * redraw=true 时先把旧卷作废再抽新的——作废而非删除，历史成绩还要能追溯。
   */
  async draw(userId: number, input: PaperDrawInput) {
    const limit = input.limit ?? configDrawLimit();
    const excludeDays = input.excludeDays ?? configDrawExcludeDays();
    const minQuestions = input.minQuestions ?? config.DRAW_MIN_QUESTIONS;
    const mix = normalizeMix(input.mix);
    const date = todayKey();

    const scope = [
      userId,
      input.course,
      input.grade,
      input.volume,
      input.unit ?? '',
    ];
    if (!input.redraw) {
      const [existing] = await this.db.pool.query<
        (RowDataPacket & { id: number; code: string })[]
      >(
        `SELECT id, code FROM papers
          WHERE owner_user_id = ? AND course = ? AND grade = ? AND volume = ?
            AND unit = ? AND status = 'active' AND drawn_date = ?
          ORDER BY id DESC LIMIT 1`,
        [...scope, date],
      );
      const hit = existing[0];
      if (hit) {
        const paper = await this.get(userId, hit.code, 'manage');
        return { reused: true, ...paper };
      }
    }

    const pool = await this.candidates(
      userId,
      input,
      excludeDays,
      minQuestions,
    );
    const byType: Record<string, number> = {};
    for (const item of pool) byType[item.type] = (byType[item.type] ?? 0) + 1;
    if (pool.length < minQuestions)
      throw new BadRequestException(
        `题库不足，请先录题：当前可用 ${pool.length} 题（至少需要 ${minQuestions} 题）`,
      );

    const seed = drawSeed({
      course: input.course,
      grade: input.grade,
      volume: input.volume,
      date,
      salt: pool.length,
    });
    const picked = pickQuestions(pool, limit, seed, mix);
    let paperId = 0;
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      if (input.redraw)
        await conn.execute(
          `UPDATE papers SET status = 'void'
            WHERE owner_user_id = ? AND course = ? AND grade = ? AND volume = ?
              AND unit = ? AND status = 'active' AND drawn_date = ?`,
          [...scope, date],
        );
      const [result] = await conn.execute<ResultSetHeader>(
        `INSERT INTO papers
           (owner_user_id, code, course, grade, volume, unit, limit_count, rule,
            question_count, status, drawn_date)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        [
          userId,
          input.course,
          input.grade,
          input.volume,
          input.unit ?? '',
          limit,
          JSON.stringify({
            excludeDays,
            minQuestions,
            mix,
            seed,
            date,
            available: byType,
          }),
          picked.length,
          date,
        ],
      );
      paperId = result.insertId;
      for (const [index, candidate] of picked.entries())
        await conn.execute(
          `INSERT INTO paper_questions (paper_id, question_id, sort_order) VALUES (?, ?, ?)`,
          [result.insertId, candidate.id, index],
        );
      // 编号里带自增 id，只能插入后回填；同一事务内完成，外部看不到空编号的卷。
      await conn.execute('UPDATE papers SET code = ? WHERE id = ?', [
        paperCode(input.course, input.grade, input.volume, result.insertId),
        result.insertId,
      ]);
      await conn.commit();
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }

    const code = paperCode(input.course, input.grade, input.volume, paperId);
    const paper = await this.get(userId, code, 'manage');
    return { reused: false, ...paper };
  }

  /**
   * 候选池。excludeDays>0 时排除最近这些天出现在卷里的题；
   * 排除后不足 minQuestions 就退回不排除（用户要的是「有题做」，不是报错）。
   */
  private async candidates(
    userId: number,
    input: PaperDrawInput,
    excludeDays: number,
    minQuestions: number,
  ): Promise<DrawCandidate[]> {
    const base = [userId, input.course, input.grade, input.volume];
    const unitClause = input.unit ? ' AND unit = ?' : '';
    const params = input.unit ? [...base, input.unit] : base;
    const fetch = async (exclude: boolean) => {
      const [rows] = await this.db.pool.query<
        (RowDataPacket & { id: number; type: QuestionType })[]
      >(
        `SELECT q.id, q.type FROM questions q
          WHERE q.owner_user_id = ? AND q.course = ? AND q.grade = ? AND q.volume = ?
            AND q.status = 'active'${unitClause}
            ${
              exclude
                ? `AND q.id NOT IN (
                     SELECT pq.question_id FROM paper_questions pq
                       JOIN papers p ON p.id = pq.paper_id
                      WHERE p.owner_user_id = q.owner_user_id
                        AND p.course = q.course AND p.grade = q.grade
                        AND p.volume = q.volume
                        AND p.drawn_date > DATE_SUB(CURDATE(), INTERVAL ? DAY))`
                : ''
            }`,
        exclude ? [...params, excludeDays] : params,
      );
      return rows.map((row) => ({ id: Number(row.id), type: row.type }));
    };
    if (excludeDays <= 0) return fetch(false);
    const strict = await fetch(true);
    // 够凑出最小卷就保持「最近 N 天不重复」；不够才放宽，
    // 因为用户要的是「有题做」，而不是一句报错。
    if (strict.length >= minQuestions) return strict;
    const loose = await fetch(false);
    return loose.length > strict.length ? loose : strict;
  }

  async list(
    userId: number,
    query: {
      course?: string;
      grade?: number;
      volume?: number;
      status?: string;
      limit: number;
      offset: number;
    },
  ) {
    const where: string[] = ['owner_user_id = ?'];
    const params: (string | number)[] = [userId];
    for (const [column, value] of [
      ['course', query.course],
      ['grade', query.grade],
      ['volume', query.volume],
      ['status', query.status],
    ] as const) {
      if (value === undefined || value === '') continue;
      where.push(`${column} = ?`);
      params.push(value);
    }
    const [count] = await this.db.pool.execute<
      (RowDataPacket & { total: number })[]
    >(
      `SELECT COUNT(*) AS total FROM papers WHERE ${where.join(' AND ')}`,
      params,
    );
    const [rows] = await this.db.pool.query<
      (RowDataPacket & {
        id: number;
        code: string;
        course: string;
        grade: number;
        volume: number;
        unit: string;
        limit_count: number;
        rule: unknown;
        question_count: number;
        status: string;
        drawn_date: string;
        created_at: string;
      })[]
    >(
      `SELECT id, code, course, grade, volume, unit, limit_count, rule,
              question_count, status, drawn_date, created_at
         FROM papers WHERE ${where.join(' AND ')}
         ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, query.limit, query.offset],
    );
    return {
      total: Number(count[0]?.total ?? 0),
      items: rows.map((row) => ({
        code: row.code,
        course: row.course,
        grade: row.grade,
        volume: row.volume,
        unit: row.unit,
        limitCount: row.limit_count,
        rule: typeof row.rule === 'string' ? JSON.parse(row.rule) : row.rule,
        questionCount: row.question_count,
        status: row.status,
        drawnDate: row.drawn_date,
        createdAt: row.created_at,
      })),
    };
  }

  /** view='answer' 是 App 的答题视图（无答案）；'manage' 给网页管理端。 */
  async get(userId: number, code: string, view: 'manage' | 'answer') {
    const [paper] = await this.db.pool.query<
      (RowDataPacket & {
        id: number;
        code: string;
        course: string;
        grade: number;
        volume: number;
        unit: string;
        limit_count: number;
        rule: unknown;
        question_count: number;
        status: string;
        drawn_date: string;
        created_at: string;
      })[]
    >(
      `SELECT id, code, course, grade, volume, unit, limit_count, rule,
              question_count, status, drawn_date, created_at
         FROM papers WHERE owner_user_id = ? AND code = ?`,
      [userId, code],
    );
    const row = paper[0];
    if (!row) throw new NotFoundException(`卷 ${code} 不存在`);
    const [questions] = await this.db.pool.query<RowDataPacket[]>(
      `SELECT ${SELECT_QUESTION_COLUMNS}, pq.sort_order AS paper_sort
         FROM paper_questions pq JOIN questions q ON q.id = pq.question_id
        WHERE pq.paper_id = ?
        ORDER BY pq.sort_order`,
      [Number(row.id)],
    );
    const items = questions.map((question) => {
      const dto = toAdminDTO({
        ...question,
        sort_order: question.paper_sort,
      } as never);
      return view === 'manage' ? dto : toAnswerView(dto);
    });
    return {
      paper: {
        code: row.code,
        course: row.course,
        grade: row.grade,
        volume: row.volume,
        unit: row.unit,
        limitCount: row.limit_count,
        rule: typeof row.rule === 'string' ? JSON.parse(row.rule) : row.rule,
        questionCount: row.question_count,
        status: row.status,
        drawnDate: row.drawn_date,
        createdAt: row.created_at,
      },
      view,
      items,
    };
  }

  /** 作废而非删除：已下发的卷要留痕，抽卷的「最近 N 天」也靠它。 */
  async invalidate(userId: number, code: string) {
    const [result] = await this.db.pool.execute<ResultSetHeader>(
      `UPDATE papers SET status = 'void' WHERE owner_user_id = ? AND code = ?`,
      [userId, code],
    );
    if (result.affectedRows === 0)
      throw new NotFoundException(`卷 ${code} 不存在`);
    return { code, status: 'void' };
  }
}

/** 配比缺项补 0，全为 0 时退回默认配比，避免抽不出题。 */
function normalizeMix(input?: Partial<Record<QuestionType, number>>) {
  const out: Record<string, number> = {};
  for (const type of QUESTION_TYPES)
    out[type] = input?.[type] ?? DEFAULT_MIX[type];
  return Object.values(out).every((value) => value === 0)
    ? { ...DEFAULT_MIX }
    : out;
}

function configDrawLimit(): number {
  return config.DRAW_LIMIT;
}
function configDrawExcludeDays(): number {
  return config.DRAW_NO_REPEAT_DAYS;
}
