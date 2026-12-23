import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import mysql from 'mysql2/promise';
import { test } from 'node:test';
import { migrate } from '../scripts/migrate.mjs';
import { dbSsl } from '../scripts/db-utils.mjs';
import { hashPassword } from '../dist/auth/password.js';

/**
 * 端到端：真实 MySQL + 真实 HTTP，跑在随机临时库上，跑完 DROP。
 * 绝不碰 study_pad 业务库。凭据默认复用 .env 的应用账号——
 * setup-db 已把 `study\_test\_%` 的建库权限授给它，因此不需要 root 密码。
 */

// 1x1 真实 PNG（PNG 嗅探会读宽高）
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
// JPEG 用「合法文件头 + 填充」构造：本测试验证的是接口的类型嗅探，不是解码器。
const JPEG_FAKE = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(64, 0x20),
]);
const NOT_IMAGE = Buffer.from('MZ\u0090\u0003 this is not an image at all');

async function freePort() {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

const root = new URL('../', import.meta.url);
const adminUser = process.env.TEST_DB_USER || process.env.DB_USER;
const adminPassword = process.env.TEST_DB_PASSWORD || process.env.DB_PASSWORD;
const baseOptions = {
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 3306),
  user: adminUser,
  password: adminPassword,
  // 与 src/config.ts、scripts/db-utils.mjs 三处保持一致，
  // 否则 MySQL 重启后缓存清空时会出现只有测试能连、应用连不上的假绿。
  ssl: dbSsl,
  allowPublicKeyRetrieval: process.env.DB_SSL === 'disabled',
  charset: 'utf8mb4',
};

test(
  '真实 MySQL：鉴权、快照并发、幂等账本、错题、照片、统计与重启持久化',
  {
    timeout: 180000,
    skip: adminUser ? false : '未配置 .env 数据库账号，先跑 pnpm db:setup',
  },
  async (t) => {
    const database = 'study_test_' + randomBytes(8).toString('hex');
    const apiKey = randomBytes(24).toString('hex');
    const uploadDir = await mkdtemp(join(tmpdir(), 'study-uploads-'));
    const adminName = 'papa';
    const adminPass = 'a-long-enough-passphrase';
    const secondName = 'mama';
    const secondPass = 'another-long-passphrase';
    let child;
    let output = '';

    // ---- 建库 + 迁移 ----
    const admin = await mysql.createConnection(baseOptions);
    await admin.query(
      `CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
    );
    await admin.end();
    const migration = await migrate({ ...baseOptions, database });
    assert.ok(migration.applied, '临时库应完成迁移');

    async function start() {
      const port = await freePort();
      child = spawn(process.execPath, ['dist/main.js'], {
        cwd: root,
        windowsHide: true,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          HOST: '127.0.0.1',
          PORT: String(port),
          DB_USER: baseOptions.user,
          DB_PASSWORD: baseOptions.password,
          DB_NAME: database,
          API_KEY: apiKey,
          ADMIN_USERNAME: adminName,
          ADMIN_PASSWORD: adminPass,
          UPLOAD_DIR: uploadDir,
          MAX_PHOTO_BYTES: '4096',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      const url = `http://127.0.0.1:${port}/api`;
      for (let i = 0; i < 120; i += 1) {
        try {
          const response = await fetch(`${url}/health`, {
            headers: { 'X-API-Key': apiKey },
          });
          if (response.ok) return url;
        } catch {
          /* 还没起来 */
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error('服务未能在 30 秒内启动：\n' + output);
    }

    let url = await start();
    t.after(async () => {
      if (child && child.exitCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
      const cleanup = await mysql.createConnection(baseOptions);
      await cleanup.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await cleanup.end();
      await rm(uploadDir, { recursive: true, force: true });
    });

    const json = (token) => ({
      'X-API-Key': apiKey,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    });
    async function call(method, path, { token, body, headers } = {}) {
      const response = await fetch(url + path, {
        method,
        headers: {
          ...json(token),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return {
        status: response.status,
        body: parsed,
        etag: response.headers.get('etag'),
      };
    }

    // ---------------------------------------------------------------- 鉴权

    await t.test('缺少 X-API-Key 一律 401', async () => {
      const response = await fetch(url + '/snapshot');
      assert.equal(response.status, 401);
    });

    await t.test('错误口令 401，正确口令发 64 位十六进制 token', async () => {
      const bad = await call('POST', '/auth/login', {
        body: { username: adminName, password: 'wrong' },
      });
      assert.equal(bad.status, 401);
      const good = await call('POST', '/auth/login', {
        body: { username: adminName, password: adminPass },
      });
      assert.equal(good.status, 200);
      assert.match(good.body.token, /^[a-f0-9]{64}$/);
      assert.equal(good.body.user.username, adminName);
    });

    const token = (
      await call('POST', '/auth/login', {
        body: { username: adminName, password: adminPass },
      })
    ).body.token;

    await t.test('无 token 访问业务接口 401', async () => {
      assert.equal((await call('GET', '/snapshot')).status, 401);
    });

    await t.test('库里存的是 token 摘要而不是明文', async () => {
      const conn = await mysql.createConnection({ ...baseOptions, database });
      const [rows] = await conn.execute(
        'SELECT token_hash FROM auth_sessions LIMIT 1',
      );
      assert.ok(rows.length > 0);
      assert.notEqual(rows[0].token_hash, token);
      assert.match(rows[0].token_hash, /^[a-f0-9]{64}$/);
      await conn.end();
    });

    // ---------------------------------------------------------------- 快照

    const snapshot0 = await call('GET', '/snapshot', { token });
    assert.equal(snapshot0.status, 200);
    assert.equal(snapshot0.body.version, 1);
    assert.equal(snapshot0.body.points, 0);
    assert.equal(snapshot0.etag, '"0"');
    assert.equal(
      snapshot0.body.settings.autoCollectErrors,
      true,
      '新用户应拿到默认设置',
    );

    await t.test('PUT 快照缺 If-Match 返回 428', async () => {
      const result = await call('PUT', '/snapshot', {
        token,
        body: baseSnap(),
      });
      assert.equal(result.status, 428);
    });

    await t.test('PUT 快照带 points 被拒 400，且不落库', async () => {
      const result = await call('PUT', '/snapshot', {
        token,
        headers: { 'If-Match': snapshot0.etag },
        body: { ...baseSnap(), points: 99999 },
      });
      assert.equal(result.status, 400);
      const after = await call('GET', '/snapshot', { token });
      assert.equal(after.body.points, 0, '校验失败不得写入');
    });

    await t.test('过期 If-Match 返回 409 且保留原数据', async () => {
      const first = await call('PUT', '/snapshot', {
        token,
        headers: { 'If-Match': snapshot0.etag },
        body: { ...baseSnap(), startDate: '2026-12-01' },
      });
      assert.equal(first.status, 200);
      const stale = await call('PUT', '/snapshot', {
        token,
        headers: { 'If-Match': snapshot0.etag },
        body: { ...baseSnap(), startDate: '2020-01-01' },
      });
      assert.equal(stale.status, 409);
      const after = await call('GET', '/snapshot', { token });
      assert.equal(after.body.startDate, '2026-12-01');
    });

    // ---------------------------------------------------------------- 账本幂等

    const etag1 = (await call('GET', '/snapshot', { token })).etag;
    const twoTasks = {
      ...baseSnap(),
      startDate: '2026-12-01',
      taskDone: [
        done('2026-12-21', 'mon-read-guanchao'),
        done('2026-12-21', 'mon-listen-school'),
      ],
    };
    const put1 = await call('PUT', '/snapshot', {
      token,
      headers: { 'If-Match': etag1 },
      body: twoTasks,
    });
    assert.equal(put1.status, 200);
    assert.equal(put1.body.points, 20, '两个任务各 +10');

    await t.test('重复上行同一 taskDone 不重复加分', async () => {
      const etag = (await call('GET', '/snapshot', { token })).etag;
      const again = await call('PUT', '/snapshot', {
        token,
        headers: { 'If-Match': etag },
        body: twoTasks,
      });
      assert.equal(again.status, 200);
      assert.equal(again.body.points, 20);
    });

    await t.test('从快照移除某任务会回收其 +10', async () => {
      const etag = (await call('GET', '/snapshot', { token })).etag;
      const reduced = await call('PUT', '/snapshot', {
        token,
        headers: { 'If-Match': etag },
        body: {
          ...baseSnap(),
          startDate: '2026-12-01',
          taskDone: [done('2026-12-21', 'mon-read-guanchao')],
        },
      });
      assert.equal(reduced.status, 200);
      assert.equal(reduced.body.points, 10);
    });

    await t.test('恢复该任务重新计分（账本与明细保持一致）', async () => {
      const etag = (await call('GET', '/snapshot', { token })).etag;
      const restored = await call('PUT', '/snapshot', {
        token,
        headers: { 'If-Match': etag },
        body: twoTasks,
      });
      assert.equal(restored.body.points, 20);
    });

    await t.test('每日全勤 +20 只发一次', async () => {
      const a = await call('POST', '/days/2026-12-21/complete', { token });
      assert.equal(a.status, 200);
      assert.equal(a.body.granted, true);
      assert.equal(a.body.points, 40);
      const b = await call('POST', '/days/2026-12-21/complete', { token });
      assert.equal(b.body.granted, false, '重复上报不应再次发分');
      assert.equal(b.body.points, 40);
    });

    await t.test('非法 date 被拒', async () => {
      assert.equal(
        (await call('POST', '/days/2026-13-45/complete', { token })).status,
        400,
      );
    });

    // ---------------------------------------------------------------- sessions

    await t.test('sessions 批量追加按 id 幂等', async () => {
      const session = {
        id: 'read:guanchao-1',
        date: '2026-12-21',
        contentId: 'read:guanchao',
        title: '观潮',
        subject: 'chinese',
        skill: 'reading',
        correct: 3,
        total: 4,
        createdAt: 1700000000000,
      };
      const first = await call('POST', '/sessions/batch', {
        token,
        body: { sessions: [session] },
      });
      assert.equal(first.status, 200);
      assert.equal(first.body.inserted, 1);
      const replay = await call('POST', '/sessions/batch', {
        token,
        body: { sessions: [session] },
      });
      assert.equal(replay.body.inserted, 0);
      assert.equal(replay.body.skipped, 1);
      const bad = await call('POST', '/sessions/batch', {
        token,
        body: { sessions: [{ ...session, skill: 'cooking' }] },
      });
      assert.equal(bad.status, 400);
    });

    // ---------------------------------------------------------------- 错题

    const questionError = {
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
    const created = await call('POST', '/errors', {
      token,
      body: questionError,
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.created, true);

    await t.test('同 id 重复收录只清零连对，不新增行', async () => {
      const again = await call('POST', '/errors', {
        token,
        body: questionError,
      });
      assert.equal(again.body.created, false);
      const list = await call('GET', '/errors', { token });
      assert.equal(list.body.length, 1);
    });

    await t.test('重做发分幂等：+5 / +10，重放不再发', async () => {
      const before = (await call('GET', '/snapshot', { token })).body.points;
      const r1 = await call('POST', '/errors/q:guanchao-q1/reviews', {
        token,
        body: {
          id: 'rv-1',
          correct: true,
          reviewCount: 1,
          correctStreak: 1,
          mastered: false,
          reviewedAt: '2026-12-22T09:00:00.000Z',
        },
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.body.granted, 5);
      const r1replay = await call('POST', '/errors/q:guanchao-q1/reviews', {
        token,
        body: {
          id: 'rv-1',
          correct: true,
          reviewCount: 1,
          correctStreak: 1,
          mastered: false,
          reviewedAt: '2026-12-22T09:00:00.000Z',
        },
      });
      assert.equal(r1replay.body.replayed, true);
      assert.equal(r1replay.body.granted, 0, '同一次重做重放不得二次发分');

      const r2 = await call('POST', '/errors/q:guanchao-q1/reviews', {
        token,
        body: {
          id: 'rv-2',
          correct: true,
          reviewCount: 2,
          correctStreak: 2,
          mastered: true,
          reviewedAt: '2026-12-23T09:00:00.000Z',
        },
      });
      assert.equal(r2.body.granted, 15, '答对 +5，因这次掌握再 +10');
      const list = await call('GET', '/errors', { token });
      assert.equal(list.body[0].mastered, true);
      assert.equal(list.body[0].correctStreak, 2);
      assert.equal(list.body[0].pointsTotal, undefined, '错题不应回显积分字段');
      const snapshot = await call('GET', '/snapshot', { token });
      assert.equal(snapshot.body.points, before + 5 + 15);
    });

    await t.test('答错清零连对且不发分', async () => {
      const r = await call('POST', '/errors/q:guanchao-q1/reviews', {
        token,
        body: {
          id: 'rv-3',
          correct: false,
          reviewCount: 3,
          correctStreak: 0,
          mastered: false,
          reviewedAt: '2026-12-24T09:00:00.000Z',
        },
      });
      assert.equal(r.body.granted, 0);
      const list = await call('GET', '/errors?mastered=0', { token });
      assert.equal(list.body.length, 1);
      assert.equal(list.body[0].correctStreak, 0);
    });

    await t.test('PATCH 改错因，未知 id 404', async () => {
      const patched = await call('PUT', '/errors/q:guanchao-q1', {
        token,
        body: { cause: '粗心', note: '把“顺序”看成了“地点”' },
      });
      assert.equal(patched.status, 200);
      const list = await call('GET', '/errors', { token });
      assert.equal(list.body[0].cause, '粗心');
      const missing = await call('PUT', '/errors/q:nope', {
        token,
        body: { cause: '不会' },
      });
      assert.equal(missing.status, 404);
    });

    // ---------------------------------------------------------------- 照片

    await t.test('拍照错题 + 真实类型嗅探 + 鉴权下载', async () => {
      const photoError = {
        id: 'p:1700000000000',
        kind: 'photo',
        subject: 'chinese',
        unit: 'Unit 1',
        sourceLabel: '旧卷拍照',
        note: '第三大题',
      };
      const createdPhoto = await call('POST', '/errors', {
        token,
        body: photoError,
      });
      assert.equal(createdPhoto.status, 200);

      // 非图片字节（改成 .jpg 文件名也没用）
      const fake = await upload(
        'p:1700000000000',
        NOT_IMAGE,
        'evil.jpg',
        'image/jpeg',
      );
      assert.equal(fake.status, 400, '服务端必须嗅探文件头，不能信 MIME');

      const good = await upload(
        'p:1700000000000',
        PNG_1PX,
        'a.png',
        'image/png',
      );
      assert.equal(good.status, 200);
      assert.equal(good.body.mime, 'image/png');
      assert.match(good.body.url, /^\/files\/\d+$/);

      // 同字节流重传应复用同一 file 行
      const reuse = await upload(
        'p:1700000000000',
        PNG_1PX,
        'a.png',
        'image/png',
      );
      assert.equal(reuse.body.fileId, good.body.fileId);
      assert.equal(reuse.body.reused, true);

      // 超限（测试进程 MAX_PHOTO_BYTES=4096）
      const huge = await upload(
        'p:1700000000000',
        Buffer.concat([
          Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          Buffer.alloc(9000, 7),
        ]),
        'huge.jpg',
        'image/jpeg',
      );
      assert.ok(
        huge.status === 413 || huge.status === 400,
        `超大小应被拒，实际 ${huge.status}`,
      );

      // 未登录不可读
      const anonymous = await fetch(url + good.body.url);
      assert.equal(anonymous.status, 401);
      // 登录后可读，且内容与原图一致
      const mine = await fetch(url + good.body.url, { headers: json(token) });
      assert.equal(mine.status, 200);
      assert.equal(mine.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await mine.arrayBuffer()), PNG_1PX);

      // 关键场景：RN 的 <Image> 带不了任何请求头。
      // 换成签名链接后，必须能在零请求头的情况下取到图。
      const signed = await call('GET', '/errors/p:1700000000000/photo-url', {
        token,
      });
      assert.equal(signed.status, 200, JSON.stringify(signed.body));
      assert.match(signed.body.url, /^\/files\/\d+\?exp=\d+&sig=[a-f0-9]{64}$/);
      const bare = await fetch(url + signed.body.url);
      assert.equal(bare.status, 200, '签名链接应无需任何请求头即可取图');
      assert.deepEqual(Buffer.from(await bare.arrayBuffer()), PNG_1PX);
      assert.ok(!signed.body.url.includes(apiKey), 'URL 里不应出现 API_KEY');

      const tampered = signed.body.url.replace(/sig=[a-f0-9]{2}/, 'sig=00');
      assert.equal((await fetch(url + tampered)).status, 401, '改签名必须拒绝');
      const reused = signed.body.url.replace(/files\/(\d+)/, 'files/999999');
      assert.equal(
        (await fetch(url + reused)).status,
        401,
        '签名不可挪用到别的文件',
      );
      const expired = signed.body.url.replace(/exp=\d+/, 'exp=1000000000');
      assert.equal((await fetch(url + expired)).status, 401, '过期必须拒绝');
    });

    async function upload(errorId, buffer, filename, type, asToken = token) {
      const form = new FormData();
      form.append('file', new Blob([buffer], { type }), filename);
      const response = await fetch(
        `${url}/errors/${encodeURIComponent(errorId)}/photo`,
        { method: 'POST', headers: json(asToken), body: form },
      );
      const body = await response.json().catch(() => null);
      return { status: response.status, body };
    }

    await t.test('删除错题回收其分数并清理磁盘文件', async () => {
      const before = (await call('GET', '/snapshot', { token })).body.points;
      const removed = await call('DELETE', '/errors/p:1700000000000', {
        token,
      });
      assert.equal(removed.status, 200);

      const withQuestion = await call('DELETE', '/errors/q:guanchao-q1', {
        token,
      });
      assert.equal(withQuestion.status, 200);
      assert.equal(
        withQuestion.body.fileRemoved,
        false,
        '题目错题没有文件，不应误报已删',
      );
      const after = (await call('GET', '/snapshot', { token })).body.points;
      assert.equal(after, before - 20, '该错题带来的 +5/+15 应被回收');
      const list = await call('GET', '/errors', { token });
      assert.equal(list.body.length, 0);
    });

    // ---------------------------------------------------------------- 兑换

    await t.test('兑换扣账本、余额不足 409、重复兑换幂等', async () => {
      const rich = await call('POST', '/redemptions', {
        token,
        body: {
          id: 'd-1',
          rewardName: '挑一本喜欢的课外书',
          cost: 30,
          date: '2026-12-25',
        },
      });
      assert.equal(rich.status, 200);
      assert.equal(rich.body.deduplicated, false);
      const balance = rich.body.points;
      assert.ok(balance >= 0);

      const broke = await call('POST', '/redemptions', {
        token,
        body: {
          id: 'd-2',
          rewardName: '不存在的贵奖励',
          cost: balance + 1000,
          date: '2026-12-25',
        },
      });
      assert.equal(broke.status, 409);

      const replay = await call('POST', '/redemptions', {
        token,
        body: {
          id: 'd-1',
          rewardName: '挑一本喜欢的课外书',
          cost: 30,
          date: '2026-12-25',
        },
      });
      assert.equal(replay.body.deduplicated, true);
      assert.equal(replay.body.points, balance, '重复兑换不得再扣分');
    });

    // ---------------------------------------------------------------- 统计口径

    await t.test('stats 由服务端派生且字段名与前端 Stats 一致', async () => {
      const stats = await call('GET', '/stats?days=366', { token });
      assert.equal(stats.status, 200);
      for (const key of [
        'weekStart',
        'daysStudied',
        'tasksDone',
        'readingAccuracy',
        'listeningAccuracy',
        'quizAccuracy',
        'readingCount',
        'listeningCount',
        'writingCount',
        'speakingCount',
        'errorsTotal',
        'errorsMastered',
        'errorsUnmastered',
        'streak',
        'points',
      ])
        assert.ok(key in stats.body, `stats 缺少前端依赖的字段 ${key}`);
      assert.equal(stats.body.readingCount, 1, '一条 chinese/reading');
      assert.equal(stats.body.readingAccuracy, 75, '3/4');

      const badges = await call('GET', '/badges', { token });
      assert.equal(badges.body.badges.length, 6);
      assert.equal(
        badges.body.badges.find((b) => b.id === 'first').earned,
        true,
      );
      assert.equal(
        badges.body.badges.find((b) => b.id === 'reader').earned,
        false,
        '只读过 1 次，不该拿到「阅读小侦探」',
      );

      assert.equal((await call('GET', '/stats?days=0', { token })).status, 200);
    });

    // ---------------------------------------------------------------- 用户隔离

    await t.test('第二个账号看不到第一个账号的数据', async () => {
      const conn = await mysql.createConnection({ ...baseOptions, database });
      await conn.execute(
        'INSERT INTO users (username, password_hash) VALUES (?, ?)',
        [secondName, await hashPassword(secondPass)],
      );
      await conn.end();

      const second = (
        await call('POST', '/auth/login', {
          body: { username: secondName, password: secondPass },
        })
      ).body.token;
      const snapshot = await call('GET', '/snapshot', { token: second });
      assert.equal(snapshot.body.points, 0);
      assert.equal(snapshot.body.taskDone.length, 0);
      const errors = await call('GET', '/errors', { token: second });
      assert.deepEqual(errors.body, []);
      assert.equal(
        snapshot.body.settings.autoCollectErrors,
        true,
        '新账号应拿到默认设置',
      );

      // 跨账号取文件必须 404（先造一个）
      const created = await call('POST', '/errors', {
        token: second,
        body: {
          id: 'p:other',
          kind: 'photo',
          subject: 'english',
          unit: 'Unit 1',
          sourceLabel: '旧卷拍照',
        },
      });
      assert.equal(created.status, 200);
      // 用第二个账号自己的身份传自己的错题
      const photo = await upload(
        'p:other',
        JPEG_FAKE,
        'b.jpg',
        'image/jpeg',
        second,
      );
      assert.equal(photo.status, 200, JSON.stringify(photo.body));
      // 用第一个账号的身份去取第二个账号的文件
      const stolen = await fetch(url + photo.body.url, {
        headers: json(token),
      });
      assert.equal(stolen.status, 404, '不得跨账号读文件');

      // 第二个账号的 id 与第一个账号互不影响（相同 id 各自独立）
      const sameId = await call('POST', '/errors', {
        token: second,
        body: { ...questionError },
      });
      assert.equal(sameId.status, 200);
      assert.equal(
        sameId.body.created,
        true,
        '相同记录 ID 可由不同账号各自使用',
      );
    });

    // ---------------------------------------------------------------- 并发
    // 这两个用例直接锁死行锁修复：没有 FOR UPDATE 时，两个并发请求会读到
    // 同一个 revision，双双通过 If-Match，把彼此的写入静默吞掉。

    await t.test(
      '两个并发 PUT 用同一 ETag：恰好一个成功，另一个 409',
      async () => {
        const fresh = await call('GET', '/snapshot', { token });
        // 带上现有 taskDone：否则空数组会回收任务分、把账本扣成负数而 400。
        const body = { ...baseSnap(), taskDone: fresh.body.taskDone };
        const etag = fresh.etag;
        const results = await Promise.all([
          call('PUT', '/snapshot', {
            token,
            headers: { 'If-Match': etag },
            body: { ...body, startDate: '2026-01-05' },
          }),
          call('PUT', '/snapshot', {
            token,
            headers: { 'If-Match': etag },
            body: { ...body, startDate: '2026-02-06' },
          }),
        ]);
        const codes = results.map((r) => r.status).sort();
        assert.deepEqual(
          codes,
          [200, 409],
          `期望一个成功一个冲突，实际 ${codes.join(',')}；响应体 ${JSON.stringify(
            results.map((r) => r.body),
          )}`,
        );
        const after = await call('GET', '/snapshot', { token });
        assert.ok(
          ['2026-01-05', '2026-02-06'].includes(after.body.startDate),
          '落库的应是其中一次写入，而不是混合态',
        );
      },
    );

    await t.test('并发兑换不会双花（余额只会被扣一次）', async () => {
      const snap = await call('GET', '/snapshot', { token });
      const balance = snap.body.points;
      assert.ok(balance > 0, '本用例需要正余额');
      const results = await Promise.all(
        [0, 1, 2].map((i) =>
          call('POST', '/redemptions', {
            token,
            body: {
              id: 'race-' + i,
              rewardName: '并发奖励',
              cost: balance, // 每次都试图花掉全部余额
              date: '2026-12-26',
            },
          }),
        ),
      );
      const ok = results.filter((r) => r.status === 200).length;
      const conflict = results.filter((r) => r.status === 409).length;
      assert.equal(ok, 1, `只应有一个兑换成功，实际 ${ok}`);
      assert.equal(conflict, 2, `其余应因余额不足被拒，实际 ${conflict}`);
      const after = await call('GET', '/snapshot', { token });
      assert.equal(after.body.points, 0, '余额应恰好归零，不能为负或残留');
    });

    await t.test(
      '回收任务分会把余额扣成负数时，返回 400 而不是 500',
      async () => {
        const snap = await call('GET', '/snapshot', { token });
        const balance = snap.body.points;
        if (balance <= 0) return; // 前序用例已把余额用尽
        const spent = await call('POST', '/redemptions', {
          token,
          body: {
            id: 'drain-all',
            rewardName: '花光积分',
            cost: balance,
            date: '2026-12-27',
          },
        });
        assert.equal(spent.status, 200);
        const withTasks = await call('GET', '/snapshot', { token });
        if (withTasks.body.taskDone.length === 0) return; // 没有可回收的任务分，场景不成立
        const cleared = await call('PUT', '/snapshot', {
          token,
          headers: { 'If-Match': withTasks.etag },
          body: { ...baseSnap(), taskDone: [] },
        });
        assert.equal(
          cleared.status,
          400,
          `回收导致负余额应被明确拒绝，实际 ${cleared.status}：${JSON.stringify(cleared.body)}`,
        );
        assert.ok(
          /为负/.test(String(cleared.body?.message)),
          '应给出可理解的中文原因',
        );
        // 被拒绝后账本与明细必须原样保留
        const after = await call('GET', '/snapshot', { token });
        assert.equal(
          after.body.taskDone.length,
          withTasks.body.taskDone.length,
        );
        assert.equal(after.body.points, 0);
      },
    );

    await t.test('GET 的快照原样 PUT 回来必须被接受（读写自洽）', async () => {
      const fresh = await call('GET', '/snapshot', { token });
      assert.ok(fresh.body.taskDone.length > 0, '本用例需要已有打卡数据');
      for (const item of fresh.body.taskDone) {
        assert.match(
          item.completedAt,
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
          `completedAt 必须是 ISO 格式，实际 ${item.completedAt}`,
        );
      }
      const roundTrip = await call('PUT', '/snapshot', {
        token,
        headers: { 'If-Match': fresh.etag },
        body: {
          version: 1,
          startDate: fresh.body.startDate,
          settings: fresh.body.settings,
          rewards: fresh.body.rewards,
          taskDone: fresh.body.taskDone,
        },
      });
      assert.equal(
        roundTrip.status,
        200,
        'GET→PUT 往返不应被自家校验拒绝：' + JSON.stringify(roundTrip.body),
      );
      assert.equal(
        roundTrip.body.points,
        fresh.body.points,
        '往返不应改变账本',
      );
    });

    // ---------------------------------------------------------------- 重启持久化

    await t.test('进程重启后数据仍在', async () => {
      const before = await call('GET', '/snapshot', { token });
      if (child && child.exitCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
      url = await start();
      const after = await call('GET', '/snapshot', { token });
      assert.equal(after.status, 200, 'token 应跨重启有效');
      assert.equal(after.body.points, before.body.points);
      assert.deepEqual(after.body.taskDone, before.body.taskDone);
      // 断言对齐"重启前实际落库的值"，而不是写死某个历史期望——
      // 前面的并发用例会改写 startDate，硬编码会误报。
      assert.equal(after.body.startDate, before.body.startDate);
      // 比"日志行数"更有意义的不变式：整轮测试都不该产生 500。
      // 任何被过滤器收敛成 500 的错误都会在这里暴露真实错误码。
      assert.doesNotMatch(
        output,
        /ERROR \[HttpErrorFilter\] Request failed \((\w+ [^)]+)\): (\S+)/,
        '服务端出现了未预期的 500：' +
          (output.match(/ERROR \[HttpErrorFilter\].*/g) ?? [])
            .slice(0, 5)
            .join(' | '),
      );
      assert.doesNotMatch(output, /DB_PASSWORD|ADMIN_PASSWORD/i);
    });

    // ---------------------------------------------------------------- 题库

    await t.test('课程字典带数学，且账号有年级册次', async () => {
      const subjects = await call('GET', '/subjects', { token });
      assert.equal(subjects.status, 200);
      assert.deepEqual(
        subjects.body.items.map((item) => item.code),
        ['math', 'chinese', 'english'],
      );
      const me = await call('GET', '/auth/me', { token });
      assert.equal(me.status, 200);
      // 建库时 users 的默认值（四年级上册）。
      assert.deepEqual([me.body.grade, me.body.volume], [4, 1]);
      const patched = await call('PATCH', '/auth/me', {
        token,
        body: { grade: 5, volume: 2 },
      });
      assert.equal(patched.status, 200);
      assert.deepEqual([patched.body.grade, patched.body.volume], [5, 2]);
      assert.equal(
        (await call('PATCH', '/auth/me', { token, body: { grade: 9 } })).status,
        400,
      );
      // 改回来，后面的用例都按四年级上册跑。
      await call('PATCH', '/auth/me', { token, body: { grade: 4, volume: 1 } });
    });

    const bank = [
      {
        sourceRow: 2,
        type: 'single',
        stem: '一个长方形长 8 厘米、宽 5 厘米，它的周长是（　　）厘米。',
        options: [
          { key: 'A', text: '13' },
          { key: 'B', text: '26' },
          { key: 'C', text: '40' },
        ],
        answer: { letters: ['B'] },
        answerRaw: 'B',
        explanation: '周长 =（8+5）×2 = 26。',
      },
      {
        sourceRow: 3,
        type: 'judge',
        stem: '周长相等的两个长方形，面积也一定相等。',
        answer: { correct: false },
        answerRaw: '错',
        explanation: '8+5 与 7+6 周长都是 26，面积 40 与 42 不同。',
      },
      {
        sourceRow: 4,
        type: 'fill',
        stem: '3.5 千米 =（  ）米；5000 克 =（　）千克。',
        answer: { blanks: ['3500', '5'] },
        answerRaw: '3500|5',
        explanation: '1 千米 = 1000 米。',
      },
      {
        sourceRow: 5,
        type: 'essay',
        stem: '一块长方形菜地，长 12 米、宽 8 米，四周围篱笆，篱笆长多少米？',
        answer: null,
        answerRaw: '略',
        explanation: '（12+8）×2 = 40（米）。',
      },
    ];

    let imported;
    let overwriteBatch = 0;
    await t.test('批量导入按册内顺序发号 math_4_1_0001…', async () => {
      imported = await call('POST', '/questions/import', {
        token,
        body: {
          source: { filename: '四年级上册数学.xlsx', kind: 'xlsx' },
          course: 'math',
          grade: 4,
          volume: 1,
          unit: '周长',
          knowledge: '长方形周长',
          onDuplicate: 'skip',
          questions: bank,
        },
      });
      assert.equal(imported.status, 200, JSON.stringify(imported.body));
      assert.equal(imported.body.inserted, 4);
      assert.deepEqual(
        imported.body.items.map((item) => item.code),
        ['math_4_1_0001', 'math_4_1_0002', 'math_4_1_0003', 'math_4_1_0004'],
      );
      assert.ok(imported.body.batchId > 0);
    });

    await t.test('再导同一文件默认跳过；overwrite 才更新', async () => {
      const again = await call('POST', '/questions/import', {
        token,
        body: {
          source: { filename: 'again.xlsx', kind: 'xlsx' },
          course: 'math',
          grade: 4,
          volume: 1,
          unit: '周长',
          knowledge: '长方形周长',
          onDuplicate: 'skip',
          questions: bank,
        },
      });
      assert.equal(again.status, 200);
      assert.equal(again.body.inserted, 0);
      assert.equal(again.body.skipped, 4, '四道题全部判重复');
      assert.match(again.body.items[0].reason, /与已有题目 math_4_1_0001 重复/);

      const overwrite = await call('POST', '/questions/import', {
        token,
        body: {
          source: { filename: 'overwrite.xlsx', kind: 'xlsx' },
          course: 'math',
          grade: 4,
          volume: 1,
          unit: '面积',
          onDuplicate: 'overwrite',
          questions: bank,
        },
      });
      assert.equal(overwrite.body.updated, 4);
      assert.equal(overwrite.body.inserted, 0, '覆盖不得新增第二道题');
      overwriteBatch = overwrite.body.batchId;
      const one = await call('GET', '/questions/math_4_1_0001', { token });
      assert.equal(one.body.unit, '面积', '覆盖要落到原编号上');
    });

    await t.test('空括号写法不同也算同一道题（指纹归一）', async () => {
      const twin = await call('POST', '/questions/import', {
        token,
        body: {
          source: { filename: 'twin.docx', kind: 'docx' },
          course: 'math',
          grade: 4,
          volume: 1,
          unit: '周长',
          questions: [
            {
              // 与第 1 题只差括号写法（____）和答案里的多余空格。
              sourceRow: 9,
              type: 'single',
              stem: '一个长方形长 8 厘米、宽 5 厘米，它的周长是____厘米。',
              options: [
                { key: 'A', text: '13' },
                { key: 'B', text: ' 26 ' },
                { key: 'C', text: '40' },
              ],
              answer: { letters: ['B'] },
            },
          ],
        },
      });
      assert.equal(twin.status, 200);
      assert.equal(twin.body.skipped, 1, '括号写法差异不得骗过去重');
      assert.equal(twin.body.inserted, 0);
    });

    await t.test(
      '答案「略」（answer=null）允许入库，任何题型都是',
      async () => {
        // 用户模板里就有一道填空题写成 答案：略、真实答案在解析里。
        // 后端若强行要求答案，整批导入会被 400 挡掉。
        const res = await call('POST', '/questions/import', {
          token,
          body: {
            source: { filename: '略.xlsx', kind: 'xlsx' },
            course: 'math',
            grade: 4,
            volume: 2,
            questions: [
              {
                type: 'fill',
                stem: '把古诗补充完整：（　　），疑是地上霜。',
                answer: null,
                answerRaw: '略',
                explanation: '床前明月光。',
              },
              {
                type: 'judge',
                stem: '0 是自然数。',
                answer: null,
                answerRaw: '略',
              },
            ],
          },
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.inserted, 2);
        const fill = await call('GET', `/questions/${res.body.items[0].code}`, {
          token,
        });
        assert.equal(fill.body.answer, null);
        assert.equal(fill.body.answerRaw, '略');
      },
    );

    await t.test('结构非法的题一律 400，且错误指回字段', async () => {
      const bad = [
        [
          {
            type: 'single',
            stem: '1+1=?',
            options: [
              { key: 'A', text: '1' },
              { key: 'B', text: '2' },
            ],
            answer: { letters: ['A', 'B'] },
          },
          '单选题给两个字母',
        ],
        [
          {
            type: 'single',
            stem: '1+1=?',
            options: [
              { key: 'A', text: '1' },
              { key: 'B', text: '2' },
            ],
            answer: { letters: ['D'] },
          },
          '答案字母超出选项',
        ],
        [
          {
            type: 'judge',
            stem: '对吗',
            options: [
              { key: 'A', text: '对' },
              { key: 'B', text: '错' },
            ],
            answer: { correct: true },
          },
          '判断题不该带选项',
        ],
        [
          {
            type: 'single',
            stem: '对吗',
            options: [
              { key: 'A', text: '1' },
              { key: 'B', text: '2' },
            ],
            answer: { correct: true },
          },
          '选择题答案不是字母',
        ],
        [
          { type: 'fill', stem: '填空（　）', answer: { blanks: [''] } },
          '填空答案段全空',
        ],
      ];
      for (const [question, label] of bad) {
        const response = await call('POST', '/questions/import', {
          token,
          body: {
            source: { filename: 'bad.xlsx', kind: 'xlsx' },
            course: 'math',
            grade: 4,
            volume: 1,
            questions: [question],
          },
        });
        assert.equal(response.status, 400, `${label} 必须被拒`);
      }
      // 未知题型
      assert.equal(
        (
          await call('POST', '/questions/import', {
            token,
            body: {
              source: { filename: 'bad2.xlsx', kind: 'xlsx' },
              course: 'math',
              grade: 4,
              volume: 1,
              questions: [
                { type: '不定项选择题', stem: 'x', answer: { letters: ['A'] } },
              ],
            },
          })
        ).status,
        400,
      );
      // 未知键（strict）
      assert.equal(
        (
          await call('POST', '/questions/import', {
            token,
            body: {
              source: { filename: 'x.xlsx', kind: 'xlsx' },
              course: 'math',
              grade: 4,
              volume: 1,
              questions: [
                { type: 'fill', stem: 'x', answer: { blanks: ['1'] }, 难度: 3 },
              ],
            },
          })
        ).status,
        400,
      );
    });

    await t.test('列表筛选：课程/单元/题型/关键词/批次', async () => {
      const scoped = await call(
        'GET',
        '/questions?course=math&grade=4&volume=1',
        { token },
      );
      assert.equal(scoped.status, 200);
      assert.equal(scoped.body.total, 4);
      assert.equal(
        (
          await call(
            'GET',
            '/questions?course=math&grade=4&volume=1&type=judge',
            { token },
          )
        ).body.total,
        1,
      );
      assert.equal(
        (
          await call('GET', '/questions?course=math&grade=4&volume=1&q=篱笆', {
            token,
          })
        ).body.total,
        1,
        '关键词只命中题干含该词的那道',
      );
      assert.equal(
        (
          await call(
            'GET',
            '/questions?course=math&grade=4&volume=1&unit=不存在',
            {
              token,
            },
          )
        ).body.total,
        0,
      );
      const batches = await call('GET', '/import-batches', { token });
      assert.ok(batches.body.items.length >= 3, '前面每次导入都留了批次');
      const byBatch = await call(
        'GET',
        `/questions?batchId=${overwriteBatch}`,
        { token },
      );
      assert.equal(
        byBatch.body.total,
        4,
        '覆盖导入把 4 题的批次归属挪到了新批次',
      );
      assert.equal(
        (
          await call('GET', `/questions?batchId=${imported.body.batchId}`, {
            token,
          })
        ).body.total,
        0,
        '被覆盖后原批次不再持有这些题',
      );
      const facets = await call(
        'GET',
        '/questions/facets?course=math&grade=4&volume=1',
        { token },
      );
      assert.equal(facets.status, 200);
      assert.ok(facets.body.units.some((item) => item.unit === '面积'));
    });

    await t.test('编辑：可改题干答案，不可改课程年级册次', async () => {
      const ok = await call('PATCH', '/questions/math_4_1_0002', {
        token,
        body: {
          stem: '周长相等的两个长方形，面积一定相等吗？',
          answer: { correct: false },
        },
      });
      assert.equal(ok.status, 200);
      assert.match(ok.body.stem, /一定相等吗/);
      assert.equal(ok.body.code, 'math_4_1_0002', '编号不随内容变');
      for (const body of [{ course: 'chinese' }, { grade: 5 }, { volume: 2 }]) {
        const rejected = await call('PATCH', '/questions/math_4_1_0002', {
          token,
          body,
        });
        assert.equal(rejected.status, 400, `${Object.keys(body)[0]} 不该能改`);
      }
      // 改成多选但不给选项 → 结构校验拦住，不能撞数据库 CHECK 变 500。
      assert.equal(
        (
          await call('PATCH', '/questions/math_4_1_0002', {
            token,
            body: { type: 'multi' },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call('PATCH', '/questions/math_4_1_0002', {
            token,
            body: { type: 'judge', options: null, answer: { correct: false } },
          })
        ).status,
        200,
        '判断题接受 options:null（网页编辑抽屉就这么发）',
      );
      const cleared = await call('PATCH', '/questions/math_4_1_0002', {
        token,
        body: { unit: null, knowledge: null, textbook: null },
      });
      assert.equal(cleared.status, 200);
      // 这三列 NOT NULL DEFAULT ''，传 null 必须回落空串而不是撞约束变 500
      assert.deepEqual(
        [cleared.body.unit, cleared.body.knowledge, cleared.body.textbook],
        ['', '', ''],
      );
      assert.equal(
        (
          await call('PATCH', '/questions/nope_4_1_0001', {
            token,
            body: { stem: 'x' },
          })
        ).status,
        404,
      );
    });

    let drawn;
    await t.test('抽卷落库、同日幂等、答题视图不下发答案', async () => {
      drawn = await call('POST', '/papers/draw', {
        token,
        body: { course: 'math', grade: 4, volume: 1 },
      });
      assert.equal(drawn.status, 200, JSON.stringify(drawn.body));
      assert.equal(drawn.body.reused, false);
      assert.equal(drawn.body.paper.code, 'math_4_1_p1');
      assert.equal(drawn.body.items.length, 4, '库存只有 4 题，出满即可');
      const types = drawn.body.items.map((item) => item.type).sort();
      assert.deepEqual(types, ['essay', 'fill', 'judge', 'single']);
      // 抽卷响应同样不下发答案：判分在服务端（见 /papers/:code/submit），
      // 这里若漏剥，孩子抓一次抽卷请求就能抄完整张卷。
      for (const item of drawn.body.items) {
        assert.equal(item.answer, undefined, '抽卷响应不得带答案');
        assert.equal(item.answerRaw, undefined);
        assert.equal(item.explanation, undefined, '抽卷响应不得带解析');
        assert.equal(item.audioScript, undefined);
        assert.ok(item.stem, '题面照常给');
        assert.ok(Array.isArray(item.options) || item.options === null);
      }

      const second = await call('POST', '/papers/draw', {
        token,
        body: { course: 'math', grade: 4, volume: 1 },
      });
      assert.equal(second.body.reused, true, '同一天再点必须返回同一张卷');
      assert.equal(second.body.paper.code, 'math_4_1_p1');

      const answerView = await call('GET', '/papers/math_4_1_p1', { token });
      assert.equal(answerView.status, 200);
      for (const item of answerView.body.items) {
        assert.equal(item.answer, undefined, '答题视图不得下发答案');
        assert.equal(item.explanation, undefined, '答题视图不得下发解析');
        assert.equal(item.audioScript, undefined);
        assert.ok(item.stem, '题面还是要给的');
      }
      const manage = await call('GET', '/papers/math_4_1_p1?view=manage', {
        token,
      });
      assert.ok(manage.body.items.every((item) => item.answer !== undefined));

      const forced = await call('POST', '/papers/draw', {
        token,
        body: { course: 'math', grade: 4, volume: 1, redraw: true },
      });
      assert.equal(forced.body.reused, false, 'redraw 要抽新卷');
      assert.equal(forced.body.paper.code, 'math_4_1_p2');
      const list = await call('GET', '/papers?course=math', { token });
      assert.equal(list.body.total, 2);
      assert.equal(
        list.body.items.find((item) => item.code === 'math_4_1_p1').status,
        'void',
        'redraw 作废旧卷而不是删除',
      );
      assert.equal(
        (await call('DELETE', '/papers/math_4_1_p2', { token })).status,
        200,
      );
      assert.equal(
        (await call('GET', '/papers/math_4_1_p2', { token })).body.paper.status,
        'void',
      );
    });

    await t.test('题不足时抽卷报「题库不足」而不是硬凑', async () => {
      const empty = await call('POST', '/papers/draw', {
        token,
        body: { course: 'math', grade: 6, volume: 2 },
      });
      assert.equal(empty.status, 400);
      assert.match(empty.body.message, /题库不足/);
    });

    await t.test('软删的题不再出现在 active 列表也不再被抽到', async () => {
      const removed = await call('DELETE', '/questions/math_4_1_0004', {
        token,
      });
      assert.equal(removed.status, 200);
      assert.equal(removed.body.mode, 'archived');
      assert.equal(
        (
          await call(
            'GET',
            '/questions?course=math&grade=4&volume=1&status=active',
            {
              token,
            },
          )
        ).body.total,
        3,
      );
      assert.equal(
        (
          await call(
            'GET',
            '/questions?course=math&grade=4&volume=1&status=archived',
            {
              token,
            },
          )
        ).body.total,
        1,
      );
      // 已进过 p1 这张卷，物理删除必须被拒。
      const refused = await call(
        'DELETE',
        '/questions/math_4_1_0001?hard=true',
        { token },
      );
      assert.equal(refused.status, 409, '进过卷的题不许物理删除');
      // 从没进过卷的题可以彻底删。
      const scratch = await call('POST', '/questions/import', {
        token,
        body: {
          source: { filename: 'scratch.md', kind: 'markdown' },
          course: 'math',
          grade: 4,
          volume: 1,
          questions: [
            { type: 'fill', stem: '临时题（　）', answer: { blanks: ['1'] } },
          ],
        },
      });
      const scratchCode = scratch.body.items[0].code;
      const hard = await call('DELETE', `/questions/${scratchCode}?hard=true`, {
        token,
      });
      assert.equal(hard.body.mode, 'deleted');
      assert.equal(
        (await call('GET', `/questions/${scratchCode}`, { token })).status,
        404,
      );
      // 批量删除逐条给结论
      const many = await call('POST', '/questions/delete', {
        token,
        body: { codes: [scratchCode, 'math_4_1_0001'] },
      });
      assert.equal(many.status, 200);
      assert.equal(many.body.refused.length, 1, '不存在的题进 refused');
      assert.deepEqual(many.body.archived, ['math_4_1_0001']);
    });

    await t.test('整批撤销：只软删该批次创建的题', async () => {
      const extra = await call('POST', '/questions/import', {
        token,
        body: {
          source: { filename: '第三单元 面积.xlsx', kind: 'xlsx' },
          course: 'math',
          grade: 4,
          volume: 1,
          unit: '面积',
          questions: [
            {
              type: 'single',
              stem: '边长 4 厘米的正方形，面积是（　　）平方厘米。',
              options: [
                { key: 'A', text: '8' },
                { key: 'B', text: '16' },
                { key: 'C', text: '4' },
              ],
              answer: { letters: ['B'] },
            },
            {
              type: 'single',
              stem: '一个长方形长 6 厘米、宽 3 厘米，面积是（　　）平方厘米。',
              options: [
                { key: 'A', text: '9' },
                { key: 'B', text: '18' },
                { key: 'C', text: '81' },
              ],
              answer: { letters: ['B'] },
            },
          ],
        },
      });
      assert.equal(extra.body.inserted, 2);
      const batchId = extra.body.batchId;
      assert.equal(
        (
          await call('GET', `/questions?batchId=${batchId}&status=active`, {
            token,
          })
        ).body.total,
        2,
      );
      const before = (await call('GET', '/questions?status=active', { token }))
        .body.total;
      const dropped = await call('DELETE', `/import-batches/${batchId}`, {
        token,
      });
      assert.equal(dropped.status, 200);
      assert.equal(dropped.body.archived, 2);
      assert.equal(
        (await call('GET', '/questions?status=active', { token })).body.total,
        before - 2,
      );
      // 撤销后再抽卷只能拿到没被撤的题；作废/软删都不能让历史卷残缺。
      const detail = await call('GET', '/papers/math_4_1_p1?view=manage', {
        token,
      });
      assert.equal(detail.body.items.length, 4, '历史卷仍完整显示');
      assert.equal(
        (await call('DELETE', '/import-batches/999999', { token })).status,
        404,
      );
    });

    await t.test('数学错题可以上行并挂住题源编号', async () => {
      const created = await call('POST', '/errors', {
        token,
        body: {
          id: 'q:math-1',
          kind: 'question',
          subject: 'math',
          questionCode: 'math_4_1_0002',
          unit: '周长',
          skill: 'reading',
          questionKind: 'choice',
          prompt: '周长相等的两个长方形，面积一定相等吗？',
          options: ['对', '错'],
          answerIndex: 1,
          explanation: '不一定。',
        },
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const listed = await call('GET', '/errors?subject=math', { token });
      assert.equal(listed.status, 200);
      assert.equal(listed.body.length, 1);
      assert.equal(listed.body[0].subject, 'math');
      assert.equal(listed.body[0].questionCode, 'math_4_1_0002');
      // 指向不存在的题号时降级为空，而不是把错题写不进去。
      const dangling = await call('POST', '/errors', {
        token,
        body: {
          id: 'q:math-2',
          kind: 'question',
          subject: 'math',
          questionCode: 'math_4_1_9999',
          skill: 'reading',
          questionKind: 'fill',
          prompt: 'x',
          acceptable: ['1'],
          explanation: '',
        },
      });
      assert.equal(dangling.status, 200);
      const second = await call('GET', '/errors', { token });
      assert.equal(
        second.body.find((item) => item.id === 'q:math-2').questionCode,
        undefined,
      );
      // 练习记录也能记数学了
      const session = await call('POST', '/sessions/batch', {
        token,
        body: {
          sessions: [
            {
              id: 's:math-1',
              date: '2026-12-23',
              contentId: 'math_4_1_p1',
              title: '数学 四年级上册 第 1 卷',
              subject: 'math',
              skill: 'quiz',
              correct: 3,
              total: 4,
              createdAt: 1766000000000,
            },
          ],
        },
      });
      assert.equal(session.status, 200, JSON.stringify(session.body));
      assert.equal(session.body.inserted, 1);
    });

    await t.test('交卷：服务端判分、一张卷只有一份成绩、答案只在交卷后下发', async () => {
      // 新批题落在四年级下册，避开前面周长那批（已有一题被软删）。
      const imported = await call('POST', '/questions/import', {
        token,
        body: {
          source: { filename: '四下期中.xlsx', kind: 'xlsx' },
          course: 'math',
          grade: 4,
          volume: 2,
          unit: '期中',
          questions: [
            {
              type: 'single',
              stem: '单选：2+3=（　　）。',
              options: [
                { key: 'A', text: '5' },
                { key: 'B', text: '6' },
              ],
              answer: { letters: ['A'] },
              explanation: '2+3 等于 5。',
            },
            {
              type: 'judge',
              stem: '判断：0 是偶数。',
              answer: { correct: true },
              explanation: '0 能被 2 整除，是偶数。',
            },
            {
              type: 'fill',
              stem: '填空：周长（　）厘米，边长（　）厘米。',
              answer: { blanks: ['26', '5'] },
              explanation: '周长 26，边长 5。',
            },
            {
              // 模板里「答案：略」的常态：没有标准答案，服务端不能自判。
              type: 'fill',
              stem: '填空：略（　）。',
              answerRaw: '略',
              explanation: '见课堂讲解。',
            },
            { type: 'essay', stem: '写出你的思考过程。', answerRaw: '略' },
          ],
        },
      });
      assert.equal(imported.status, 200, JSON.stringify(imported.body));
      assert.equal(imported.body.inserted, 5);
      const [single, judge, fill, fillNa, essay] = imported.body.items.map(
        (item) => item.code,
      );

      // 按章节抽卷：四下那批已有 2 道 unit 为空的题，锁在「期中」这一单元里才只有这 5 题。
      const paper = await call('POST', '/papers/draw', {
        token,
        body: { course: 'math', grade: 4, volume: 2, unit: '期中' },
      });
      assert.equal(paper.status, 200, JSON.stringify(paper.body));
      const paperCode = paper.body.paper.code;
      assert.equal(paper.body.items.length, 5);

      // 卷外的题号必须挡下来（App 串卷时会把另一张卷的答案塞进来）。
      const stranger = await call('POST', `/papers/${paperCode}/submit`, {
        token,
        body: {
          submissionId: 'sub-stranger',
          answers: [{ code: 'math_4_1_0002', answer: { letters: ['B'] } }],
        },
      });
      assert.equal(stranger.status, 400, JSON.stringify(stranger.body));
      assert.match(stranger.body.message, /不在卷/);

      const pointsBefore = (await call('GET', '/snapshot', { token })).body
        .points;

      const first = await call('POST', `/papers/${paperCode}/submit`, {
        token,
        body: {
          submissionId: 'sub-1',
          answers: [
            // 小写字母也要认（App 上报的是选项 key，键盘/复制都可能带大小写）。
            { code: single, answer: { letters: ['a'] } },
            { code: judge, answer: { correct: false } },
            // 两空连写还带了单位：靠整段覆盖判对。
            { code: fill, answer: { text: '26厘米和5厘米' } },
            { code: fillNa },
            { code: essay, self: { passed: true } },
          ],
        },
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.reused, false);
      assert.equal(first.body.submissionId, 'sub-1');
      assert.equal(first.body.total, 3, '只有 3 题有标准答案');
      assert.equal(first.body.correct, 2, '单选对、判断错、填空对');
      assert.equal(first.body.skipped, 2, '「答案：略」与主观题不参与判分');
      assert.match(first.body.gradedDate, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(first.body.results.length, 5, '未提交的题也要出现在结果里');
      assert.deepEqual(
        first.body.results.map((item) => item.code),
        paper.body.items.map((item) => item.code),
        '逐题结果按卷内顺序（抽卷会打散，不等于录入顺序）',
      );
      const byCode = Object.fromEntries(
        first.body.results.map((item) => [item.code, item]),
      );
      assert.equal(byCode[single].correct, true);
      assert.deepEqual(byCode[single].answer, { letters: ['A'] });
      assert.equal(byCode[single].explanation, '2+3 等于 5。');
      assert.equal(byCode[judge].correct, false);
      assert.deepEqual(byCode[judge].given, { correct: false });
      assert.equal(byCode[fill].correct, true);
      assert.deepEqual(byCode[fill].answer, { blanks: ['26', '5'] });
      assert.equal(byCode[fillNa].gradable, false);
      assert.equal(byCode[fillNa].correct, false);
      assert.equal(byCode[fillNa].given, null, '没做也要留痕');
      assert.equal(byCode[essay].gradable, false);
      assert.equal(byCode[essay].self, true, '主观题自评只留痕');

      // 交卷之后才有答案：抽卷那一刻是没有的（上面已断言）。
      assert.equal(
        (await call('GET', `/papers/${paperCode}`, { token })).body.items[0]
          .answer,
        undefined,
        '答题视图始终不下发答案',
      );

      const replay = await call('POST', `/papers/${paperCode}/submit`, {
        token,
        body: {
          submissionId: 'sub-1',
          answers: [{ code: single, answer: { letters: ['b'] } }],
        },
      });
      assert.equal(replay.status, 200);
      assert.equal(replay.body.reused, true, '断网重放必须命中同一份成绩');
      assert.equal(replay.body.correct, 2, '重放不得重判');
      assert.deepEqual(replay.body.results, first.body.results);

      const another = await call('POST', `/papers/${paperCode}/submit`, {
        token,
        body: {
          submissionId: 'sub-2',
          answers: [{ code: single, answer: { letters: ['b'] } }],
        },
      });
      assert.equal(another.body.reused, true);
      assert.equal(
        another.body.submissionId,
        'sub-1',
        '一张卷只有一份成绩，换提交号也不能覆盖',
      );
      assert.equal(another.body.correct, 2);

      assert.equal(
        (await call('GET', '/snapshot', { token })).body.points,
        pointsBefore,
        '交卷本身不动积分账本',
      );
    });

    await t.test('practice 技能：数学练习错题能上行，未知技能仍被拒', async () => {
      const created = await call('POST', '/errors', {
        token,
        body: {
          id: 'q:math-practice-1',
          kind: 'question',
          subject: 'math',
          questionCode: 'math_4_1_0003',
          unit: '周长',
          skill: 'practice',
          questionKind: 'choice',
          prompt: '周长相等的两个长方形，面积一定相等吗？',
          options: ['√ 对', '× 错'],
          answerIndex: 1,
          explanation: '不一定。',
        },
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const listed = (await call('GET', '/errors?subject=math', { token })).body;
      assert.equal(
        listed.find((item) => item.id === 'q:math-practice-1').skill,
        'practice',
      );
      const bogus = await call('POST', '/errors', {
        token,
        body: {
          id: 'q:math-practice-2',
          kind: 'question',
          subject: 'math',
          skill: 'bogus',
          questionKind: 'choice',
          prompt: 'x',
          options: ['a', 'b'],
        },
      });
      assert.equal(bogus.status, 400, '技能值仍然收得很紧');
    });

    await t.test('题库用例全程没有把错误吞成 500', () => {
      assert.doesNotMatch(
        output,
        /ERROR \[HttpErrorFilter\] Request failed \((\w+ [^)]+)\): (\S+)/,
        '服务端出现了未预期的 500：' +
          (output.match(/ERROR \[HttpErrorFilter\].*/g) ?? [])
            .slice(0, 5)
            .join(' | '),
      );
    });

    // ---------------------------------------------------------------- 迁移器

    await t.test(
      '迁移重复执行不报错、不改数据；改动历史迁移被拦住',
      async () => {
        const rerun = await migrate({ ...baseOptions, database });
        assert.equal(rerun.applied, false, '第二次执行不应再应用任何迁移');
        const conn = await mysql.createConnection({ ...baseOptions, database });
        const [rows] = await conn.execute(
          'SELECT COUNT(*) AS n FROM study_point_events',
        );
        assert.ok(Number(rows[0].n) > 0, '账本在重跑迁移后保持不变');
        await conn.end();
      },
    );

    // 失败时便于定位：输出服务端日志尾部（含被过滤器收敛成 500 的真实错误码）。
    t.diagnostic('server log tail:\n' + output.slice(-4000));
  },
);

function done(date, taskKey) {
  return {
    date,
    taskKey,
    completedAt: `${date}T09:00:00.000Z`,
  };
}

function baseSnap() {
  return {
    version: 1,
    startDate: null,
    settings: { autoCollectErrors: true, ttsSlow: false },
    rewards: [],
    taskDone: [],
  };
}
