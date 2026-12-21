import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accuracyPercent,
  addDays,
  computeStreak,
  isDateKey,
  isIsoTimestamp,
  pointRef,
  toIsoFromSql,
  toSqlDateTime,
  todayKey,
  weekStart,
} from '../dist/study/domain.js';

// ---------------------------------------------------------------- 日期口径

test('isDateKey 接受设备本地日、拒绝非法月日与时分秒', () => {
  assert.equal(isDateKey('2026-12-21'), true);
  assert.equal(isDateKey('2024-02-29'), true); // 闰年
  assert.equal(isDateKey('2026-02-29'), false);
  assert.equal(isDateKey('2026-13-01'), false);
  assert.equal(isDateKey('2026-00-10'), false);
  assert.equal(isDateKey('2026-12-0'), false);
  assert.equal(isDateKey('2026-12-21T00:00:00.000Z'), false);
});

test('isIsoTimestamp 要求毫秒与 Z，和前端 toISOString 对齐', () => {
  assert.equal(isIsoTimestamp('2026-12-21T09:15:29.477Z'), true);
  assert.equal(isIsoTimestamp('2026-12-21T09:15:29Z'), false);
  assert.equal(isIsoTimestamp('2026-12-21T09:15:29.477+08:00'), false);
});

test('addDays 跨年跨月不进位错乱', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(addDays('2026-12-21', 0), '2026-12-21');
});

test('weekStart 以周一为起点，周日归到上一周', () => {
  // 2026-12-21 是周一
  assert.equal(weekStart('2026-12-21'), '2026-12-21');
  assert.equal(weekStart('2026-12-22'), '2026-12-21');
  assert.equal(weekStart('2026-12-27'), '2026-12-21'); // 周日
  assert.equal(weekStart('2026-12-28'), '2026-12-28'); // 下周一
});

test('todayKey 按 Asia/Shanghai 自然日，不受容器 UTC 影响', () => {
  // UTC 16:00 = 北京次日 00:00
  assert.equal(todayKey(new Date('2026-12-21T16:00:00.000Z')), '2026-12-22');
  assert.equal(todayKey(new Date('2026-12-21T15:59:59.000Z')), '2026-12-21');
});

// ---------------------------------------------------------------- 时间转换

test('toSqlDateTime 产出 UTC 空格分隔带毫秒', () => {
  assert.equal(
    toSqlDateTime('2026-12-21T09:15:29.477Z'),
    '2026-12-21 09:15:29.477',
  );
});

test('toIsoFromSql 把 dateStrings 回来的格式还原成 ISO', () => {
  assert.equal(
    toIsoFromSql('2026-12-21 09:15:29.477'),
    '2026-12-21T09:15:29.477Z',
  );
  assert.equal(
    toIsoFromSql('2026-12-21T09:15:29.477Z'),
    '2026-12-21T09:15:29.477Z',
  );
  assert.equal(toIsoFromSql(null), null);
});

test('accuracyPercent 分母为零返回 null，否则四舍五入', () => {
  assert.equal(accuracyPercent(0, 0), null);
  assert.equal(accuracyPercent(3, 4), 75);
  assert.equal(accuracyPercent(2, 3), 67);
});

// ---------------------------------------------------------------- 积分幂等键

test('pointRef 生成的键格式稳定（改格式就是改历史账本，必须锁死）', () => {
  assert.equal(pointRef.taskDone('2026-12-21', 'mon-read-guanchao'), 'task:2026-12-21:mon-read-guanchao');
  assert.equal(pointRef.dailyBonus('2026-12-21'), 'bonus:2026-12-21');
  assert.equal(pointRef.review('r-1'), 'review:r-1');
  assert.equal(pointRef.mastered('r-1'), 'master:r-1');
  assert.equal(pointRef.redeem('d-1'), 'redeem:d-1');
});

test('同一业务动作重复生成的 ref_id 完全一致（幂等前提）', () => {
  assert.equal(
    pointRef.taskDone('2026-12-21', 'mon-errors'),
    pointRef.taskDone('2026-12-21', 'mon-errors'),
  );
});

// ---------------------------------------------------------------- streak 口径

test('computeStreak 复刻前端规则：今天没学不算断签，从昨天往回数', () => {
  const today = '2026-12-21';
  assert.equal(computeStreak([today], today), 1);
  assert.equal(
    computeStreak(['2026-12-20', '2026-12-21'], today),
    2,
  );
  // 今天没打卡，从昨天起算
  assert.equal(computeStreak(['2026-12-19', '2026-12-20'], today), 2);
  // 中间断一天
  assert.equal(computeStreak(['2026-12-18', '2026-12-20'], today), 1);
  // 完全没学
  assert.equal(computeStreak([], today), 0);
  assert.equal(computeStreak(['2026-12-10'], today), 0);
});
