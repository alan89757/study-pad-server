import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertNoLedgerFields,
  errorCreateSchema,
  parseSnapshot,
  reviewSchema,
  ValidationError,
  sessionsBatchSchema,
} from '../dist/study/schemas.js';

// -------------------------------------------------- 快照：账本字段必须被拒

test('parseSnapshot 接受合法载荷并补齐默认', () => {
  const input = parseSnapshot({
    version: 1,
    startDate: '2026-12-01',
    settings: { autoCollectErrors: true, ttsSlow: false },
    rewards: [{ id: 'reward-snack', name: '一次喜欢的小点心', cost: 60 }],
    taskDone: [
      {
        date: '2026-12-21',
        taskKey: 'mon-read-guanchao',
        completedAt: '2026-12-21T09:15:29.477Z',
      },
    ],
  });
  assert.equal(input.taskDone.length, 1);
  assert.equal(input.rewards[0].cost, 60);
});

test('快照写入 points / sessions / errors / redemptions / bonusDates 一律被拒', () => {
  const base = {
    version: 1,
    startDate: null,
    settings: { autoCollectErrors: true, ttsSlow: false },
    rewards: [],
    taskDone: [],
  };
  for (const key of [
    'points',
    'bonusDates',
    'sessions',
    'errors',
    'redemptions',
  ]) {
    assert.throws(
      () => assertNoLedgerFields({ ...base, [key]: [] }),
      (error) => error instanceof ValidationError,
      `${key} 不应出现在快照载荷里`,
    );
  }
});

test('assertNoLedgerFields 对正常载荷与非法类型都安全', () => {
  assert.doesNotThrow(() => assertNoLedgerFields(baseSnapshot()));
  assert.doesNotThrow(() => assertNoLedgerFields(null));
  assert.doesNotThrow(() => assertNoLedgerFields('nope'));
  assert.doesNotThrow(() => assertNoLedgerFields([]));
});

function baseSnapshot() {
  return {
    version: 1,
    startDate: null,
    settings: { autoCollectErrors: true, ttsSlow: false },
    rewards: [],
    taskDone: [],
  };
}

test('快照拒绝未知字段与重复 taskKey', () => {
  assert.throws(
    () => parseSnapshot({ ...baseSnapshot(), somethingElse: 1 }),
    (error) => error instanceof ValidationError,
  );
  const dup = {
    ...baseSnapshot(),
    taskDone: [
      {
        date: '2026-12-21',
        taskKey: 'a',
        completedAt: '2026-12-21T09:15:29.477Z',
      },
      {
        date: '2026-12-21',
        taskKey: 'a',
        completedAt: '2026-12-21T09:15:30.000Z',
      },
    ],
  };
  assert.throws(
    () => parseSnapshot(dup),
    (error) => error instanceof ValidationError,
  );
});

test('快照拒绝非本地日的 date 与缺毫秒的时间', () => {
  assert.throws(() =>
    parseSnapshot({
      ...baseSnapshot(),
      taskDone: [
        {
          date: '2026-13-01',
          taskKey: 'a',
          completedAt: '2026-12-21T09:15:29.477Z',
        },
      ],
    }),
  );
  assert.throws(() =>
    parseSnapshot({
      ...baseSnapshot(),
      taskDone: [
        {
          date: '2026-12-21',
          taskKey: 'a',
          completedAt: '2026-12-21T09:15:29Z',
        },
      ],
    }),
  );
});

// -------------------------------------------------- 错题：契约回归

const validQuestion = {
  id: 'q:guanchao-q1',
  kind: 'question',
  subject: 'chinese',
  unit: 'Unit 1',
  sourceLabel: '观潮',
  questionKind: 'choice',
  prompt: '作者是按什么顺序写钱塘江大潮的？',
  options: ['潮来前—潮来时—潮退后', '由近及远'],
  answerIndex: 0,
  explanation: '课文按时间顺序写。',
  skill: 'reading',
};

test('题目错题可创建（回归：intersection + strict 曾把共有键判为未知键）', () => {
  const parsed = errorCreateSchema.parse(validQuestion);
  assert.equal(parsed.id, 'q:guanchao-q1');
  assert.equal(parsed.kind, 'question');
  assert.equal(parsed.cause, undefined);
});

test('选择题缺选项、缺 skill、缺 questionKind 都被拒', () => {
  assert.throws(() =>
    errorCreateSchema.parse({ ...validQuestion, options: undefined }),
  );
  assert.throws(() =>
    errorCreateSchema.parse({ ...validQuestion, skill: undefined }),
  );
  assert.throws(() =>
    errorCreateSchema.parse({ ...validQuestion, questionKind: undefined }),
  );
});

test('拍照错题只接受元数据，不接受题目字段', () => {
  // math 自 sql/003 起是合法科目（题库上线后数学错题要能上行）。
  assert.doesNotThrow(() =>
    errorCreateSchema.parse({
      id: 'p:1700000000000',
      kind: 'photo',
      subject: 'math',
    }),
  );
  assert.throws(
    () =>
      errorCreateSchema.parse({
        id: 'p:1700000000000',
        kind: 'photo',
        subject: 'physics',
      }),
    undefined,
    'subject 只能是 chinese/english/math',
  );
  assert.doesNotThrow(() =>
    errorCreateSchema.parse({
      id: 'p:1700000000000',
      kind: 'photo',
      subject: 'chinese',
      unit: 'Unit 1',
      sourceLabel: '旧卷拍照',
      note: '应用题第三小题',
      localUri: 'file:///data/photos/p-1.jpg',
    }),
  );
  assert.throws(
    () =>
      errorCreateSchema.parse({
        id: 'p:1',
        kind: 'photo',
        subject: 'chinese',
        prompt: '不该出现题干',
      }),
    undefined,
    '拍照错题带 prompt 必须被拒',
  );
});

test('错题载荷拒绝未知键（防客户端把整个 ErrorItem 原样倒进来）', () => {
  assert.throws(() =>
    errorCreateSchema.parse({
      ...validQuestion,
      reviewCount: 3,
      mastered: false,
      imageUri: 'file:///x',
    }),
  );
});

// -------------------------------------------------- 其他载荷

test('review 载荷要求客户端生成的幂等 id', () => {
  assert.throws(() =>
    reviewSchema.parse({
      correct: true,
      reviewCount: 1,
      correctStreak: 1,
      mastered: false,
      reviewedAt: '2026-12-21T09:15:29.477Z',
    }),
  );
  assert.doesNotThrow(() =>
    reviewSchema.parse({
      id: 'rv-1',
      correct: true,
      reviewCount: 1,
      correctStreak: 1,
      mastered: false,
      reviewedAt: '2026-12-21T09:15:29.477Z',
    }),
  );
});

test('sessions 批量载荷限定枚举与长度', () => {
  const session = {
    id: 'read:guanchao-1700000000000',
    date: '2026-12-21',
    contentId: 'read:guanchao',
    title: '观潮',
    subject: 'chinese',
    skill: 'reading',
    correct: 3,
    total: 4,
    createdAt: 1700000000000,
  };
  assert.doesNotThrow(() => sessionsBatchSchema.parse({ sessions: [session] }));
  assert.throws(() =>
    sessionsBatchSchema.parse({ sessions: [{ ...session, skill: 'cooking' }] }),
  );
  assert.throws(() =>
    sessionsBatchSchema.parse({ sessions: [session], extra: 1 }),
  );
});
