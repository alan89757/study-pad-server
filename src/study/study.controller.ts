import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { createReadStream } from 'node:fs';
import type { Request, Response } from 'express';
import { currentUserId, SessionGuard, Versioned } from '../common/http.js';
import { validate, validateSnapshot } from '../common/validate.js';
import { config } from '../config.js';
import { ErrorsService } from './errors.service.js';
import {
  errorCreateSchema,
  errorPatchSchema,
  redemptionSchema,
  reviewSchema,
  sessionsBatchSchema,
} from './schemas.js';
import { StudyService } from './study.service.js';

/** 照片走 multipart 独立接口，绝不进快照 JSON——否则会撞请求体上限。 */
const photoUpload = FileInterceptor('file', {
  limits: { fileSize: config.MAX_PHOTO_BYTES, files: 1 },
});

@ApiTags('学习数据')
@UseGuards(SessionGuard)
@ApiBearerAuth()
@Controller()
export class StudyController {
  constructor(
    private readonly study: StudyService,
    private readonly errors: ErrorsService,
  ) {}

  // ------------------------------------------------------------ 快照

  @Get('snapshot')
  @ApiOperation({
    summary:
      '读取全量快照（状态 + 练习明细 + 错题），响应 ETag 用于写入版本检查；换设备恢复靠它',
  })
  async snapshot(@Req() request: Request) {
    const userId = currentUserId(request);
    const [value, sessions, errors] = await Promise.all([
      this.study.getSnapshot(userId),
      this.study.listSessions(userId),
      this.errors.list(userId, {}),
    ]);
    return new Versioned(
      { ...value, sessions, errors },
      value.revision,
      userId,
    );
  }

  @Put('snapshot')
  @HttpCode(200)
  @ApiOperation({
    summary:
      '事务保存低频状态（settings/startDate/rewards/taskDone）；缺少 If-Match 返回 428，版本冲突返回 409',
  })
  async putSnapshot(@Req() request: Request, @Body() body: unknown) {
    const userId = currentUserId(request);
    const input = validateSnapshot(body);
    const result = await this.study.putSnapshot(
      userId,
      input,
      request.header('if-match'),
    );
    return new Versioned(
      { success: true, ...result },
      String(result.revision),
      userId,
    );
  }

  // ------------------------------------------------------------ 明细

  @Post('sessions/batch')
  @HttpCode(200)
  @ApiOperation({ summary: '批量追加练习记录；重复 id 幂等忽略' })
  async sessions(@Req() request: Request, @Body() body: unknown) {
    const userId = currentUserId(request);
    const input = validate(sessionsBatchSchema, body);
    return this.study.appendSessions(userId, input.sessions);
  }

  @Post('days/:date/complete')
  @HttpCode(200)
  @ApiParam({ name: 'date', description: 'YYYY-MM-DD（设备本地日）' })
  @ApiOperation({
    summary: '上报"当日任务全部完成"；服务端唯一键保证 +20 只发一次',
  })
  async completeDay(@Req() request: Request, @Param('date') date: string) {
    const userId = currentUserId(request);
    return this.study.awardDailyBonus(userId, date);
  }

  @Post('redemptions')
  @HttpCode(200)
  @ApiOperation({ summary: '兑换奖励并扣减账本；余额不足返回 409' })
  async redeem(@Req() request: Request, @Body() body: unknown) {
    const userId = currentUserId(request);
    const input = validate(redemptionSchema, body);
    return this.study.redeem(userId, input);
  }

  // ------------------------------------------------------------ 错题

  @Get('errors')
  @ApiOperation({ summary: '错题列表，按"最久没复习"排前' })
  async listErrors(
    @Req() request: Request,
    @Query('mastered') mastered?: string,
    @Query('subject') subject?: string,
  ) {
    return this.errors.list(currentUserId(request), { mastered, subject });
  }

  @Post('errors')
  @HttpCode(200)
  @ApiOperation({
    summary: '新增错题；同 id 已存在则按前端语义清零连对计数',
  })
  async createError(@Req() request: Request, @Body() body: unknown) {
    const userId = currentUserId(request);
    const input = validate(errorCreateSchema, body);
    return this.errors.upsert(userId, input);
  }

  @Put('errors/:id')
  @HttpCode(200)
  @ApiOperation({ summary: '修改错因 / 备注 / 掌握状态' })
  async patchError(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const userId = currentUserId(request);
    await this.errors.requireOwnership(userId, id);
    return this.errors.patch(userId, id, validate(errorPatchSchema, body));
  }

  @Delete('errors/:id')
  @HttpCode(200)
  @ApiOperation({
    summary: '删除错题；回收其带来的分数，并在引用归零时删除磁盘文件',
  })
  async removeError(@Req() request: Request, @Param('id') id: string) {
    return this.errors.remove(currentUserId(request), id);
  }

  @Post('errors/:id/reviews')
  @HttpCode(200)
  @ApiOperation({
    summary: '记录一次重做并按幂等键发分；重复上行不重复加分',
  })
  async review(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const userId = currentUserId(request);
    return this.errors.review(userId, id, validate(reviewSchema, body));
  }

  @Post('errors/:id/photo')
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(photoUpload)
  @ApiOperation({ summary: '上传错题照片（≤8MB，服务端校验真实图片类型）' })
  async photo(
    @Req() request: Request,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    const userId = currentUserId(request);
    if (!file?.buffer) throw new BadRequestException('未收到 file 字段');
    return this.errors.savePhoto(userId, id, file.buffer);
  }

  @Get('files/:id')
  @ApiOperation({
    summary: '鉴权下载照片；URL 不含可猜测信息，且不占用公开静态目录',
  })
  async file(@Req() request: Request, @Param('id') id: string, @Res() res: Response) {
    const userId = currentUserId(request);
    const numeric = Number(id);
    if (!Number.isInteger(numeric) || numeric <= 0) {
      res.status(404).json({ message: '文件不存在', statusCode: 404 });
      return;
    }
    const info = await this.errors.resolveForRead(userId, numeric);
    res.setHeader('Content-Type', info.mime);
    res.setHeader('Content-Length', String(info.bytes));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('ETag', `"${info.sha256.slice(0, 32)}"`);
    createReadStream(info.path).pipe(res);
  }

  // ------------------------------------------------------------ 统计

  @Get('stats')
  @ApiOperation({
    summary: '按 Asia/Shanghai 自然日派生正确率、学习天数、连续天数与错题分布',
  })
  async stats(@Req() request: Request, @Query('days') days?: string) {
    return this.study.getStats(
      currentUserId(request),
      Number.isFinite(Number(days)) ? Number(days) : 7,
    );
  }

  @Get('badges')
  @ApiOperation({ summary: '六条徽章规则的判定结果' })
  async badges(@Req() request: Request) {
    return { badges: await this.study.getBadges(currentUserId(request)) };
  }
}
