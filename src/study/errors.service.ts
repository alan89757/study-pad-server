import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { config } from '../config.js';
import { signFileAccess } from '../common/tokens.js';
import { DatabaseService } from '../database/database.service.js';
import {
  MASTER_STREAK,
  POINTS,
  pointRef,
  toIsoFromSql,
  toSqlDateTime,
} from './domain.js';
import type { ErrorCreateInput, ReviewInput } from './schemas.js';

type Conn = Awaited<ReturnType<DatabaseService['pool']['getConnection']>>;

interface ErrorRow extends RowDataPacket {
  id: string;
  kind: 'photo' | 'question';
  subject: 'chinese' | 'english' | 'math';
  unit: string;
  cause: string;
  source_label: string;
  note: string | null;
  review_count: number;
  correct_streak: number;
  mastered: number;
  created_at: string;
  updated_at: string;
  last_reviewed_at: string | null;
  question_kind: string | null;
  prompt: string | null;
  options: unknown;
  answer_index: number | null;
  acceptable: unknown;
  explanation: string | null;
  context: string | null;
  audio_script: string | null;
  skill: string | null;
  file_id: string | number | null;
}

function jsonOr<T>(value: unknown, fallback: T): T {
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

/** 图片真实类型嗅探：只认文件头，不信客户端声明的 MIME。 */
export function sniffImage(buffer: Buffer): {
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  width?: number;
  height?: number;
} | null {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  )
    return { mime: 'image/jpeg', ...jpegSize(buffer) };
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  )
    return {
      mime: 'image/png',
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return { mime: 'image/webp' };
  return null;
}

/** 扫 SOF0/SOF2 段拿宽高；解析失败不算错，宽高仅作展示信息。 */
function jpegSize(buffer: Buffer): { width?: number; height?: number } {
  try {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        ![0xc4, 0xc8, 0xcc].includes(marker)
      )
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      offset += 2 + length;
    }
  } catch {
    /* 结构异常时忽略尺寸 */
  }
  return {};
}

@Injectable()
export class ErrorsService {
  constructor(private readonly db: DatabaseService) {}

  /** 供客户端交给 <Image> 使用：返回带签名的相对路径。 */
  async signedPhotoPath(userId: number, errorId: number | string) {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & { file_id: number | null })[]
    >('SELECT file_id FROM study_errors WHERE user_id = ? AND id = ?', [
      userId,
      String(errorId),
    ]);
    if (rows.length === 0) throw new NotFoundException('错题不存在');
    const fileId = rows[0].file_id;
    if (fileId === null) return null;
    const signed = signFileAccess(
      Number(fileId),
      config.FILE_URL_TTL_SECONDS,
      config.API_KEY,
    );
    return signed
      ? `/files/${fileId}?exp=${signed.exp}&sig=${signed.sig}`
      : `/files/${fileId}`;
  }

  private mapRow(row: ErrorRow) {
    return {
      id: row.id,
      kind: row.kind,
      subject: row.subject,
      /** 命中标题库时的业务编号（math_4_1_0001）；拍照录题或历史数据为空。 */
      questionCode:
        (row as { question_code?: string | null }).question_code ?? undefined,
      unit: row.unit,
      cause: row.cause,
      sourceLabel: row.source_label,
      note: row.note ?? undefined,
      reviewCount: Number(row.review_count),
      correctStreak: Number(row.correct_streak),
      mastered: row.mastered === 1,
      createdAt: toIsoFromSql(row.created_at) ?? row.created_at,
      updatedAt: toIsoFromSql(row.updated_at) ?? row.updated_at,
      lastReviewedAt: toIsoFromSql(row.last_reviewed_at) ?? undefined,
      ...(row.kind === 'question'
        ? {
            questionKind: row.question_kind,
            prompt: row.prompt,
            options: jsonOr<string[] | undefined>(row.options, undefined),
            answerIndex: row.answer_index ?? undefined,
            acceptable: jsonOr<string[] | undefined>(row.acceptable, undefined),
            explanation: row.explanation ?? '',
            context: row.context ?? undefined,
            audioScript: row.audio_script ?? undefined,
            skill: row.skill,
          }
        : {}),
      fileId: row.file_id === null ? undefined : Number(row.file_id),
      hasPhoto: row.file_id !== null,
    };
  }

  async requireOwnership(userId: number, id: string) {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & { id: string })[]
    >('SELECT id FROM study_errors WHERE user_id = ? AND id = ?', [userId, id]);
    if (rows.length === 0) throw new NotFoundException('错题不存在');
  }

  async list(userId: number, filter: { mastered?: string; subject?: string }) {
    const where = ['user_id = ?'];
    const params: (string | number)[] = [userId];
    if (filter.mastered === '0' || filter.mastered === '1') {
      where.push('mastered = ?');
      params.push(Number(filter.mastered));
    }
    if (filter.subject === 'chinese' || filter.subject === 'english') {
      where.push('subject = ?');
      params.push(filter.subject);
    }
    const [rows] = await this.db.pool.execute<ErrorRow[]>(
      `SELECT * FROM study_errors WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(last_reviewed_at, created_at) ASC, id ASC`,
      params,
    );
    return rows.map((row) => this.mapRow(row));
  }

  /**
   * 新增题目错题。复刻前端 addQuestionError 的语义：同 id 已存在时
   * 不新建，而是把 streak/mastered 清零（重做又错要重新计）。
   */
  async upsert(userId: number, input: ErrorCreateInput) {
    const now = new Date();
    const createdAt = input.createdAt ?? now.toISOString();
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [existing] = await conn.execute<(RowDataPacket & { id: string })[]>(
        'SELECT id FROM study_errors WHERE user_id = ? AND id = ?',
        [userId, input.id],
      );
      if (existing.length > 0) {
        await conn.execute(
          `UPDATE study_errors
              SET correct_streak = 0, mastered = 0, cause = COALESCE(NULLIF(cause,''),'待分析'),
                  updated_at = ?
            WHERE user_id = ? AND id = ?`,
          [toSqlDateTime(now), userId, input.id],
        );
        await conn.commit();
        return { created: false, id: input.id };
      }
      const isQuestion = input.kind === 'question';
      // question_code 有外键，指向不存在的题会撞约束；这里当作「没有题源」静默降级，
      // 因为错题本身是孩子的学习记录，不能因为一个可选的链接字段而写不进去。
      let questionCode: string | null = input.questionCode ?? null;
      if (questionCode) {
        const [linked] = await conn.execute<
          (RowDataPacket & { code: string })[]
        >('SELECT code FROM questions WHERE code = ?', [questionCode]);
        if (linked.length === 0) questionCode = null;
      }
      const [result] = await conn.execute<ResultSetHeader>(
        `INSERT INTO study_errors
           (user_id, id, kind, subject, question_code, unit, cause, source_label, note,
            created_at, updated_at,
            question_kind, prompt, options, answer_index, acceptable,
            explanation, context, audio_script, skill)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          input.id,
          input.kind,
          input.subject,
          questionCode,
          input.unit,
          input.cause ?? '待分析',
          input.sourceLabel,
          input.note ?? null,
          toSqlDateTime(createdAt),
          toSqlDateTime(now),
          isQuestion ? (input.questionKind ?? null) : null,
          isQuestion ? (input.prompt ?? null) : null,
          isQuestion && input.options ? JSON.stringify(input.options) : null,
          isQuestion ? (input.answerIndex ?? null) : null,
          isQuestion && input.acceptable
            ? JSON.stringify(input.acceptable)
            : null,
          isQuestion ? (input.explanation ?? '') : null,
          isQuestion ? (input.context ?? null) : null,
          isQuestion ? (input.audioScript ?? null) : null,
          isQuestion ? (input.skill ?? null) : null,
        ],
      );
      await conn.commit();
      return { created: result.affectedRows === 1, id: input.id };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  async patch(
    userId: number,
    id: string,
    input: { cause?: string; note?: string | null; mastered?: boolean },
  ) {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (input.cause !== undefined) {
      sets.push('cause = ?');
      params.push(input.cause);
    }
    if (input.note !== undefined) {
      sets.push('note = ?');
      params.push(input.note);
    }
    if (input.mastered !== undefined) {
      // 手工标记掌握要一并把连对计数抬到位，否则后续重做会重复发分。
      sets.push('mastered = ?', 'correct_streak = ?');
      params.push(input.mastered ? 1 : 0, input.mastered ? MASTER_STREAK : 0);
    }
    if (sets.length === 0) throw new BadRequestException('没有要修改的字段');
    sets.push('updated_at = UTC_TIMESTAMP(3)');
    const [result] = await this.db.pool.execute<ResultSetHeader>(
      `UPDATE study_errors SET ${sets.join(', ')} WHERE user_id = ? AND id = ?`,
      [...params, userId, id],
    );
    if (result.affectedRows === 0) throw new NotFoundException('错题不存在');
    return { success: true };
  }

  /** 删除错题 → 账本事件随之撤销 → 文件按引用计数清理。 */
  async remove(userId: number, id: string) {
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute<
        (RowDataPacket & { file_id: number | null })[]
      >('SELECT file_id FROM study_errors WHERE user_id = ? AND id = ?', [
        userId,
        id,
      ]);
      if (rows.length === 0) {
        await conn.rollback();
        throw new NotFoundException('错题不存在');
      }
      const fileId = rows[0].file_id;
      // 必须**先**回收积分再删错题：study_error_reviews 对 study_errors 是
      // ON DELETE CASCADE，一旦删了错题行， reviews 连带消失，
      // 之后再按 reviews 找 ref_id 就什么都查不到，分数永久留在账上。
      const reclaim = `
        DELETE FROM study_point_events
         WHERE user_id = ? AND ref_id IN (
           SELECT CONCAT(?, id) FROM study_error_reviews
            WHERE user_id = ? AND error_id = ?
         )`;
      await conn.execute(reclaim, [userId, 'review:', userId, id]);
      await conn.execute(reclaim, [userId, 'master:', userId, id]);
      await conn.execute(
        'DELETE FROM study_errors WHERE user_id = ? AND id = ?',
        [userId, id],
      );
      let fileRemoved = false;
      if (fileId !== null) {
        const [stillUsed] = await conn.execute<
          (RowDataPacket & { n: number })[]
        >(
          'SELECT COUNT(*) AS n FROM study_errors WHERE user_id = ? AND file_id = ?',
          [userId, fileId],
        );
        if (Number(stillUsed[0]?.n ?? 0) === 0) {
          const [files] = await conn.execute<
            (RowDataPacket & { stored_name: string })[]
          >('SELECT stored_name FROM study_files WHERE id = ?', [fileId]);
          if (files.length > 0) {
            await conn.execute('DELETE FROM study_files WHERE id = ?', [
              fileId,
            ]);
            fileRemoved = true;
            await this.unlink(files[0].stored_name);
          }
        }
      }
      // 账本事件已回收，必须同步物化余额，否则快照里的 points 是旧值。
      const points = await this.recompute(conn, userId);
      await conn.commit();
      return { success: true, fileRemoved, points };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  /**
   * 记录一次重做。客户端已算好 reviewCount / correctStreak / mastered，
   * 服务端照此落库，并按幂等键发分（答对 +5，因这次而掌握再 +10）。
   */
  async review(userId: number, errorId: string, input: ReviewInput) {
    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute<(RowDataPacket & { id: string })[]>(
        'SELECT id FROM study_errors WHERE user_id = ? AND id = ?',
        [userId, errorId],
      );
      if (rows.length === 0) {
        await conn.rollback();
        throw new NotFoundException('错题不存在');
      }
      const [inserted] = await conn.execute<ResultSetHeader>(
        `INSERT IGNORE INTO study_error_reviews
           (user_id, id, error_id, correct, review_count, correct_streak,
            mastered, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          input.id,
          errorId,
          input.correct ? 1 : 0,
          input.reviewCount,
          input.correctStreak,
          input.mastered ? 1 : 0,
          toSqlDateTime(input.reviewedAt),
        ],
      );
      let granted = 0;
      if (inserted.affectedRows > 0 && input.correct) {
        await conn.execute(
          `UPDATE study_errors
              SET review_count = ?, correct_streak = ?, mastered = ?,
                  last_reviewed_at = ?, updated_at = UTC_TIMESTAMP(3)
            WHERE user_id = ? AND id = ?`,
          [
            input.reviewCount,
            input.correctStreak,
            input.mastered ? 1 : 0,
            toSqlDateTime(input.reviewedAt),
            userId,
            errorId,
          ],
        );
        if (
          await this.grantEvent(
            conn,
            userId,
            pointRef.review(input.id),
            POINTS.reviewCorrect,
            'review_correct',
          )
        )
          granted += POINTS.reviewCorrect;
        // 掌握奖励只在这次重做真正跨过阈值时发，重复上行不会二次加分。
        if (
          input.mastered &&
          (await this.grantEvent(
            conn,
            userId,
            pointRef.mastered(input.id),
            POINTS.reviewMastered,
            'review_mastered',
          ))
        )
          granted += POINTS.reviewMastered;
      } else if (inserted.affectedRows > 0) {
        await conn.execute(
          `UPDATE study_errors
              SET review_count = ?, correct_streak = 0, mastered = 0,
                  last_reviewed_at = ?, updated_at = UTC_TIMESTAMP(3)
            WHERE user_id = ? AND id = ?`,
          [input.reviewCount, toSqlDateTime(input.reviewedAt), userId, errorId],
        );
      }
      const points = await this.recompute(conn, userId);
      await conn.commit();
      return { granted, points, replayed: inserted.affectedRows === 0 };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  private async grantEvent(
    conn: Conn,
    userId: number,
    refId: string,
    delta: number,
    reason: 'review_correct' | 'review_mastered',
  ): Promise<boolean> {
    const [result] = await conn.execute<ResultSetHeader>(
      `INSERT IGNORE INTO study_point_events (user_id, ref_id, delta, reason)
       VALUES (?, ?, ?, ?)`,
      [userId, refId, delta, reason],
    );
    return result.affectedRows > 0;
  }

  private async recompute(conn: Conn, userId: number): Promise<number> {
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

  // ---------------------------------------------------------------- 照片

  /**
   * 照片上传：内存缓冲 → 校验体积与真实类型 → sha256 去重 → 落盘。
   * 同用户重复上行同一字节流复用同一 file 行，不产生新文件。
   */
  async savePhoto(userId: number, errorId: string, buffer: Buffer) {
    if (buffer.length === 0) throw new BadRequestException('空文件');
    if (buffer.length > config.MAX_PHOTO_BYTES)
      throw new BadRequestException(
        `单张照片不能超过 ${Math.floor(config.MAX_PHOTO_BYTES / (1024 * 1024))} MB`,
      );
    const kind = sniffImage(buffer);
    if (!kind) throw new BadRequestException('只接受 JPEG / PNG / WEBP 图片');

    const conn = await this.db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [errors] = await conn.execute<
        (RowDataPacket & { id: string; file_id: number | null })[]
      >('SELECT id, file_id FROM study_errors WHERE user_id = ? AND id = ?', [
        userId,
        errorId,
      ]);
      if (errors.length === 0) {
        await conn.rollback();
        throw new NotFoundException('错题不存在');
      }

      const sha256 = createHash('sha256').update(buffer).digest('hex');
      const extension =
        kind.mime === 'image/jpeg'
          ? 'jpg'
          : kind.mime === 'image/png'
            ? 'png'
            : 'webp';
      const [existing] = await conn.execute<
        (RowDataPacket & { id: number; stored_name: string })[]
      >(
        'SELECT id, stored_name FROM study_files WHERE user_id = ? AND sha256 = ?',
        [userId, sha256],
      );

      let fileId: number;
      let storedName: string;
      if (existing.length > 0) {
        fileId = Number(existing[0].id);
        storedName = existing[0].stored_name;
      } else {
        await this.assertQuota(conn, userId, buffer.length);
        storedName = join(
          userId.toString(),
          sha256.slice(0, 2),
          `${sha256}.${extension}`,
        );
        const [result] = await conn.execute<ResultSetHeader>(
          `INSERT INTO study_files (user_id, sha256, stored_name, mime, bytes, width, height)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            userId,
            sha256,
            storedName,
            kind.mime,
            buffer.length,
            kind.width ?? null,
            kind.height ?? null,
          ],
        );
        fileId = Number(result.insertId);
      }

      const previous = errors[0].file_id;
      await conn.execute(
        'UPDATE study_errors SET file_id = ?, updated_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND id = ?',
        [fileId, userId, errorId],
      );
      await conn.commit();

      // 先提交元数据再写盘：写盘失败最多留下可重传的空引用，不会写出脏图。
      await this.writeStored(storedName, buffer);
      if (previous !== null && Number(previous) !== fileId)
        await this.releaseFile(userId, Number(previous));

      return {
        fileId,
        bytes: buffer.length,
        mime: kind.mime,
        reused: existing.length > 0,
        // 路径相对 API 根（客户端拼 baseUrl，baseUrl 已含 /api 前缀），
        // 返回带前缀的路径会让客户端拼出 /api/api/files/...。
        url: `/files/${fileId}`,
      };
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
  }

  private async assertQuota(conn: Conn, userId: number, incoming: number) {
    const [rows] = await conn.execute<
      (RowDataPacket & { total: number; count: number })[]
    >(
      'SELECT COALESCE(SUM(bytes), 0) AS total, COUNT(*) AS count FROM study_files WHERE user_id = ?',
      [userId],
    );
    const total = Number(rows[0]?.total ?? 0);
    const count = Number(rows[0]?.count ?? 0);
    if (count >= config.MAX_PHOTO_COUNT)
      throw new BadRequestException(
        `照片数量已达上限 ${config.MAX_PHOTO_COUNT} 张，请先清理旧错题`,
      );
    if (total + incoming > config.MAX_TOTAL_PHOTO_BYTES)
      throw new BadRequestException('照片总容量已满，请联系家长清理或扩容磁盘');
  }

  /** 引用计数归零才真删，避免多道错题共用同一张图时误删。 */
  private async releaseFile(userId: number, fileId: number) {
    const conn = await this.db.pool.getConnection();
    try {
      const [used] = await conn.execute<(RowDataPacket & { n: number })[]>(
        'SELECT COUNT(*) AS n FROM study_errors WHERE user_id = ? AND file_id = ?',
        [userId, fileId],
      );
      if (Number(used[0]?.n ?? 0) > 0) return;
      const [rows] = await conn.execute<
        (RowDataPacket & { stored_name: string })[]
      >('SELECT stored_name FROM study_files WHERE id = ? AND user_id = ?', [
        fileId,
        userId,
      ]);
      if (rows.length === 0) return;
      await conn.execute('DELETE FROM study_files WHERE id = ?', [fileId]);
      await this.unlink(rows[0].stored_name);
    } finally {
      conn.release();
    }
  }

  /** 所有权由调用方先行校验（会话归属或签名限定），这里只按 id 取字节。 */
  async resolveForRead(fileId: number) {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & {
        id: number;
        stored_name: string;
        mime: string;
        sha256: string;
      })[]
    >('SELECT id, stored_name, mime, sha256 FROM study_files WHERE id = ?', [
      fileId,
    ]);
    const row = rows[0];
    if (!row) throw new NotFoundException('文件不存在');
    const absolute = this.absolutePath(row.stored_name);
    try {
      const info = await stat(absolute);
      return {
        path: absolute,
        mime: row.mime,
        bytes: info.size,
        sha256: row.sha256,
      };
    } catch {
      throw new NotFoundException('文件已不在磁盘上');
    }
  }

  /** 该文件是否属于这个用户（会话路径的所有权校验）。 */
  async belongsTo(userId: number, fileId: number) {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & { id: number })[]
    >('SELECT id FROM study_files WHERE id = ? AND user_id = ?', [
      fileId,
      userId,
    ]);
    return rows.length > 0;
  }

  private absolutePath(storedName: string): string {
    // stored_name 全部由本服务生成，但仍拒绝任何路径穿越痕迹。
    if (storedName.includes('..') || storedName.startsWith('/'))
      throw new BadRequestException('无效文件名');
    return join(config.UPLOAD_DIR, storedName);
  }

  private async writeStored(storedName: string, buffer: Buffer) {
    const absolute = this.absolutePath(storedName);
    await mkdir(absolute.slice(0, absolute.lastIndexOf('/')), {
      recursive: true,
    });
    await writeFile(absolute, buffer);
  }

  private async unlink(storedName: string) {
    try {
      await rm(this.absolutePath(storedName), { force: true });
    } catch {
      /* 磁盘清理失败不影响数据一致性 */
    }
  }
}
