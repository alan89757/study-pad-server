#!/usr/bin/env node
/**
 * 只读冒烟：确认某个已运行实例连通、鉴权生效、数据能读出来。
 * 不写入任何业务数据，可在生产上跑。
 *
 *   API_URL=http://127.0.0.1:3001/api API_KEY=*** node scripts/smoke.mjs
 */
import 'dotenv/config';

const api = (process.env.API_URL ?? 'http://127.0.0.1:3001/api').replace(/\/$/, '');
const key = process.env.API_KEY ?? process.env.SHARED_API_KEY ?? '';
const username = process.env.SMOKE_USERNAME ?? '';
const password = process.env.SMOKE_PASSWORD ?? '';

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  if (!key) throw new Error('请设置 API_KEY 环境变量');

  // 1) 不带密钥必须 401（守卫生效）
  const anonymous = await fetch(`${api}/snapshot`);
  check('缺少 X-API-Key 返回 401', anonymous.status === 401, `实际 ${anonymous.status}`);

  // 2) health 携带密钥应 database: up
  const health = await fetch(`${api}/health`, { headers: { 'X-API-Key': key } });
  const healthBody = await health.json().catch(() => null);
  check(
    'health 显示数据库连通',
    health.ok && healthBody?.database === 'up',
    JSON.stringify(healthBody),
  );

  // 3) Swagger 可访问（生产建议按需关闭）
  const docs = await fetch(`${api}/docs-json`);
  check('OpenAPI 文档可访问', docs.ok, `HTTP ${docs.status}`);

  if (!username || !password) {
    check('跳过登录类检查（未设置 SMOKE_USERNAME / SMOKE_PASSWORD）', true);
  } else {
    const login = await fetch(`${api}/auth/login`, {
      method: 'POST',
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const session = await login.json().catch(() => null);
    check('账号登录成功', login.ok && Boolean(session?.token), `user=${session?.user?.username ?? '?'}`);
    if (!session?.token) throw new Error('登录失败，后续检查中止');
    const bearer = { 'X-API-Key': key, Authorization: `Bearer ${session.token}` };

    const snapshot = await fetch(`${api}/snapshot`, { headers: bearer });
    const etag = snapshot.headers.get('etag');
    const scope = snapshot.headers.get('x-study-pad-data-scope');
    const body = await snapshot.json().catch(() => null);
    check('GET /snapshot 返回快照', snapshot.ok && body?.version === 1);
    check('响应带 ETag 供 If-Match 使用', Boolean(etag), `etag=${etag}`);
    check(
      '响应带数据作用域回执',
      /^user:\d+$/.test(scope ?? ''),
      `scope=${scope}`,
    );
    check(
      '积分由服务端账本给出',
      Number.isInteger(body?.points),
      `points=${body?.points}`,
    );

    const stats = await fetch(`${api}/stats?days=7`, { headers: bearer });
    const statsBody = await stats.json().catch(() => null);
    check(
      'GET /stats 字段齐备',
      stats.ok &&
        ['daysStudied', 'readingAccuracy', 'streak', 'points'].every((k) => k in (statsBody ?? {})),
      `tasksDone=${statsBody?.tasksDone} streak=${statsBody?.streak}`,
    );

    const errors = await fetch(`${api}/errors`, { headers: bearer });
    const list = await errors.json().catch(() => null);
    check(
      'GET /errors 返回数组',
      errors.ok && Array.isArray(list),
      `${list?.length ?? 0} 条错题`,
    );

    const wrongKey = await fetch(`${api}/snapshot`, {
      headers: { 'X-API-Key': key + '0', Authorization: `Bearer ${session.token}` },
    });
    check('错误 X-API-Key 被拒', wrongKey.status === 401, `实际 ${wrongKey.status}`);
  }

  const failed = checks.filter((item) => !item.ok);
  console.log(
    `\n${checks.length - failed.length}/${checks.length} 通过${
      failed.length ? '：\n  ' + failed.map((f) => f.name).join('\n  ') : ''
    }`,
  );
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`冒烟失败：${error.message}`);
  process.exitCode = 1;
});
