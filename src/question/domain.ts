import { createHash } from 'node:crypto';

/**
 * 题库相关的纯函数：发号、去重指纹、答案结构校验、抽卷分配与洗牌。
 * 单独成文件是为了能在 node --test 里逐条断言（见 test/question.test.mjs），
 * 与 002 那套 domain.ts 的做法一致。
 */

export const QUESTION_TYPES = [
  'single',
  'multi',
  'judge',
  'fill',
  'essay',
] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export const GRADES = [1, 2, 3, 4, 5, 6] as const;
export const VOLUMES = [1, 2] as const;

/** 题型的规范显示名。模板里的"简述题"涵盖解答题/应用题，故显示成合并名。 */
export const TYPE_LABELS: Record<QuestionType, string> = {
  single: '单项选择题',
  multi: '多项选择题',
  judge: '判断题',
  fill: '填空题',
  essay: '简述/解答题',
};

// ---------------------------------------------------------------------------
// 业务编号
// ---------------------------------------------------------------------------

/** 题目编号：math_4_1_0001。落在后端 CLIENT_ID 白名单 [a-zA-Z0-9:_-] 内。 */
export function questionCode(
  course: string,
  grade: number,
  volume: number,
  seq: number,
): string {
  return `${course}_${grade}_${volume}_${String(seq).padStart(4, '0')}`;
}

/** 卷编号：math_4_1_p12。将来直接当 App 的 contentId。 */
export function paperCode(
  course: string,
  grade: number,
  volume: number,
  id: number,
): string {
  return `${course}_${grade}_${volume}_p${id}`;
}

/**
 * 题目编号形态校验：课程小写 + 一位年级 + 一位册次 + 至少 4 位序号。
 * 序号允许超过 4 位（一册多于 9999 道题时不报错，只是不常见）。
 */
const QUESTION_CODE = /^[a-z][a-z0-9_]*_\d_\d_\d{4,}$/;
export function isQuestionCode(value: string): boolean {
  return QUESTION_CODE.test(value);
}

/** 解析题目编号前缀，用于「改课程/年级/册次一律拒绝」的报错文案。 */
export function splitQuestionCode(code: string): {
  course: string;
  grade: number;
  volume: number;
  seq: string;
} | null {
  const match = /^([a-z][a-z0-9_]*)_(\d)_(\d)_(\d+)$/.exec(code);
  if (!match) return null;
  return {
    course: match[1],
    grade: Number(match[2]),
    volume: Number(match[3]),
    seq: match[4],
  };
}

// ---------------------------------------------------------------------------
// 归一化与去重指纹
// ---------------------------------------------------------------------------

const FULL_WIDTH = /[\uFF01-\uFF5E]/g;
/** 全角标点/字母数字统一成半角；只用于指纹，不改写入库的原文。 */
function toHalfWidth(value: string): string {
  return value.replace(FULL_WIDTH, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
}

/**
 * 题干指纹归一：折叠所有空白，把「空括号」的各种写法（全角空格、半角空格、
 * 空括号、下划线串）统一成一个占位符 U+0000。模板里同一道填空题出现过三种
 * 括号写法，不归一就会漏判重复；但入库的 stem 必须原样保留，
 * 所以这个函数只为指纹服务。
 */
export function stemFingerprint(stem: string): string {
  return toHalfWidth(stem)
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（(][\s\u3000_＿-]*[)）]/g, '\u0000')
    .replace(/_{2,}|＿{2,}/g, '\u0000')
    .toLowerCase();
}

export interface AnswerPayload {
  letters?: string[];
  correct?: boolean;
  blanks?: string[];
}

function answerFingerprint(
  type: QuestionType,
  answer: AnswerPayload | null,
): string {
  if (!answer) return '';
  if (type === 'judge') return answer.correct ? 'T' : 'F';
  if (type === 'single' || type === 'multi') {
    // 多选题答案顺序无关：ABC 与 CBA 是同一道题。
    return [...(answer.letters ?? [])].sort().join('');
  }
  if (type === 'fill') {
    return (answer.blanks ?? []).map((item) => stemFingerprint(item)).join('|');
  }
  return '';
}

/** sha256(course|grade|volume|归一题干|归一答案)。落库进 questions.dedup_hash。 */
export function dedupHash(input: {
  course: string;
  grade: number;
  volume: number;
  type: QuestionType;
  stem: string;
  answer: AnswerPayload | null;
}): string {
  const key = [
    input.course,
    input.grade,
    input.volume,
    input.type,
    stemFingerprint(input.stem),
    answerFingerprint(input.type, input.answer),
  ].join('\u0001');
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// 答案结构校验（服务端第二道防线；解析端已归一，这里防绕过）
// ---------------------------------------------------------------------------

export type AnswerShape =
  { ok: true } | { ok: false; path: string; message: string };

export function validateAnswerShape(
  type: QuestionType,
  optionKeys: string[],
  answer: AnswerPayload | null,
): AnswerShape {
  /**
   * 「没有标准答案」是所有题型都允许的状态。
   * 两份模板里填空题与简述题都出现过 `答案：略`（真实答案写在解析里），
   * 强行要求答案会让一整批导入被 400 挡回去，而用户能改的只有解析文本。
   * 解析端对此给黄色警告「该题无法自动判分」，落库 answer=NULL、原文留 answer_raw，
   * 判分能力由使用方（App 自评）兜住。
   */
  if (!answer) return { ok: true };
  if (type === 'essay') return { ok: true };
  if (type === 'judge') {
    return typeof answer.correct === 'boolean'
      ? { ok: true }
      : {
          ok: false,
          path: 'answer.correct',
          message: '判断题答案必须是布尔值',
        };
  }
  if (type === 'fill') {
    const blanks = answer.blanks ?? [];
    return blanks.length > 0 && blanks.every((item) => item.trim().length > 0)
      ? { ok: true }
      : {
          ok: false,
          path: 'answer.blanks',
          message: '填空题至少要有一个非空答案段',
        };
  }
  const letters = answer.letters ?? [];
  if (letters.length === 0)
    return {
      ok: false,
      path: 'answer.letters',
      message: '选择题必须给出答案字母',
    };
  if (type === 'single' && letters.length > 1)
    return {
      ok: false,
      path: 'answer.letters',
      message: '单项选择题只能有一个答案字母，请改用多项选择题',
    };
  const unknown = letters.filter((key) => !optionKeys.includes(key));
  if (unknown.length > 0)
    return {
      ok: false,
      path: 'answer.letters',
      message: `答案字母不在选项里：${unknown.join('、')}`,
    };
  return { ok: true };
}

/** single/multi 必须有选项；judge/fill/essay 不接受选项（判断题由渲染端展开对/错）。 */
export function validateOptionsShape(
  type: QuestionType,
  options: { key: string; text: string }[] | null | undefined,
): AnswerShape {
  const list = options ?? [];
  const needs = type === 'single' || type === 'multi';
  if (needs && list.length < 2)
    return {
      ok: false,
      path: 'options',
      message: `${TYPE_LABELS[type]}至少要有两个选项`,
    };
  if (!needs && list.length > 0)
    return {
      ok: false,
      path: 'options',
      message: `${TYPE_LABELS[type]}不接受选项，请改用选择题或清空选项`,
    };
  const keys = list.map((item) => item.key);
  if (new Set(keys).size !== keys.length)
    return { ok: false, path: 'options', message: '选项字母重复' };
  if (list.some((item) => item.text.trim().length === 0))
    return { ok: false, path: 'options', message: '选项文本不能为空' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 抽卷：题型配比分配 + 可复现洗牌
// ---------------------------------------------------------------------------

/** 已确认的默认配比：单选 40% / 判断 20% / 填空 25% / 主观 15%。 */
export const DEFAULT_MIX: Record<QuestionType, number> = {
  single: 0.4,
  multi: 0,
  judge: 0.2,
  fill: 0.25,
  essay: 0.15,
};

/**
 * 按配比把 limit 拆成「每种题型要几道」。
 * 规则：先按 floor 分配，余数按配比小数部分从大到小补；
 * 某题型存量不足时把缺口让给其他题型（补位顺序也按配比从大到小），
 * 因此最终总数 = min(limit, 可用题数)，不会因为配比而少出题。
 */
export function allocateByMix(
  available: Record<string, number>,
  limit: number,
  mix: Record<string, number> = DEFAULT_MIX,
): Record<string, number> {
  const types = Object.keys(mix).filter((type) => (available[type] ?? 0) > 0);
  const total = types.reduce((sum, type) => sum + (available[type] ?? 0), 0);
  const target = Math.min(limit, total);
  if (target <= 0) return {};

  // 配比按参与题型重新归一，避免"库里只有判断题"时按比例少出。
  const weightSum = types.reduce((sum, type) => sum + mix[type], 0);
  const effective = new Map<string, number>();
  for (const type of types) {
    const weight = weightSum > 0 ? mix[type] / weightSum : 1 / types.length;
    effective.set(type, (target * weight) / 1);
  }

  const result: Record<string, number> = {};
  for (const type of types) result[type] = 0;
  let assigned = 0;
  for (const type of types) {
    const raw = effective.get(type) ?? 0;
    const base = Math.floor(raw);
    result[type] = Math.min(base, available[type] ?? 0);
    assigned += result[type];
  }

  // 余数 + 缺口补位：按配比小数部分降序，同分按题型名，保证结果可复现。
  const order = [...types].sort((a, b) => {
    const fracA = (effective.get(a) ?? 0) - Math.floor(effective.get(a) ?? 0);
    const fracB = (effective.get(b) ?? 0) - Math.floor(effective.get(b) ?? 0);
    if (fracB !== fracA) return fracB - fracA;
    if ((available[b] ?? 0) - result[b] !== (available[a] ?? 0) - result[a])
      return (
        (available[b] ?? 0) - result[b] - ((available[a] ?? 0) - result[a])
      );
    return a.localeCompare(b);
  });
  let cursor = 0;
  while (assigned < target) {
    const type = order[cursor % order.length];
    if ((available[type] ?? 0) > result[type]) {
      result[type] += 1;
      assigned += 1;
    }
    cursor += 1;
    if (cursor > target * (order.length + 2) + order.length) break;
  }
  return result;
}

/** mulberry32：32 位种子的确定性 PRNG。抽卷要能复现，所以不能用 Math.random。 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 按 seed 做 Fisher–Yates 洗牌（不改动入参）。 */
export function shuffle<T>(items: T[], seed: number): T[] {
  const copy = [...items];
  const random = seededRandom(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** 把「日期 + 作用域」折成一个稳定的 32 位种子，保证同一天同一册抽出同一卷。 */
export function drawSeed(input: {
  course: string;
  grade: number;
  volume: number;
  date: string;
  salt?: number;
}): number {
  const key = `${input.course}|${input.grade}|${input.volume}|${input.date}|${input.salt ?? 0}`;
  return (
    Number.parseInt(
      createHash('sha256').update(key).digest('hex').slice(0, 8),
      16,
    ) >>> 0
  );
}

export interface DrawCandidate {
  id: number;
  type: QuestionType;
}

/**
 * 抽卷核心：候选池（已排除最近 N 天出现过的题）→ 按题型配比分配 → 逐题型洗牌 → 汇总打散。
 * 题不足 minQuestions 道时交给服务层报 400「题库不足」，这里只如实返回能凑到的量。
 */
export function pickQuestions(
  pool: DrawCandidate[],
  limit: number,
  seed: number,
  mix: Record<string, number> = DEFAULT_MIX,
): DrawCandidate[] {
  const byType = new Map<string, DrawCandidate[]>();
  for (const item of pool) {
    const list = byType.get(item.type) ?? [];
    list.push(item);
    byType.set(item.type, list);
  }
  const available: Record<string, number> = {};
  for (const [type, list] of byType) available[type] = list.length;

  const quota = allocateByMix(available, limit, mix);
  const picked: DrawCandidate[] = [];
  for (const type of Object.keys(quota)) {
    const list = byType.get(type) ?? [];
    picked.push(
      ...shuffle(list, seed + type.length * 7919).slice(0, quota[type]),
    );
  }
  return shuffle(picked, seed + 104729);
}
