import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { currentUserId, SessionGuard } from '../common/http.js';
import { validate } from '../common/validate.js';
import { PapersService } from './papers.service.js';
import { QuestionsService } from './questions.service.js';
import {
  paperDrawSchema,
  paperSubmitSchema,
  questionDeleteSchema,
  questionImportSchema,
  questionPatchSchema,
} from './schemas.js';

const LIMIT = zInt(1, 200, 50);
const OFFSET = zInt(0, 1_000_000, 0);

/** 查询参数容错：非法值退回默认，不给 400（列表页翻页不该报错）。 */
function zInt(min: number, max: number, fallback: number) {
  return (value?: string) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(parsed)));
  };
}

/**
 * 题库管理端。
 * 与 StudyController 一样整体挂 SessionGate——录题接口不能只靠共享密钥，
 * 题库按 owner_user_id 隔离，删题也必须有明确的操作者。
 */
@ApiTags('题库')
@UseGuards(SessionGuard)
@ApiBearerAuth()
@Controller()
export class QuestionController {
  constructor(
    private readonly questions: QuestionsService,
    private readonly papers: PapersService,
  ) {}

  // ------------------------------------------------------------ 课程字典

  @Get('subjects')
  @ApiOperation({
    summary: '课程字典（math/chinese/english，可在 subjects 表扩充）',
  })
  subjects() {
    return this.questions.listSubjects();
  }

  // ------------------------------------------------------------ 导入

  @Post('questions/import')
  @HttpCode(200)
  @ApiOperation({
    summary:
      '批量导入题目；服务端只接已归一化的结构化数组，按内容指纹去重，整批同事务',
  })
  async import(@Req() request: Request, @Body() body: unknown) {
    const userId = currentUserId(request);
    const input = validate(questionImportSchema, body);
    return this.questions.import(userId, input);
  }

  // ------------------------------------------------------------ 题目

  @Get('questions')
  @ApiQuery({ name: 'course', required: false })
  @ApiQuery({ name: 'grade', required: false })
  @ApiQuery({ name: 'volume', required: false })
  @ApiQuery({ name: 'unit', required: false })
  @ApiQuery({ name: 'type', required: false })
  @ApiQuery({ name: 'knowledge', required: false })
  @ApiQuery({ name: 'batchId', required: false })
  @ApiQuery({
    name: 'status',
    required: false,
    description: 'active|archived，默认全部',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: '题干/解析/知识点模糊匹配',
  })
  @ApiOperation({ summary: '题目列表，按课程册次与录入顺序排' })
  async list(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
  ) {
    return this.questions.list(currentUserId(request), {
      course: query.course,
      grade: query.grade ? Number(query.grade) : undefined,
      volume: query.volume ? Number(query.volume) : undefined,
      unit: query.unit,
      type: query.type,
      knowledge: query.knowledge,
      status: query.status,
      batchId: query.batchId ? Number(query.batchId) : undefined,
      q: query.q,
      limit: LIMIT(query.limit),
      offset: OFFSET(query.offset),
    });
  }

  @Get('questions/facets')
  @ApiOperation({ summary: '某课程册次下已有的章节与知识点，供筛选下拉用' })
  async facets(
    @Req() request: Request,
    @Query('course') course = 'math',
    @Query('grade') grade = '4',
    @Query('volume') volume = '1',
  ) {
    return this.questions.facets(
      currentUserId(request),
      course,
      Number(grade),
      Number(volume),
    );
  }

  @Get('questions/:code')
  @ApiOperation({ summary: '单题详情（管理视图，含答案与解析）' })
  async one(@Req() request: Request, @Param('code') code: string) {
    return this.questions.get(currentUserId(request), code);
  }

  @Patch('questions/:code')
  @HttpCode(200)
  @ApiOperation({
    summary: '修改题目；课程/年级/册次一律拒绝（业务编号由它们派生）',
  })
  async patch(
    @Req() request: Request,
    @Param('code') code: string,
    @Body() body: unknown,
  ) {
    const userId = currentUserId(request);
    return this.questions.patch(
      userId,
      code,
      validate(questionPatchSchema, body),
    );
  }

  @Delete('questions/:code')
  @HttpCode(200)
  @ApiOperation({
    summary: '删除题目；默认软删为 archived，hard=true 仅对未进过卷的题开放',
  })
  async remove(
    @Req() request: Request,
    @Param('code') code: string,
    @Query('hard') hard?: string,
  ) {
    return this.questions.remove(
      currentUserId(request),
      code,
      hard === 'true' || hard === '1',
    );
  }

  @Post('questions/delete')
  @HttpCode(200)
  @ApiOperation({
    summary: '批量删除；逐条返回 deleted / archived / refused 及原因',
  })
  async removeMany(@Req() request: Request, @Body() body: unknown) {
    const userId = currentUserId(request);
    const input = validate(questionDeleteSchema, body);
    return this.questions.removeMany(userId, input.codes, false);
  }

  // ------------------------------------------------------------ 批次

  @Get('import-batches')
  @ApiOperation({ summary: '导入批次列表（一次上传 = 一个批次）' })
  async batches(@Req() request: Request) {
    return this.questions.listBatches(currentUserId(request));
  }

  @Delete('import-batches/:id')
  @HttpCode(200)
  @ApiOperation({
    summary: '整批撤销：把该批次创建的题一律软删，保留历史卷完整性',
  })
  async removeBatch(@Req() request: Request, @Param('id') id: string) {
    return this.questions.removeBatch(currentUserId(request), Number(id));
  }

  // ------------------------------------------------------------ 卷

  @Post('papers/draw')
  @HttpCode(200)
  @ApiOperation({
    summary:
      '抽一卷并落库（响应是答题视图，不含答案与解析）；同一天同一册次默认幂等返回已有卷（reused:true），redraw=true 先作废旧卷',
  })
  async draw(@Req() request: Request, @Body() body: unknown) {
    const userId = currentUserId(request);
    return this.papers.draw(userId, validate(paperDrawSchema, body));
  }

  @Post('papers/:code/submit')
  @HttpCode(200)
  @ApiOperation({
    summary:
      '交卷：服务端按题库答案判分并落库，返回逐题对错、正确答案与解析；一张卷只有一份成绩，重复提交原样返回',
  })
  async submitPaper(
    @Req() request: Request,
    @Param('code') code: string,
    @Body() body: unknown,
  ) {
    const userId = currentUserId(request);
    return this.papers.submit(userId, code, validate(paperSubmitSchema, body));
  }

  @Get('papers')
  @ApiOperation({ summary: '卷列表' })
  async listPapers(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
  ) {
    return this.papers.list(currentUserId(request), {
      course: query.course,
      grade: query.grade ? Number(query.grade) : undefined,
      volume: query.volume ? Number(query.volume) : undefined,
      status: query.status,
      limit: LIMIT(query.limit),
      offset: OFFSET(query.offset),
    });
  }

  @Get('papers/:code')
  @ApiQuery({
    name: 'view',
    required: false,
    description: 'answer=答题视图（服务端剥掉答案与解析）；manage=管理视图',
  })
  @ApiOperation({ summary: '卷详情；答题视图默认不下发答案' })
  async paper(
    @Req() request: Request,
    @Param('code') code: string,
    @Query('view') view?: string,
  ) {
    return this.papers.get(
      currentUserId(request),
      code,
      view === 'manage' ? 'manage' : 'answer',
    );
  }

  @Delete('papers/:code')
  @HttpCode(200)
  @ApiOperation({ summary: '作废一张卷（不物理删除，保留历史）' })
  async invalidate(@Req() request: Request, @Param('code') code: string) {
    return this.papers.invalidate(currentUserId(request), code);
  }
}
