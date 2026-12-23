import { z } from 'zod';
import { CLIENT_ID, isDateKey, isIsoTimestamp } from './domain.js';

const dateKey = z.string().refine(isDateKey, {
  message: 'date 必须是 YYYY-MM-DD',
});

/** 校验失败时挂上字段级 issues，由控制器转成 400 + 可定位提示。 */
export class ValidationError extends Error {
  readonly issues: { path: string; message: string }[];
  constructor(issues: { path: string; message: string }[]) {
    super('请求体校验失败');
    this.name = 'ValidationError';
    this.issues = issues;
  }
}
const isoTimestamp = z.string().refine(isIsoTimestamp, {
  message: '时间必须是带毫秒的 ISO 8601（Z 结尾）',
});
const clientId = z.string().regex(CLIENT_ID, {
  message: 'id 只允许字母、数字、冒号、下划线、连字符，长度 1～128',
});

/**
 * 数学随题库一起放开（sql/003 已把 study_errors/study_sessions 的 ENUM 追加了 math）。
 * 老客户端不会主动上行 math，因此追加成员是向后兼容的。
 */
export const SUBJECTS = ['chinese', 'english', 'math'] as const;
export const SESSION_SUBJECTS = [
  'chinese',
  'english',
  'mixed',
  'math',
] as const;
export const SKILLS = [
  'reading',
  'writing',
  'listening',
  'speaking',
  'review',
  'quiz',
] as const;
export const CAUSES = ['不会', '审题错', '粗心', '没做完', '待分析'] as const;

export const settingsSchema = z
  .object({
    autoCollectErrors: z.boolean(),
    ttsSlow: z.boolean(),
  })
  .strict();

export const rewardSchema = z
  .object({
    id: clientId,
    name: z.string().min(1).max(80),
    cost: z.number().int().min(1).max(100000),
    custom: z.boolean().optional(),
  })
  .strict();

export const taskDoneSchema = z
  .object({
    date: dateKey,
    taskKey: clientId,
    completedAt: isoTimestamp,
  })
  .strict();

/**
 * 快照写入载荷。
 * 刻意不接受 points / bonusDates / sessions / errors / redemptions：
 * 账本与明细各有专属接口，整包覆盖会绕过幂等记账。
 */
const snapshotBody = z
  .object({
    version: z.literal(1),
    startDate: dateKey.nullable(),
    settings: settingsSchema,
    rewards: z.array(rewardSchema).max(200),
    taskDone: z.array(taskDoneSchema).max(20000),
  })
  .strict();

/**
 * 快照载荷里明确禁止的字段。strict() 只会回 "Unrecognized key"，
 * 这里给出可定位的中文原因，所以控制器在 zod 之前先过这道守卫。
 */
export const REJECTED_SNAPSHOT_KEYS = [
  'points',
  'bonusDates',
  'sessions',
  'errors',
  'redemptions',
] as const;

export function assertNoLedgerFields(body: unknown): void {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return;
  const found = REJECTED_SNAPSHOT_KEYS.filter((key) =>
    Object.hasOwn(body as object, key),
  );
  if (found.length === 0) return;
  throw new ValidationError(
    found.map((key) => ({
      path: key,
      message:
        key === 'points' || key === 'bonusDates'
          ? '不接受快照写入：积分与全勤奖励由服务端账本派生'
          : '不接受快照写入：请改用对应的明细接口',
    })),
  );
}

/** 载荷内部的一致性检查。 */
export const snapshotSchema = snapshotBody.superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.taskDone.forEach((item, index) => {
    const id = `${item.date}|${item.taskKey}`;
    if (seen.has(id))
      ctx.addIssue({
        code: 'custom',
        path: ['taskDone', index],
        message: '同一 date + taskKey 重复出现',
      });
    seen.add(id);
  });
  const rewardIds = new Set<string>();
  value.rewards.forEach((item, index) => {
    if (rewardIds.has(item.id))
      ctx.addIssue({
        code: 'custom',
        path: ['rewards', index, 'id'],
        message: '奖励 id 重复',
      });
    rewardIds.add(item.id);
  });
});
export type SnapshotInput = z.infer<typeof snapshotSchema>;

/** 快照载荷专用解析：先拒绝账本/明细字段，再走结构校验。 */
export function parseSnapshot(body: unknown): SnapshotInput {
  assertNoLedgerFields(body);
  return parse(snapshotSchema, body);
}

export const sessionSchema = z
  .object({
    id: clientId,
    date: dateKey,
    contentId: clientId,
    title: z.string().min(1).max(120),
    subject: z.enum(SESSION_SUBJECTS),
    skill: z.enum(SKILLS),
    correct: z.number().int().min(0).max(10000).nullable().optional(),
    total: z.number().int().min(0).max(10000).nullable().optional(),
    shortTotal: z.number().int().min(0).max(10000).nullable().optional(),
    shortPassed: z.number().int().min(0).max(10000).nullable().optional(),
    createdAt: z.number().int().min(0).max(8640000000000000),
  })
  .strict();

export const sessionsBatchSchema = z
  .object({
    sessions: z.array(sessionSchema).max(50000),
  })
  .strict();
export type SessionInput = z.infer<typeof sessionSchema>;

/**
 * 错题创建载荷。用「单个 strict 对象 + superRefine」而不是
 * `object.and(discriminatedUnion)`：intersection 下 union 成员的 strict()
 * 会把外层共有的 id/cause/createdAt 判为未知键，请求必然 400。
 */
const errorCreateBase = {
  id: clientId,
  kind: z.enum(['photo', 'question']),
  subject: z.enum(SUBJECTS),
  /** 可选：指向题库里的业务编号（questions.code）。指向不存在的题时服务端降级为空。 */
  questionCode: clientId.optional(),
  unit: z.string().max(32).default(''),
  cause: z.enum(CAUSES).optional(),
  sourceLabel: z.string().max(80).default(''),
  note: z.string().max(500).nullable().optional(),
  createdAt: isoTimestamp.optional(),
};

const questionOnly = [
  'questionKind',
  'prompt',
  'options',
  'answerIndex',
  'acceptable',
  'explanation',
  'context',
  'audioScript',
  'skill',
] as const;

export const errorCreateSchema = z
  .object({
    ...errorCreateBase,
    questionKind: z.enum(['choice', 'fill']).optional(),
    prompt: z.string().min(1).max(4000).optional(),
    options: z.array(z.string().max(1000)).max(10).optional(),
    answerIndex: z.number().int().min(-1).max(99).optional(),
    acceptable: z.array(z.string().max(1000)).max(20).optional(),
    explanation: z.string().max(4000).optional(),
    context: z.string().max(4000).optional(),
    audioScript: z.string().max(4000).optional(),
    /** practice = 数学练习错题，既不是阅读也不是听力（sql/004 已放开该列）。 */
    skill: z.enum(['reading', 'listening', 'practice']).optional(),
    /** 设备本地文件路径，仅用于回溯，云端不读。 */
    localUri: z.string().max(500).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === 'question') {
      if (!value.prompt)
        ctx.addIssue({
          code: 'custom',
          path: ['prompt'],
          message: '题目错题必须有题干',
        });
      if (!value.questionKind)
        ctx.addIssue({
          code: 'custom',
          path: ['questionKind'],
          message: '题目错题必须指明 choice 或 fill',
        });
      if (!value.skill)
        ctx.addIssue({
          code: 'custom',
          path: ['skill'],
          message: '题目错题必须指明 reading / listening / practice',
        });
      if (value.questionKind === 'choice' && !value.options?.length)
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: '选择题必须给出选项',
        });
    } else {
      for (const key of questionOnly) {
        if (value[key as keyof typeof value] !== undefined)
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: '拍照错题不接受题目字段',
          });
      }
    }
  });
export type ErrorCreateInput = z.infer<typeof errorCreateSchema>;

export const errorPatchSchema = z
  .object({
    cause: z.enum(CAUSES).optional(),
    note: z.string().max(500).nullable().optional(),
    mastered: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: '至少提供一个要修改的字段',
  });

export const reviewSchema = z
  .object({
    /** 客户端生成的幂等键：断网重放同一次重做不会重复发分。 */
    id: clientId,
    correct: z.boolean(),
    /** 客户端算完后的计数，服务端原样落库以保证看板与本机一致。 */
    reviewCount: z.number().int().min(0).max(100000),
    correctStreak: z.number().int().min(0).max(100000),
    mastered: z.boolean(),
    reviewedAt: isoTimestamp,
  })
  .strict();

export const redemptionSchema = z
  .object({
    id: clientId,
    rewardName: z.string().min(1).max(80),
    cost: z.number().int().min(1).max(100000),
    date: dateKey,
  })
  .strict();
export type RedemptionInput = z.infer<typeof redemptionSchema>;
export type ReviewInput = z.infer<typeof reviewSchema>;
export type TaskDoneInput = z.infer<typeof taskDoneSchema>;
export type RewardInput = z.infer<typeof rewardSchema>;

export const loginSchema = z
  .object({
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(200),
  })
  .strict();

/** 账号的年级 / 册次（1=上册,2=下册）。题库与抽卷的默认作用域。 */
export const profilePatchSchema = z
  .object({
    grade: z.number().int().min(1).max(6).optional(),
    volume: z.number().int().min(1).max(2).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: '至少提供一个要修改的字段',
  });

/** 校验失败时挂上字段级 issues，由控制器转成 400 + 可定位提示。 */
export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ValidationError(
      result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  return result.data;
}
