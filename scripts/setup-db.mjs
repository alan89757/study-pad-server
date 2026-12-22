#!/usr/bin/env node
/**
 * 建库建号（本机开发用），Node + mysql2 实现。
 *
 * 为什么不用 PowerShell：旧版 scripts/setup-db.ps1 依赖 mysql.exe 的 `source`、
 * 引号转义与 Read-Host，实测在非交互 stdin 下会直接阻塞，而且中文/引号一处不对
 * 就整脚本崩。这里改用与生产完全相同的驱动（mysql2），逐条执行、逐条报错，
 * 并且**重跑安全**：不会清空你已经填好的 ADMIN_USERNAME / ADMIN_PASSWORD。
 *
 *   pnpm db:setup
 *   $env:MYSQL_ROOT_PASSWORD='...'; pnpm db:setup    # 免交互
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import process from 'node:process';
import mysql from 'mysql2/promise';

const envPath = new URL('../.env', import.meta.url);

function readEnvFile() {
  if (!fs.existsSync(envPath)) return {};
  const text = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s?(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * 写 .env：
 *   force 键（DB_PASSWORD / DB_USER / DB_PORT 等）总是覆盖 —— 因为脚本会
 *     ALTER USER 把数据库侧改成新生成的密码，.env 必须跟着变，否则重跑即断连；
 *   其余键只在为空时填入 —— 特别是 ADMIN_USERNAME / ADMIN_PASSWORD，
 *     重跑绝不能把用户已填的登录账号抹掉。
 */
function mergeEnv(existingText, additions, forceKeys) {
  const lines =
    existingText === null ? [] : existingText.replace(/^\uFEFF/, '').split(/\r?\n/);
  const apply = (key, value, force) => {
    const i = lines.findIndex(
      (l) => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.test(l) && l.split('=')[0].trim() === key,
    );
    if (i < 0) {
      lines.push(`${key}=${value}`);
      return `${key} 新增`;
    }
    const current = lines[i].split('=').slice(1).join('=').trim();
    if (current && !force) return `${key} 保留原值`;
    lines[i] = `${key}=${value}`;
    return current ? `${key} 已更新` : `${key} 已填入`;
  };
  const notes = [];
  for (const [key, value] of Object.entries(additions)) {
    notes.push(apply(key, value, forceKeys.includes(key)));
  }
  return { text: lines.join(os.EOL).replace(/(\r?\n)+$/, '') + os.EOL, notes };
}

function askHidden(question) {
  return new Promise((resolve) => {
    const output = {
      write: (value) => process.stdout.write(value),
    };
    const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
    let answer = '';
    rl._writeToOutput = function (chunk) {
      if (chunk === '\u0007') return;
      if (/^[\x20-\x7E]$/.test(chunk)) {
        rl.output.write('*');
        answer += chunk;
        return;
      }
      if (chunk === '\r' || chunk === '\n') {
        rl.output.write('\n');
        rl.close();
        return;
      }
      // 退格等控制键交给默认行为
      if (chunk === '\x7f' && answer.length > 0) answer = answer.slice(0, -1);
    };
    rl.question(question, () => resolve(answer));
  });
}

const hex = (bytes) => crypto.randomBytes(bytes).toString('hex');
const current = readEnvFile();
const host = process.env.DB_HOST ?? current.DB_HOST ?? '127.0.0.1';
const port = Number(process.env.DB_PORT ?? current.DB_PORT ?? 3306);
const dbName = current.DB_NAME ?? process.env.DB_NAME ?? 'study_pad';
const appUser = 'study_pad_app';

if (!/^[a-zA-Z0-9_]+$/.test(dbName)) throw new Error('DB_NAME 只允许字母数字下划线');

console.log(`目标：${host}:${port}  数据库 ${dbName}  应用账号 ${appUser}`);
const rootPassword = process.env.MYSQL_ROOT_PASSWORD ?? (await askHidden('请输入 MySQL root 密码（不回显）: '));
if (!rootPassword) throw new Error('未提供 root 密码');

const admin = await mysql.createConnection({
  host,
  port,
  user: 'root',
  password: rootPassword,
  charset: 'utf8mb4',
  ssl: { rejectUnauthorized: false },
  connectTimeout: 10000,
});

const appPassword = hex(24);
// 两个 host 都要建：MySQL 常把 127.0.0.1 反解成 localhost，只建一个会出现
// "命令行能连、应用连不上"。ALTER USER 保证重跑时密码与 .env 始终一致。
const statements = [
  ['建库', `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`],
  ['建账号 @127.0.0.1', `CREATE USER IF NOT EXISTS '${appUser}'@'127.0.0.1' IDENTIFIED BY '${appPassword}'`],
  ['建账号 @localhost', `CREATE USER IF NOT EXISTS '${appUser}'@'localhost' IDENTIFIED BY '${appPassword}'`],
  ['对齐密码 @127.0.0.1', `ALTER USER '${appUser}'@'127.0.0.1' IDENTIFIED BY '${appPassword}'`],
  ['对齐密码 @localhost', `ALTER USER '${appUser}'@'localhost' IDENTIFIED BY '${appPassword}'`],
  [
    '授权业务库',
    `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP ON \`${dbName}\`.* TO '${appUser}'@'127.0.0.1'`,
  ],
  [
    '授权业务库(localhost)',
    `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP ON \`${dbName}\`.* TO '${appUser}'@'localhost'`,
  ],
  [
    '授权 e2e 临时库',
    `GRANT ALL PRIVILEGES ON \`study\\_test\\_%\`.* TO '${appUser}'@'127.0.0.1'`,
  ],
  [
    '授权 e2e 临时库(localhost)',
    `GRANT ALL PRIVILEGES ON \`study\\_test\\_%\`.* TO '${appUser}'@'localhost'`,
  ],
  ['刷新权限', 'FLUSH PRIVILEGES'],
];

for (const [name, sql] of statements) {
  try {
    await admin.query(sql);
    console.log(`  ✔ ${name}`);
  } catch (error) {
    console.error(`  ✘ ${name} -> ${error.code}: ${String(error.message).slice(0, 160)}`);
    await admin.end();
    process.exitCode = 1;
    throw error;
  }
}
await admin.end();

const uploadDir = current.UPLOAD_DIR || 'uploads';
const merged = mergeEnv(
  fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : null,
  {
    NODE_ENV: 'development',
    HOST: '0.0.0.0',
    PORT: '3001',
    DB_HOST: '127.0.0.1',
    DB_PORT: String(port),
    DB_USER: appUser,
    DB_PASSWORD: appPassword,
    DB_NAME: dbName,
    DB_SSL: 'preferred',
    API_KEY: hex(24),
    CORS_ORIGINS: 'http://localhost:8081',
    UPLOAD_DIR: uploadDir,
    ADMIN_USERNAME: '',
    ADMIN_PASSWORD: '',
  },
  // 这几个必须跟随本次生成的值
  ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'DB_SSL'],
);
fs.writeFileSync(envPath, merged.text, 'utf8');
console.log('\n.env 写入结果：');
for (const note of merged.notes) console.log('  ' + note);

// 立刻用应用账号验证一次，并跑迁移：做到"能连 + 有表"才算完成
const app = await mysql.createConnection({
  host: '127.0.0.1',
  port,
  user: appUser,
  password: appPassword,
  database: dbName,
  charset: 'utf8mb4',
  ssl: { rejectUnauthorized: false },
});
await app.query('SELECT 1');
await app.end();
console.log(`\n✔ ${appUser} 连通验证通过（TLS + caching_sha2_password）`);

process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = String(port);
process.env.DB_USER = appUser;
process.env.DB_PASSWORD = appPassword;
process.env.DB_NAME = dbName;
process.env.DB_SSL = 'preferred';

// 必须动态 import：db-utils.mjs 在模块加载时就把 DB_* 读成常量，
// 静态 import 会让 migrate 拿到本次改密之前的旧密码（实测 ER_ACCESS_DENIED）。
const { migrate } = await import('./migrate.mjs');
const result = await migrate();
console.log(result.applied ? `✔ 已应用迁移：${result.versions.join(', ')}` : '✔ 数据库结构已是最新');

console.log('\n还差一步：编辑 .env 填登录账号（故意不给默认口令）');
console.log('  ADMIN_USERNAME=...');
console.log('  ADMIN_PASSWORD=...      # 至少 8 位；生产环境为 123456 会拒绝启动');
console.log('\n然后： pnpm start:dev   →  http://localhost:3001/api/docs');
