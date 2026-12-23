import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allocateByMix,
  answerTokens,
  coversAllAnswers,
  dedupHash,
  drawSeed,
  gradeQuestion,
  hasAnswer,
  isQuestionCode,
  normalizeAnswerText,
  paperCode,
  pickQuestions,
  questionCode,
  seededRandom,
  shuffle,
  splitFillInput,
  splitQuestionCode,
  stemFingerprint,
  stemFingerprint as fingerprint,
  validateAnswerShape,
  validateOptionsShape,
} from '../dist/question/domain.js';

// ---------------------------------------------------------------- 编号

test('题目编号是 course_grade_volume_4位序号', () => {
  assert.equal(questionCode('math', 4, 1, 1), 'math_4_1_0001');
  assert.equal(questionCode('chinese', 4, 2, 42), 'chinese_4_2_0042');
  assert.equal(questionCode('math', 4, 1, 12345), 'math_4_1_12345');
  assert.equal(paperCode('math', 4, 1, 12), 'math_4_1_p12');
});

test('编号落在后端 CLIENT_ID 白名单里（能被 App 当 contentId 用）', () => {
  const CLIENT_ID = /^[a-zA-Z0-9:_-]{1,128}$/;
  assert.ok(CLIENT_ID.test(questionCode('math', 4, 1, 7)));
  assert.ok(CLIENT_ID.test(paperCode('english', 6, 2, 3)));
});

test('编号可反解回课程/年级/册次，用于拒绝改册次的报错文案', () => {
  assert.deepEqual(splitQuestionCode('math_4_1_0001'), {
    course: 'math',
    grade: 4,
    volume: 1,
    seq: '0001',
  });
  assert.equal(splitQuestionCode('read:guanchao'), null);
  assert.ok(isQuestionCode('math_4_1_0001'));
  assert.ok(!isQuestionCode('math_4_1_001'), '序号不足 4 位要判非法');
  assert.ok(!isQuestionCode('math_4_0001'), '缺册次要判非法');
  assert.ok(!isQuestionCode('read:guanchao'), '课文 id 不是题目编号');
  // 格式只管形状；1~6 年级的取值范围由 zod 与 CHECK 约束负责。
  assert.ok(isQuestionCode('math_7_1_0001'));
});

// ---------------------------------------------------------------- 归一指纹

test('同一道填空题的三种空括号写法算同一道题', () => {
  const a = stemFingerprint(
    '长 8 厘米、宽 5 厘米的长方形，周长是（　　）厘米。',
  );
  const b = stemFingerprint('长 8 厘米、宽 5 厘米的长方形，周长是（  ）厘米。');
  const c = stemFingerprint('长 8 厘米、宽 5 厘米的长方形，周长是____厘米。');
  assert.equal(a, b);
  assert.equal(b, c);
});

test('题干内容不同不会被折叠成同一个指纹', () => {
  assert.notEqual(fingerprint('1+1=（　　）'), fingerprint('1+2=（　　）'));
});

test('去重指纹与课程册次绑定：同题干换册次是两道题', () => {
  const base = {
    course: 'math',
    grade: 4,
    volume: 1,
    type: 'judge',
    stem: '周长相等的两个长方形面积也相等。',
    answer: { correct: false },
  };
  assert.equal(dedupHash(base), dedupHash({ ...base }));
  assert.notEqual(dedupHash(base), dedupHash({ ...base, volume: 2 }));
  assert.notEqual(dedupHash(base), dedupHash({ ...base, grade: 3 }));
  assert.notEqual(
    dedupHash(base),
    dedupHash({ ...base, answer: { correct: true } }),
  );
});

test('多选答案顺序无关，判断题布尔与文字不互混', () => {
  const key = (answer) =>
    dedupHash({
      course: 'math',
      grade: 4,
      volume: 1,
      type: 'multi',
      stem: '下面哪些是轴对称图形？',
      answer,
    });
  assert.equal(
    key({ letters: ['A', 'B', 'C'] }),
    key({ letters: ['C', 'A', 'B'] }),
  );
  const judge = (correct) =>
    dedupHash({
      course: 'math',
      grade: 4,
      volume: 1,
      type: 'judge',
      stem: '1 是质数。',
      answer: { correct },
    });
  assert.notEqual(judge(true), judge(false));
});

// ---------------------------------------------------------------- 结构校验

test('单选/多选必须有 ≥2 个选项，其余题型不接受选项', () => {
  const options = [
    { key: 'A', text: '对' },
    { key: 'B', text: '错' },
  ];
  assert.equal(validateOptionsShape('single', options).ok, true);
  assert.equal(validateOptionsShape('multi', []).ok, false);
  assert.equal(
    validateOptionsShape('judge', options).ok,
    false,
    '判断题不落选项',
  );
  assert.equal(validateOptionsShape('fill', null).ok, true);
  assert.equal(validateOptionsShape('essay', []).ok, true);
});

test('选项重复字母、空文本都被拒', () => {
  const dup = validateOptionsShape('single', [
    { key: 'A', text: '甲' },
    { key: 'A', text: '乙' },
  ]);
  assert.equal(dup.ok, false);
  const blank = validateOptionsShape('single', [
    { key: 'A', text: '' },
    { key: 'B', text: '乙' },
  ]);
  assert.equal(blank.ok, false);
});

test('答案字母越界、单选多字母、填空空段都被拒', () => {
  const keys = ['A', 'B', 'C'];
  assert.equal(
    validateAnswerShape('single', keys, { letters: ['D'] }).ok,
    false,
  );
  assert.equal(
    validateAnswerShape('single', keys, { letters: ['A', 'B'] }).ok,
    false,
    '单选题出现两个字母应改用多项选择题',
  );
  assert.equal(
    validateAnswerShape('multi', keys, { letters: ['A', 'C'] }).ok,
    true,
  );
  assert.equal(validateAnswerShape('judge', [], { correct: true }).ok, true);
  assert.equal(validateAnswerShape('judge', [], { letters: ['A'] }).ok, false);
  assert.equal(
    validateAnswerShape('fill', [], { blanks: ['a', '  '] }).ok,
    false,
  );
  assert.equal(validateAnswerShape('essay', [], null).ok, true, '答案"略"合法');
  // 「没有标准答案」对所有题型都合法（模板里填空题也写 略，真实答案在解析里）
  assert.equal(validateAnswerShape('single', keys, null).ok, true);
  assert.equal(validateAnswerShape('judge', [], null).ok, true);
  assert.equal(validateAnswerShape('fill', [], null).ok, true);
  // 但给了答案对象却是空的，仍然要拦
  assert.equal(validateAnswerShape('single', keys, {}).ok, false);
  assert.equal(validateAnswerShape('fill', [], { blanks: [] }).ok, false);
});

// ---------------------------------------------------------------- 抽卷

test('抽卷按题型配比分配', () => {
  const available = { single: 40, judge: 20, fill: 25, essay: 15 };
  const quota = allocateByMix(available, 20);
  assert.equal(
    Object.values(quota).reduce((a, b) => a + b, 0),
    20,
  );
  assert.equal(quota.single, 8);
  assert.equal(quota.judge, 4);
  assert.equal(quota.fill, 5);
  assert.equal(quota.essay, 3);
});

test('某题型存量不足时缺口由其他题型补位，总数不缩水', () => {
  const quota = allocateByMix({ single: 2, judge: 2, fill: 2, essay: 20 }, 10);
  assert.equal(
    Object.values(quota).reduce((a, b) => a + b, 0),
    10,
  );
  assert.equal(quota.essay, 4, '主观题补位');
  assert.ok(quota.single >= 1 && quota.fill >= 1);
});

test('库里只有一种题型时按实际可用量出满', () => {
  assert.deepEqual(allocateByMix({ judge: 3 }, 10), { judge: 3 });
  assert.deepEqual(allocateByMix({}, 10), {});
});

test('同种子抽卷结果可复现，不同种子会换题', () => {
  const pool = Array.from({ length: 60 }, (_, i) => ({
    id: i + 1,
    type: ['single', 'judge', 'fill', 'essay'][i % 4],
  }));
  const seed = drawSeed({
    course: 'math',
    grade: 4,
    volume: 1,
    date: '2026-12-23',
  });
  const again = drawSeed({
    course: 'math',
    grade: 4,
    volume: 1,
    date: '2026-12-23',
  });
  assert.equal(seed, again, '种子必须稳定，否则同日重放抽不出同一卷');
  const first = pickQuestions(pool, 10, seed).map((item) => item.id);
  const second = pickQuestions(pool, 10, seed).map((item) => item.id);
  assert.deepEqual(first, second);
  const other = drawSeed({
    course: 'math',
    grade: 4,
    volume: 1,
    date: '2026-12-24',
  });
  assert.notDeepEqual(
    pickQuestions(pool, 10, other).map((item) => item.id),
    first,
  );
  assert.equal(new Set(first).size, 10, '同一卷内不得出现重复题');
});

test('洗牌不改动入参且分布合理', () => {
  const input = [1, 2, 3, 4, 5, 6, 7, 8];
  const out = shuffle(input, 12345);
  assert.deepEqual([...input], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(
    [...out].sort((a, b) => a - b),
    input,
  );
  const random = seededRandom(1);
  for (let i = 0; i < 200; i += 1) {
    const value = random();
    assert.ok(value >= 0 && value < 1);
  }
});

// ---------------------------------------------------------------- 服务端判分

test('答案归一与 App 端 logic.normalizeAnswer 口径一致', () => {
  assert.equal(normalizeAnswerText(' 26 厘米 '), '26厘米');
  assert.equal(normalizeAnswerText('B、'), 'b', '顿号会被剥掉');
  assert.equal(normalizeAnswerText('（26）厘米'), '26厘米');
  assert.equal(normalizeAnswerText('3,500'), '3500');
  // 剥空白与中英文标点（含全角括号），但 `+ = ×` 这些算式符号保留——逐字符照搬前端。
  assert.equal(normalizeAnswerText('长方形 周长=(长+宽)×2'), '长方形周长=长+宽×2');
  assert.equal(normalizeAnswerText('ABC'), 'abc', '英文答案统一小写');
});

test('填空输入按常见分隔符切段', () => {
  assert.deepEqual(splitFillInput('3500 5'), ['3500', '5']);
  assert.deepEqual(splitFillInput('3500、5'), ['3500', '5']);
  assert.deepEqual(splitFillInput('3500\n5'), ['3500', '5']);
  assert.deepEqual(splitFillInput('3500； 5， 6'), ['3500', '5', '6']);
  assert.deepEqual(splitFillInput('   '), []);
});

test('没有标准答案的题判为不可自动判分', () => {
  assert.equal(hasAnswer('essay', { letters: ['A'] }), false, '主观题一律不自判');
  assert.equal(hasAnswer('single', null), false);
  assert.equal(hasAnswer('single', { letters: [] }), false);
  assert.equal(hasAnswer('fill', { blanks: ['  '] }), false);
  assert.equal(hasAnswer('judge', null), false);
  assert.equal(hasAnswer('judge', { correct: false }), true, '「错」也是有效答案');
  assert.equal(gradeQuestion('single', null, { letters: ['A'] }).gradable, false);
});

test('单选与多选按字母集合比，顺序无关、大小写无关', () => {
  assert.equal(gradeQuestion('single', { letters: ['B'] }, { letters: ['B'] }).correct, true);
  assert.equal(gradeQuestion('single', { letters: ['B'] }, { letters: ['b'] }).correct, true);
  assert.equal(gradeQuestion('single', { letters: ['B'] }, { letters: ['A'] }).correct, false);
  assert.equal(
    gradeQuestion('single', { letters: ['B'] }, { letters: ['A', 'B'] }).correct,
    false,
    '单选答两个字母算错，不能因为包含正确项就放行',
  );
  assert.equal(
    gradeQuestion('multi', { letters: ['A', 'C', 'D'] }, { letters: ['D', 'A', 'C'] }).correct,
    true,
  );
  assert.equal(gradeQuestion('multi', { letters: ['A', 'C'] }, { letters: ['A'] }).correct, false);
});

test('判断题认布尔答案，未作答判错而不是跳过', () => {
  assert.equal(gradeQuestion('judge', { correct: true }, { correct: true }).correct, true);
  assert.equal(gradeQuestion('judge', { correct: false }, { correct: false }).correct, true);
  assert.equal(gradeQuestion('judge', { correct: true }, { correct: false }).correct, false);
  assert.equal(gradeQuestion('judge', { correct: true }, undefined).correct, false);
  assert.equal(gradeQuestion('judge', { correct: true }, undefined).gradable, true);
});

test('答案切段只认数字字母段与汉字段', () => {
  assert.deepEqual(answerTokens('26厘米'), ['26', '厘米']);
  assert.deepEqual(answerTokens('3500和5'), ['3500', '和', '5']);
  assert.deepEqual(answerTokens('ac=(b+c)*2'), ['ac', 'b', 'c', '2']);
  assert.ok(coversAllAnswers('3500厘米和5厘米', ['3500', '5']));
  assert.ok(!coversAllAnswers('3500', ['3500', '5']));
});

test('填空：先按序逐空比，再退到集合与整段覆盖', () => {
  const two = { blanks: ['3500', '5'] };
  assert.equal(gradeQuestion('fill', two, { text: '3500 5' }).correct, true);
  assert.equal(gradeQuestion('fill', two, { text: '3500、5' }).correct, true);
  assert.equal(gradeQuestion('fill', two, { text: '3500厘米和5厘米' }).correct, true);
  assert.equal(
    gradeQuestion('fill', two, { text: '5 3500' }).correct,
    true,
    '两个空都写对但顺序颠倒，四年级不该判错',
  );
  assert.equal(gradeQuestion('fill', two, { text: '3500' }).correct, false);
  assert.equal(gradeQuestion('fill', two, { text: '' }).correct, false);
  assert.equal(gradeQuestion('fill', two, undefined).correct, false);
  assert.equal(gradeQuestion('fill', { blanks: ['26'] }, { text: '26厘米' }).correct, true);
  assert.equal(gradeQuestion('fill', { blanks: ['26'] }, { text: '25' }).correct, false);
  // 短答案不能靠子串蒙对：17 里含 7，但 17 不是 7。
  assert.equal(gradeQuestion('fill', { blanks: ['7'] }, { text: '17' }).correct, false);
  assert.equal(gradeQuestion('fill', { blanks: ['5'] }, { text: '3500' }).correct, false);
  // 粘成一串的数字无法判断是哪两个空，宁可判错让孩子重看解析。
  assert.equal(gradeQuestion('fill', two, { text: '35005' }).correct, false);
});

