/**
 * 与 MySQL / Nest 无关的纯函数：幂等键、日期口径、时间格式转换。
 * 单独成文件是为了能在单元测试里逐条断言（见 test/domain.test.mjs）。
 */

/** `AppState` 里所有天粒度日期都是设备本地 `YYYY-MM-DD`，不做时区换算。 */
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
export function isDateKey(value: string): boolean {
  if (!DATE_KEY.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (month < 1 || month > 12) return false;
  const days = new Date(Date.UTC(year, month, 0)).getDate();
  return day >= 1 && day <= days;
}

/** 带毫秒的 ISO 8601，与前端 `new Date().toISOString()` 完全一致。 */
export function isIsoTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value);
}

/** mysql2 设了 dateStrings，DATETIME(3) 回来是 `YYYY-MM-DD HH:mm:ss.SSS`。 */
export function toIsoFromSql(value: string | Date | null): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const normalized = value.includes('T') ? value : value.replace(' ', 'T');
  return /Z$|[+-]\d{2}:?\d{2}$/.test(normalized)
    ? new Date(normalized).toISOString()
    : new Date(normalized + 'Z').toISOString();
}

/** 写库格式：UTC、空格分隔、保留毫秒。 */
export function toSqlDateTime(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('无效时间');
  return date.toISOString().replace('T', ' ').slice(0, 23);
}

/** 客户端可上传的 id 字符集，与参考工程一致，避免超长/空白主键。 */
export const CLIENT_ID = /^[a-zA-Z0-9:_-]{1,128}$/;

// ---------------------------------------------------------------------------
// 积分幂等键。服务端只认 (user_id, ref_id) 的唯一约束，
// 因此同一个业务动作无论重放多少次都只记一次账。
// ---------------------------------------------------------------------------
export const pointRef = {
  taskDone: (date: string, taskKey: string) => `task:${date}:${taskKey}`,
  dailyBonus: (date: string) => `bonus:${date}`,
  review: (reviewId: string) => `review:${reviewId}`,
  mastered: (reviewId: string) => `master:${reviewId}`,
  redeem: (redemptionId: string) => `redeem:${redemptionId}`,
};

/** 与前端 logic.ts 的 markTaskDone / reviewError / redeemReward 分值一致。 */
export const POINTS = {
  taskDone: 10,
  dailyBonus: 20,
  reviewCorrect: 5,
  reviewMastered: 10,
};

/**
 * 连续打卡天数。复刻前端 getStreak() 的口径：
 * 今天没学不代表断签，从昨天开始往回数——孩子晚上才学不会被误伤。
 */
export function computeStreak(
  dates: string[],
  today: string,
  maxLookback = 365,
): number {
  const studied = new Set(dates);
  let cursor = studied.has(today) ? today : addDays(today, -1);
  let count = 0;
  for (let i = 0; i < maxLookback; i += 1) {
    if (!studied.has(cursor)) break;
    count += 1;
    cursor = addDays(cursor, -1);
  }
  return count;
}

/** 纯日期加减，用 UTC 避免夏令时/时区把天数带偏。 */
export function addDays(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return shifted.toISOString().slice(0, 10);
}

/** 周一为一周起点，与前端 weekStartKey() 对齐。 */
export function weekStart(dateKey: string): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const offset = weekday === 0 ? -6 : 1 - weekday;
  return addDays(dateKey, offset);
}

/** 服务端"今天"：业务日期按 Asia/Shanghai 计，不受容器 TZ=UTC 影响。 */
export function todayKey(now = new Date(), offsetMinutes = 480): string {
  return new Date(now.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** 答对率四舍五入成整数百分比；分母为 0 返回 null（前端显示"—"）。 */
export function accuracyPercent(correct: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((correct / total) * 100);
}

/** 错题需要连续做对两次才算掌握（前端 reviewError 的规则）。 */
export const MASTER_STREAK = 2;
