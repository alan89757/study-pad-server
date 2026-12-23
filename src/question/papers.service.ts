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
  gradeQuestion,
  paperCode,
  pickQuestions,
  type DrawCandidate,
  type QuestionType,
} from './domain.js';
import { toAdminDTO, type QuestionDTO } from './questions.service.js';
import type { PaperDrawInput, PaperSubmitInput } from './schemas.js';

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
        // 抽卷一律返回答题视图：判分在服务端（见 submit），
        // 抽卷时把答案一起发下去等于把 submit 的意义抹掉。
        const paper = await this.get(userId, hit.code, 'answer');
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
    const paper = await this.get(userId, code, 'answer');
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
      items: rows.map((row) => toPaperShape(row)),
    };
  }

  /** view='answer' 是 App 的答题视图（无答案）；'manage' 给网页管理端。 */
  /**
   * 卷内题目（管理视图形状，含答案）。sortOrder 取的是卷内顺序，
   * 不是题目自己在题库里的顺序——同一道题出现在两张卷里可以排不同位置。
   */
  private async paperQuestions(paperId: number): Promise<QuestionDTO[]> {
    const [questions] = await this.db.pool.query<RowDataPacket[]>(
      `SELECT ${SELECT_QUESTION_COLUMNS}, pq.sort_order AS paper_sort
         FROM paper_questions pq JOIN questions q ON q.id = pq.question_id
        WHERE pq.paper_id = ?
        ORDER BY pq.sort_order`,
      [paperId],
    );
    return questions.map((question) =>
      toAdminDTO({ ...question, sort_order: question.paper_sort } as never),
    );
  }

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
    const items = (await this.paperQuestions(Number(row.id))).map((dto) =>
      view === 'manage' ? dto : toAnswerView(dto),
    );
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

  /**
   * 交卷并服务端判分。一张卷只有一份成绩：
   * App 断网重放、换设备重复交，都命中 uq_paper_submissions_paper 后
   * 原样返回首次那份（reused:true），不会重判、不会把成绩算歪。
   * 响应把正确答案与解析一并回传——那是 App 之后能做错题重做的前提，
   * 而此刻孩子已经答完，下发答案不再等于抄答案。
   */
  async submit(userId: number, code: string, input: PaperSubmitInput) {
    const [paperRows] = await this.db.pool.query<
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
    const paperRow = paperRows[0];
    if (!paperRow) throw new NotFoundException(`卷 ${code} 不存在`);

    const stored = await this.loadSubmission(paperRow.id);
    if (stored)
      return {
        paper: toPaperShape(paperRow),
        reused: true,
        ...stored,
      };

    // 判分要答案，只能取管理形状的题目；这份 items 不出现在任何响应里。
    const items = await this.paperQuestions(paperRow.id);
    const attempts = new Map(input.answers.map((item) => [item.code, item]));
    const unknown = input.answers
      .filter((item) => !items.some((q) => q.code === item.code))
      .map((item) => item.code);
    if (unknown.length > 0)
      throw new BadRequestException(
        `这些题不在卷 ${code} 里：${unknown.slice(0, 5).join('、')}`,
      );

    let correct = 0;
    let total = 0;
    let skipped = 0;
    // 逐题结果按卷内顺序，且以「卷有哪些题」为准——
    // App 漏传某题（崩在半路）时它仍在结果里，判为未作答。
    const results = items.map((question) => {
      const attempt = attempts.get(question.code);
      const outcome = gradeQuestion(
        question.type,
        question.answer,
        attempt?.answer ?? undefined,
      );
      if (outcome.gradable) {
        total += 1;
        if (outcome.correct) correct += 1;
      } else skipped += 1;
      return {
        code: question.code,
        type: question.type,
        given: attempt?.answer ?? null,
        self: attempt?.self?.passed ?? null,
        gradable: outcome.gradable,
        correct: outcome.correct,
        answer: question.answer,
        answerRaw: question.answerRaw,
        explanation: question.explanation,
      };
    });

    const gradedDate = todayKey();
    try {
      await this.db.pool.execute(
        `INSERT INTO paper_submissions
           (paper_id, user_id, submission_id, correct, total, skipped,
            graded_date, results)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          paperRow.id,
          userId,
          input.submissionId,
          correct,
          total,
          skipped,
          gradedDate,
          JSON.stringify(results),
        ],
      );
    } catch (error) {
      // 并发重复交卷：另一个请求先落库了，返回它那一份，保持幂等。
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
        const raced = await this.loadSubmission(paperRow.id);
        if (raced) return { paper: toPaperShape(paperRow), reused: true, ...raced };
      }
      throw error;
    }

    return {
      paper: toPaperShape(paperRow),
      reused: false,
      submissionId: input.submissionId,
      correct,
      total,
      skipped,
      gradedDate,
      results,
    };
  }

  /** 已有成绩就读回来，不重判。results 落库时是 JSON 文本，取出后原样回传。 */
  private async loadSubmission(paperId: number) {
    const [rows] = await this.db.pool.query<
      (RowDataPacket & {
        submission_id: string;
        correct: number;
        total: number;
        skipped: number;
        graded_date: string;
        results: unknown;
      })[]
    >(
      `SELECT submission_id, correct, total, skipped, graded_date, results
         FROM paper_submissions WHERE paper_id = ?`,
      [paperId],
    );
    const row = rows[0];
    if (!row) return null;
    const parsed =
      typeof row.results === 'string' ? JSON.parse(row.results) : row.results;
    return {
      submissionId: row.submission_id,
      correct: Number(row.correct),
      total: Number(row.total),
      skipped: Number(row.skipped),
      gradedDate: row.graded_date,
      results: Array.isArray(parsed) ? parsed : [],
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

/** papers 行 → 对外 paper 形状（rule 是 JSON 列，驱动可能给对象也可能给文本）。 */
function toPaperShape(row: {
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
}) {
  return {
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
  };
}

function configDrawLimit(): number {
  return config.DRAW_LIMIT;
}
function configDrawExcludeDays(): number {
  return config.DRAW_NO_REPEAT_DAYS;
}
