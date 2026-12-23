import { z } from 'zod';
import { CLIENT_ID } from '../study/domain.js';
import {
  QUESTION_TYPES,
  validateAnswerShape,
  validateOptionsShape,
  type AnswerPayload,
  type QuestionType,
} from './domain.js';

/**
 * 录题接口的载荷校验。
 * 解析与归一化都发生在网页端（Excel/Word/Markdown 三套格式在浏览器里读），
 * 服务端这里只接「已经结构化」的题目数组：既是为了让预览所见即所存，
 * 也是为了让后端不必引入 xlsx/docx 依赖。
 * 因此这一层的校验是「防绕过」而不是「纠错」——报错文案要能指回具体行号。
 */

const course = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/, {
  message: 'course 只允许小写字母、数字与下划线',
});
const text = (max: number) => z.string().max(max);
/** 客户端生成的业务 id，字符集与 study 侧完全一致（同一套幂等键约定）。 */
const clientId = z.string().regex(CLIENT_ID, {
  message: 'submissionId 只允许字母、数字、冒号、下划线、连字符，长度 1～128',
});

/** 年级/册次是数字，不能用 z.enum（zod 的 enum 只收字符串字面量）。 */
const gradeSchema = z.number().int().min(1).max(6, {
  message: 'grade 只支持小学 1～6 年级',
});
const volumeSchema = z.number().int().min(1).max(2, {
  message: 'volume 只能是 1（上册）或 2（下册）',
});

const optionSchema = z
  .object({
    key: z.string().regex(/^[A-E]$/, { message: '选项字母只支持 A～E' }),
    text: z.string().min(1).max(2000),
  })
  .strict();

const answerSchema = z
  .object({
    letters: z
      .array(z.string().regex(/^[A-E]$/))
      .max(5)
      .optional(),
    correct: z.boolean().optional(),
    blanks: z.array(z.string().min(1).max(2000)).max(20).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.letters !== undefined ||
      value.correct !== undefined ||
      value.blanks !== undefined,
    { message: '答案至少要包含 letters / correct / blanks 之一' },
  );

export const importQuestionSchema = z
  .object({
    sourceRow: z.number().int().min(0).max(100000).nullish(),
    type: z.enum(QUESTION_TYPES),
    stem: z.string().min(1).max(8000),
    options: z.array(optionSchema).max(5).nullish(),
    answer: answerSchema.nullish(),
    answerRaw: text(500).nullish(),
    explanation: text(8000).nullish(),
    material: text(8000).nullish(),
    audioScript: text(8000).nullish(),
    // 行级覆盖批次默认值；模板没有这三列时为 null。
    unit: text(64).nullish(),
    knowledge: text(80).nullish(),
    textbook: text(40).nullish(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const keys = (value.options ?? []).map((item) => item.key);
    const options = validateOptionsShape(
      value.type as QuestionType,
      value.options ?? [],
    );
    if (!options.ok)
      ctx.addIssue({
        code: 'custom',
        path: [options.path],
        message: options.message,
      });
    const answer = validateAnswerShape(
      value.type as QuestionType,
      keys,
      (value.answer as AnswerPayload | null) ?? null,
    );
    if (!answer.ok)
      ctx.addIssue({
        code: 'custom',
        path: [answer.path],
        message: answer.message,
      });
  });

/** 单个文件 = 一个（课程, 年级, 册次）批次。混册请在网页上分次导入。 */
export const questionImportSchema = z
  .object({
    source: z
      .object({
        filename: z.string().min(1).max(255),
        kind: z.enum(['xlsx', 'docx', 'markdown']),
      })
      .strict(),
    course,
    grade: gradeSchema,
    volume: volumeSchema,
    unit: text(64).default(''),
    knowledge: text(80).default(''),
    textbook: text(40).default(''),
    onDuplicate: z.enum(['skip', 'overwrite']).default('skip'),
    questions: z.array(importQuestionSchema).min(1).max(500),
  })
  .strict();
export type QuestionImportInput = z.infer<typeof questionImportSchema>;

/** 题目编辑：课程/年级/册次刻意不接受——业务编号由它们派生，改了就断链。 */
export const questionPatchSchema = z
  .object({
    type: z.enum(QUESTION_TYPES).optional(),
    stem: z.string().min(1).max(8000).optional(),
    // null = 明确清空选项（判断题/填空题/主观题不落选项）
    options: z.array(optionSchema).max(5).nullable().optional(),
    answer: answerSchema.nullable().optional(),
    answerRaw: text(500).nullable().optional(),
    explanation: text(8000).nullable().optional(),
    material: text(8000).nullable().optional(),
    audioScript: text(8000).nullable().optional(),
    // 这三列库里是 NOT NULL DEFAULT ''，但客户端（网页编辑抽屉的清空操作）
    // 会传 null，所以 zod 侧接住，服务层再回落成 ''。
    unit: text(64).nullable().optional(),
    knowledge: text(80).nullable().optional(),
    textbook: text(40).nullable().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    status: z.enum(['active', 'archived']).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    // strict() 已经把未知键挡掉了，这里只负责给出能看懂的中文原因。
    for (const key of ['course', 'grade', 'volume'] as const) {
      if (key in value)
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message:
            '课程/年级/册次不可修改：题目编号由它们派生，挪册请删除后重新导入',
        });
    }
    if (!value.type) return;
    const keys = (value.options ?? []).map((item) => item.key);
    const check = validateAnswerShape(
      value.type,
      keys,
      (value.answer as AnswerPayload | null | undefined) ?? null,
    );
    if (!check.ok)
      ctx.addIssue({
        code: 'custom',
        path: [check.path],
        message: check.message,
      });
  });
export type QuestionPatchInput = z.infer<typeof questionPatchSchema>;

export const questionDeleteSchema = z
  .object({ codes: z.array(z.string().min(1).max(64)).min(1).max(500) })
  .strict();

export const paperDrawSchema = z
  .object({
    course,
    grade: gradeSchema,
    volume: volumeSchema,
    unit: text(64).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    excludeDays: z.number().int().min(0).max(90).optional(),
    minQuestions: z.number().int().min(1).max(100).optional(),
    /** 强制重抽：先作废当天已有的卷再抽新的。 */
    redraw: z.boolean().default(false),
    mix: z.record(z.enum(QUESTION_TYPES), z.number().min(0).max(1)).optional(),
  })
  .strict();
export type PaperDrawInput = z.infer<typeof paperDrawSchema>;

// ---------------------------------------------------------------------------
// 交卷（服务端判分）
// ---------------------------------------------------------------------------

/**
 * 孩子的作答。刻意不复用入库的 answerSchema：填空题交的是原始文本，
 * 切分与逐空比对属于服务端的判分口径，让客户端自己切成 blanks 数组
 * 就等于把口径复制进 APK——以后改口径要发两次版。
 */
const givenAnswerSchema = z
  .object({
    letters: z
      .array(z.string().regex(/^[A-Ea-e]$/, { message: '选项字母只支持 A～E' }))
      .max(5)
      .optional(),
    correct: z.boolean().optional(),
    text: z.string().max(4000).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.letters !== undefined ||
      value.correct !== undefined ||
      value.text !== undefined,
    { message: '作答至少要包含 letters / correct / text 之一' },
  );

export const paperSubmitSchema = z
  .object({
    /** 客户端生成的提交号：断网重放靠它返回同一份成绩，而不是重判一次。 */
    submissionId: clientId,
    answers: z
      .array(
        z
          .object({
            code: z.string().min(1).max(64),
            /** 缺省或 null = 这道题没做，服务端判错（漏做必须看得见）。 */
            answer: givenAnswerSchema.nullish(),
            /** 主观题自评，不参与 correct/total，只留痕。 */
            self: z.object({ passed: z.boolean() }).strict().nullish(),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.answers.forEach((item, index) => {
      if (seen.has(item.code))
        ctx.addIssue({
          code: 'custom',
          path: ['answers', index, 'code'],
          message: `同一道题提交了两次：${item.code}`,
        });
      seen.add(item.code);
    });
  });
export type PaperSubmitInput = z.infer<typeof paperSubmitSchema>;
