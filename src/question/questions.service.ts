import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { DatabaseService } from '../database/database.service.js';
import {
  dedupHash,
  questionCode,
  splitQuestionCode,
  validateAnswerShape,
  validateOptionsShape,
  type AnswerPayload,
  type QuestionType,
} from './domain.js';
import type { QuestionImportInput, QuestionPatchInput } from './schemas.js';

type Conn = Awaited<ReturnType<DatabaseService['pool']['getConnection']>>;

interface QuestionRow extends RowDataPacket {
  id: number;
  code: string;
  course: string;
  grade: number;
  volume: number;
  unit: string;
  knowledge: string;
  textbook: string;
  type: QuestionType;
  stem: string;
  options: unknown;
  answer: unknown;
  answer_raw: string | null;
  explanation: string | null;
  material: string | null;
  audio_script: string | null;
  sort_order: number;
  batch_id: number | null;
  source_row: number | null;
  dedup_hash: string;
  status: 'active' | 'archived';
  created_at: string;
  updated_at: string;
}

/** mysql2 的 JSON 列在有 dateStrings 时回传字符串，两处都要接住。 */
function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

export interface QuestionDTO {
  code: string;
  course: string;
  grade: number;
  volume: number;
  unit: string;
  knowledge: string;
  textbook: string;
  type: QuestionType;
  stem: string;
  options: { key: string; text: string }[] | null;
  answer: AnswerPayload | null;
  answerRaw: string | null;
  explanation: string | null;
  material: string | null;
  audioScript: string | null;
  sortOrder: number;
  batchId: number | null;
  sourceRow: number | null;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
}

function toDTO(row: QuestionRow): QuestionDTO {
  return {
    code: row.code,
    course: row.course,
    grade: row.grade,
    volume: row.volume,
    unit: row.unit,
    knowledge: row.knowledge,
    textbook: row.textbook,
    type: row.type,
    stem: row.stem,
    options: parseJson<{ key: string; text: string }[] | null>(
      row.options,
      null,
    ),
    answer: parseJson<AnswerPayload | null>(row.answer, null),
    answerRaw: row.answer_raw,
    explanation: row.explanation,
    material: row.material,
    audioScript: row.audio_script,
    sortOrder: row.sort_order,
    batchId: row.batch_id === null ? null : Number(row.batch_id),
    sourceRow: row.source_row,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 管理视图（含答案）。答题视图由 PapersService 负责剥字段，这里不管。 */
export function toAdminDTO(row: QuestionRow): QuestionDTO {
  return toDTO(row);
}

const SELECT_COLUMNS = `
  id, code, course, grade, volume, unit, knowledge, textbook, type, stem,
  options, answer, answer_raw, explanation, material, audio_script,
  sort_order, batch_id, source_row, dedup_hash, status, created_at, updated_at`;

@Injectable()
export class QuestionsService {
  constructor(private readonly db: DatabaseService) {}

  // ------------------------------------------------------------------ 导入

  /**
   * 一个文件 = 一个批次 = 一个（课程,年级,册次）。整批在同一事务里落库：
   * 要么全进要么全不动，避免「Excel 导到第 37 行报错，前 36 行成了垃圾」。
   * 重复判定走 questions 上的唯一键 uq_questions_dedup，
   * 所以并发导入同一份文件也不会插出两道重复题。
   */
  async import(userId: number, input: QuestionImportInput) {
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [batch] = await conn.execute<ResultSetHeader>(
        `INSERT INTO import_batches
           (owner_user_id, source_filename, source_kind, course, grade, volume,
            unit, knowledge, textbook, total_rows)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          input.source.filename,
          input.source.kind,
          input.course,
          input.grade,
          input.volume,
          input.unit,
          input.knowledge,
          input.textbook,
          input.questions.length,
        ],
      );
      const batchId = batch.insertId;
      let seq = await this.currentSeq(
        conn,
        input.course,
        input.grade,
        input.volume,
      );

      const items: {
        sourceRow: number | null;
        code: string | null;
        status: 'inserted' | 'updated' | 'skipped' | 'failed';
        reason?: string;
      }[] = [];
      let inserted = 0;
      let updated = 0;
      let skipped = 0;
      let failed = 0;

      for (const [index, question] of input.questions.entries()) {
        const hash = dedupHash({
          course: input.course,
          grade: input.grade,
          volume: input.volume,
          type: question.type,
          stem: question.stem,
          answer: (question.answer as AnswerPayload | null) ?? null,
        });
        try {
          const [existing] = await conn.execute<
            (RowDataPacket & { id: number; code: string })[]
          >(
            `SELECT id, code FROM questions
              WHERE owner_user_id = ? AND course = ? AND grade = ? AND volume = ?
                AND dedup_hash = ?`,
            [userId, input.course, input.grade, input.volume, hash],
          );
          const hit = existing[0];
          if (hit) {
            if (input.onDuplicate === 'overwrite') {
              await conn.execute(
                `UPDATE questions
                    SET unit = ?, knowledge = ?, textbook = ?, options = ?,
                        answer = ?, answer_raw = ?, explanation = ?, material = ?,
                        audio_script = ?, sort_order = ?, batch_id = ?,
                        source_row = ?, updated_at = UTC_TIMESTAMP(3)
                  WHERE id = ?`,
                [
                  question.unit ?? input.unit,
                  question.knowledge ?? input.knowledge,
                  question.textbook ?? input.textbook,
                  question.options ? JSON.stringify(question.options) : null,
                  question.answer ? JSON.stringify(question.answer) : null,
                  question.answerRaw ?? null,
                  question.explanation ?? null,
                  question.material ?? null,
                  question.audioScript ?? null,
                  question.sortOrder ?? index,
                  batchId,
                  question.sourceRow ?? null,
                  hit.id,
                ],
              );
              updated += 1;
              items.push({
                sourceRow: question.sourceRow ?? null,
                code: hit.code,
                status: 'updated',
              });
            } else {
              skipped += 1;
              items.push({
                sourceRow: question.sourceRow ?? null,
                code: hit.code,
                status: 'skipped',
                reason: `与已有题目 ${hit.code} 重复`,
              });
            }
            continue;
          }

          seq += 1;
          const code = questionCode(
            input.course,
            input.grade,
            input.volume,
            seq,
          );
          await conn.execute(
            `INSERT INTO questions
               (code, owner_user_id, course, grade, volume, unit, knowledge, textbook,
                type, stem, options, answer, answer_raw, explanation, material,
                audio_script, sort_order, batch_id, source_row, dedup_hash, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
            [
              code,
              userId,
              input.course,
              input.grade,
              input.volume,
              question.unit ?? input.unit,
              question.knowledge ?? input.knowledge,
              question.textbook ?? input.textbook,
              question.type,
              question.stem,
              question.options ? JSON.stringify(question.options) : null,
              question.answer ? JSON.stringify(question.answer) : null,
              question.answerRaw ?? null,
              question.explanation ?? null,
              question.material ?? null,
              question.audioScript ?? null,
              question.sortOrder ?? index,
              batchId,
              question.sourceRow ?? null,
              hash,
            ],
          );
          inserted += 1;
          items.push({
            sourceRow: question.sourceRow ?? null,
            code,
            status: 'inserted',
          });
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'ER_DUP_ENTRY') {
            // 并发导入撞唯一键：当作重复处理，不让整批回滚。
            skipped += 1;
            items.push({
              sourceRow: question.sourceRow ?? null,
              code: null,
              status: 'skipped',
              reason: '已有相同内容的题目（并发导入）',
            });
            seq -= 1;
            continue;
          }
          failed += 1;
          items.push({
            sourceRow: question.sourceRow ?? null,
            code: null,
            status: 'failed',
            reason: `入库失败：${(error as Error).message}`,
          });
        }
      }

      await conn.execute(
        `UPDATE import_batches
            SET inserted = ?, updated = ?, skipped = ?, failed = ?
          WHERE id = ?`,
        [inserted, updated, skipped, failed, batchId],
      );
      // 一道有效题都没落库就别留空批次，否则批次列表里全是垃圾行。
      if (inserted + updated + skipped === 0) {
        await conn.execute('DELETE FROM import_batches WHERE id = ?', [
          batchId,
        ]);
        await conn.commit();
        throw new BadRequestException(
          '没有任何题目被导入，请检查表格内容或解析结果',
        );
      }
      await conn.commit();
      return {
        batchId,
        totalRows: input.questions.length,
        inserted,
        updated,
        skipped,
        failed,
        items,
      };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  /** 同 (course,grade,volume) 内当前最大序号。编号取的是最后一段，课程名带下划线也不怕。 */
  private async currentSeq(
    conn: Conn,
    course: string,
    grade: number,
    volume: number,
  ): Promise<number> {
    const [rows] = await conn.execute<(RowDataPacket & { seq: number })[]>(
      `SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(code, '_', -1) AS UNSIGNED)), 0) AS seq
         FROM questions WHERE course = ? AND grade = ? AND volume = ?`,
      [course, grade, volume],
    );
    return Number(rows[0]?.seq ?? 0);
  }

  // ------------------------------------------------------------------ 查询

  async list(
    userId: number,
    query: {
      course?: string;
      grade?: number;
      volume?: number;
      unit?: string;
      type?: string;
      knowledge?: string;
      status?: string;
      batchId?: number;
      q?: string;
      limit: number;
      offset: number;
    },
  ) {
    const where: string[] = ['owner_user_id = ?'];
    const params: (string | number)[] = [userId];
    const exact = [
      ['course', query.course],
      ['grade', query.grade],
      ['volume', query.volume],
      ['unit', query.unit],
      ['type', query.type],
      ['knowledge', query.knowledge],
      ['status', query.status],
      ['batch_id', query.batchId],
    ] as const;
    for (const [column, value] of exact) {
      if (value === undefined || value === '') continue;
      where.push(`${column} = ?`);
      params.push(value);
    }
    if (query.q) {
      where.push('(stem LIKE ? OR explanation LIKE ? OR knowledge LIKE ?)');
      const like = `%${query.q.replace(/[%_]/g, '\\$&')}%`;
      params.push(like, like, like);
    }
    const [countRows] = await this.db.pool.execute<
      (RowDataPacket & { total: number })[]
    >(
      `SELECT COUNT(*) AS total FROM questions WHERE ${where.join(' AND ')}`,
      params,
    );
    const [rows] = await this.db.pool.query<QuestionRow[]>(
      // 先按批次、再按批次内的录入顺序：否则第二批的 sort_order 从 0 重新开始，
      // 会和第一批交错，看着像编号乱了。无批次的行（手工建）排在最前。
      `SELECT ${SELECT_COLUMNS} FROM questions
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(batch_id, 0) ASC, sort_order ASC, id ASC
        LIMIT ? OFFSET ?`,
      [...params, query.limit, query.offset],
    );
    return { total: Number(countRows[0]?.total ?? 0), items: rows.map(toDTO) };
  }

  /** 列表页筛选控件用：某册下已有过的章节与知识点（按首次出现排序）。 */
  async facets(userId: number, course: string, grade: number, volume: number) {
    const [units, knowledge] = await Promise.all([
      this.db.pool.query<(RowDataPacket & { unit: string; n: number })[]>(
        `SELECT unit, COUNT(*) AS n FROM questions
          WHERE owner_user_id = ? AND course = ? AND grade = ? AND volume = ?
            AND status = 'active' AND unit <> ''
          GROUP BY unit ORDER BY MIN(id) ASC`,
        [userId, course, grade, volume],
      ),
      this.db.pool.query<(RowDataPacket & { knowledge: string; n: number })[]>(
        `SELECT knowledge, COUNT(*) AS n FROM questions
          WHERE owner_user_id = ? AND course = ? AND grade = ? AND volume = ?
            AND status = 'active' AND knowledge <> ''
          GROUP BY knowledge ORDER BY MIN(id) ASC`,
        [userId, course, grade, volume],
      ),
    ]);
    return {
      units: units[0].map((row) => ({ unit: row.unit, count: Number(row.n) })),
      knowledge: knowledge[0].map((row) => ({
        knowledge: row.knowledge,
        count: Number(row.n),
      })),
    };
  }

  async get(userId: number, code: string): Promise<QuestionDTO> {
    const [rows] = await this.db.pool.query<QuestionRow[]>(
      `SELECT ${SELECT_COLUMNS} FROM questions WHERE owner_user_id = ? AND code = ?`,
      [userId, code],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException(`题目 ${code} 不存在`);
    return toDTO(row);
  }

  // ------------------------------------------------------------------ 编辑

  async patch(userId: number, code: string, input: QuestionPatchInput) {
    const [found] = await this.db.pool.execute<
      (RowDataPacket & {
        id: number;
        type: QuestionType;
        options: unknown;
        answer: unknown;
      })[]
    >(
      'SELECT id, type, options, answer FROM questions WHERE owner_user_id = ? AND code = ?',
      [userId, code],
    );
    const row = found[0];
    if (!row) throw new NotFoundException(`题目 ${code} 不存在`);

    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    // options/answer 是 JSON 列，mysql2 的 execute 只接标量，所以在这里就先序列化。
    const put = (column: string, value: unknown, json = false) => {
      sets.push(`${column} = ?`);
      if (json && value !== null && value !== undefined)
        params.push(JSON.stringify(value));
      else
        params.push(
          value === undefined || value === null
            ? null
            : (value as string | number),
        );
    };
    if (input.type !== undefined) put('type', input.type);
    if (input.stem !== undefined) put('stem', input.stem);
    if (input.options !== undefined) put('options', input.options, true);
    if (input.answer !== undefined) put('answer', input.answer, true);
    if (input.answerRaw !== undefined) put('answer_raw', input.answerRaw);
    if (input.explanation !== undefined) put('explanation', input.explanation);
    if (input.material !== undefined) put('material', input.material);
    if (input.audioScript !== undefined) put('audio_script', input.audioScript);
    // unit / knowledge / textbook 三列是 NOT NULL DEFAULT ''，
    // 客户端传 null 只能落成空串，否则会撞约束掉 500。
    if (input.unit !== undefined) put('unit', input.unit ?? '');
    if (input.knowledge !== undefined) put('knowledge', input.knowledge ?? '');
    if (input.textbook !== undefined) put('textbook', input.textbook ?? '');
    if (input.sortOrder !== undefined) put('sort_order', input.sortOrder);
    if (input.status !== undefined) put('status', input.status);
    if (sets.length === 0) throw new BadRequestException('没有要修改的字段');

    // 编辑可以只改题型或只改答案，所以必须拿合并后的最终形态再校验一次，
    // 否则能把 single 改成 essay 却留下选项，撞上表级 CHECK 变成 500。
    const type = input.type ?? row.type;
    const options =
      input.options !== undefined
        ? input.options
        : parseJson<{ key: string; text: string }[] | null>(row.options, null);
    const answer =
      input.answer !== undefined
        ? input.answer
        : parseJson<AnswerPayload | null>(row.answer, null);
    const optionCheck = validateOptionsShape(type, options ?? []);
    if (!optionCheck.ok)
      throw new BadRequestException({
        message: optionCheck.message,
        errors: [{ path: optionCheck.path, message: optionCheck.message }],
      });
    const answerCheck = validateAnswerShape(
      type,
      (options ?? []).map((item) => item.key),
      answer,
    );
    if (!answerCheck.ok)
      throw new BadRequestException({
        message: answerCheck.message,
        errors: [{ path: answerCheck.path, message: answerCheck.message }],
      });

    sets.push('dedup_hash = ?');
    params.push(
      dedupHash({
        course: splitQuestionCode(code)?.course ?? '',
        grade: splitQuestionCode(code)?.grade ?? 0,
        volume: splitQuestionCode(code)?.volume ?? 0,
        type,
        stem: input.stem ?? (await this.stemOf(userId, code)),
        answer,
      }),
    );
    sets.push('updated_at = UTC_TIMESTAMP(3)');
    try {
      await this.db.pool.execute(
        `UPDATE questions SET ${sets.join(', ')} WHERE owner_user_id = ? AND code = ?`,
        [...params, userId, code],
      );
    } catch (error) {
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY')
        throw new ConflictException('改完的内容与题库里另一道题完全相同');
      throw error;
    }
    return this.get(userId, code);
  }

  private async stemOf(userId: number, code: string): Promise<string> {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & { stem: string })[]
    >('SELECT stem FROM questions WHERE owner_user_id = ? AND code = ?', [
      userId,
      code,
    ]);
    return rows[0]?.stem ?? '';
  }

  /**
   * 删除。默认软删（status='archived'）：历史卷要仍能完整显示。
   * hard=true 只对「从未进过任何卷」的题开放，否则 409——
   * paper_questions 上的 FK 是 RESTRICT，兜住并发漏网。
   */
  async remove(userId: number, code: string, hard: boolean) {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & { id: number; status: string })[]
    >('SELECT id, status FROM questions WHERE owner_user_id = ? AND code = ?', [
      userId,
      code,
    ]);
    const row = rows[0];
    if (!row) throw new NotFoundException(`题目 ${code} 不存在`);
    if (hard) {
      const [refs] = await this.db.pool.execute<
        (RowDataPacket & { n: number })[]
      >('SELECT COUNT(*) AS n FROM paper_questions WHERE question_id = ?', [
        row.id,
      ]);
      if (Number(refs[0]?.n ?? 0) > 0)
        throw new ConflictException(
          `题目 ${code} 已出现在 ${refs[0].n} 张卷里，只能软删（archived）`,
        );
      await this.db.pool.execute('DELETE FROM questions WHERE id = ?', [
        row.id,
      ]);
      return { code, mode: 'deleted' as const };
    }
    await this.db.pool.execute(
      `UPDATE questions SET status = 'archived', updated_at = UTC_TIMESTAMP(3)
        WHERE id = ?`,
      [row.id],
    );
    return { code, mode: 'archived' as const };
  }

  async removeMany(userId: number, codes: string[], hard: boolean) {
    const deleted: string[] = [];
    const archived: string[] = [];
    const refused: { code: string; reason: string }[] = [];
    for (const code of codes) {
      try {
        const result = await this.remove(userId, code, hard);
        (result.mode === 'deleted' ? deleted : archived).push(code);
      } catch (error) {
        refused.push({
          code,
          reason: error instanceof Error ? error.message : '未知错误',
        });
      }
    }
    return { deleted, archived, refused };
  }

  // ------------------------------------------------------------------ 批次

  async listBatches(userId: number) {
    const [rows] = await this.db.pool.query<
      (RowDataPacket & {
        id: number;
        source_filename: string;
        source_kind: string;
        course: string;
        grade: number;
        volume: number;
        unit: string;
        total_rows: number;
        inserted: number;
        updated: number;
        skipped: number;
        failed: number;
        created_at: string;
      })[]
    >(
      `SELECT id, source_filename, source_kind, course, grade, volume, unit,
              total_rows, inserted, updated, skipped, failed, created_at
         FROM import_batches WHERE owner_user_id = ?
         ORDER BY id DESC LIMIT 200`,
      [userId],
    );
    return {
      items: rows.map((row) => ({
        id: Number(row.id),
        sourceFilename: row.source_filename,
        sourceKind: row.source_kind,
        course: row.course,
        grade: row.grade,
        volume: row.volume,
        unit: row.unit,
        totalRows: row.total_rows,
        inserted: row.inserted,
        updated: row.updated,
        skipped: row.skipped,
        failed: row.failed,
        createdAt: row.created_at,
      })),
    };
  }

  /**
   * 整批撤销：批次里创建的题一律软删，不动题目本身以外的数据。
   * 之所以不物理删：题可能已经被抽进某张卷，删了历史卷就残缺。
   */
  async removeBatch(userId: number, batchId: number) {
    const [batch] = await this.db.pool.execute<
      (RowDataPacket & { id: number })[]
    >('SELECT id FROM import_batches WHERE owner_user_id = ? AND id = ?', [
      userId,
      batchId,
    ]);
    if (!batch[0]) throw new NotFoundException(`批次 ${batchId} 不存在`);
    const [result] = await this.db.pool.execute<ResultSetHeader>(
      `UPDATE questions SET status = 'archived', updated_at = UTC_TIMESTAMP(3)
        WHERE owner_user_id = ? AND batch_id = ? AND status = 'active'`,
      [userId, batchId],
    );
    await this.db.pool.execute(
      'UPDATE import_batches SET inserted = 0, updated = 0 WHERE id = ?',
      [batchId],
    );
    return { batchId, archived: result.affectedRows };
  }

  async listSubjects() {
    const [rows] = await this.db.pool.query<
      (RowDataPacket & { code: string; label: string; enabled: number })[]
    >('SELECT code, label, enabled FROM subjects ORDER BY sort_order, code');
    return {
      items: rows.map((row) => ({
        code: row.code,
        label: row.label,
        enabled: row.enabled === 1,
      })),
    };
  }
}
