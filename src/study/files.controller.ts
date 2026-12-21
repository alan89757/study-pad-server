import { Controller, Get, Param, Query, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createReadStream } from 'node:fs';
import type { RowDataPacket } from 'mysql2/promise';
import type { Request, Response } from 'express';
import { BEARER_TOKEN, tokenDigest, verifyFileAccess } from '../common/tokens.js';
import { config } from '../config.js';
import { DatabaseService } from '../database/database.service.js';
import { ErrorsService } from './errors.service.js';

/**
 * 照片下载。刻意不挂类级 SessionGuard：RN 的 <Image> 带不了请求头。
 * 两条合法路径，缺一不可：
 *   1. X-API-Key（全局守卫已校验）+ Bearer 会话，且文件属于该用户；
 *   2. X-API-Key + 服务端签发的 exp/sig 短期签名（签名本身已限定到具体 fileId）。
 * 两者都不满足一律 401，不存在公开可猜的静态目录。
 */
@ApiTags('照片')
@Controller('files')
export class FilesController {
  constructor(
    private readonly db: DatabaseService,
    private readonly errors: ErrorsService,
  ) {}

  @Get(':id')
  @ApiOperation({
    summary: '鉴权下载照片（Bearer 会话或短期签名 URL 二选一）',
  })
  async file(
    @Req() request: Request,
    @Param('id') id: string,
    @Res() res: Response,
    @Query('exp') exp?: string,
    @Query('sig') sig?: string,
  ) {
    const fileId = Number(id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(404).json({ message: '文件不存在', statusCode: 404 });
      return;
    }

    const signed = verifyFileAccess(fileId, exp, sig, config.API_KEY);
    if (!signed) {
      // 没有有效签名时，必须是有大会话且确实拥有该文件。
      const match = BEARER_TOKEN.exec(request.header('authorization') ?? '');
      if (!match) {
        res.status(401).json({
          message: '需要登录会话或有效的签名链接',
          statusCode: 401,
        });
        return;
      }
      const [sessions] = await this.db.pool.execute<
        (RowDataPacket & { user_id: number })[]
      >(
        `SELECT s.user_id FROM auth_sessions s
          WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP(3)`,
        [tokenDigest(match[1])],
      );
      const userId = sessions[0]?.user_id;
      if (!userId) {
        res.status(401).json({ message: '登录已过期', statusCode: 401 });
        return;
      }
      const owned = await this.errors.belongsTo(userId, fileId);
      if (!owned) {
        res.status(404).json({ message: '文件不存在', statusCode: 404 });
        return;
      }
    }

    try {
      const info = await this.errors.resolveForRead(fileId);
      res.setHeader('Content-Type', info.mime);
      res.setHeader('Content-Length', String(info.bytes));
      // 签名本身已含过期时间，这里允许浏览器/系统适度缓存。
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('ETag', `"${info.sha256.slice(0, 32)}"`);
      createReadStream(info.path).pipe(res);
    } catch {
      res
        .status(404)
        .json({ message: '文件不存在或已从磁盘移除', statusCode: 404 });
    }
  }
}
