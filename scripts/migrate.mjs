import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { connect, dbOptions } from './db-utils.mjs';

const LOCK_NAME = 'study_pad_schema_migration';
const sqlDir = new URL('../sql/', import.meta.url);

/**
 * 按文件名顺序发现并执行 sql/NNN_*.sql。
 * 幂等保证：
 *   1. schema_migrations 先行创建，因此迁移文件本身不需要为 runner 让路；
 *   2. 已登记的版本若校验和不匹配直接报错，防止改动历史迁移；
 *   3. MySQL 的 DDL 会隐式提交，所以逐条执行、全部成功后才登记版本；
 *   4. GET_LOCK 串行化，避免两个进程同时迁移。
 * 注意：语句按分号切分，要求迁移文件里的字符串字面量不含分号（当前满足）。
 */
export async function migrate(options = dbOptions) {
  const files = (await readdir(sqlDir))
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort();
  const connection = await connect(options);
  try {
    await connection.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
         checksum CHAR(64) CHARACTER SET ascii NOT NULL,
         applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
       ) ENGINE=InnoDB`,
    );
    const [[lock]] = await connection.query(
      `SELECT GET_LOCK('${LOCK_NAME}',30) AS acquired`,
    );
    if (lock.acquired !== 1) throw new Error('数据库迁移被另一进程占用');
    const applied = [];
    try {
      for (const file of files) {
        const sql = await readFile(new URL('../sql/' + file, import.meta.url), 'utf8');
        const checksum = createHash('sha256').update(sql).digest('hex');
        const version = file.replace(/\.sql$/, '');
        const [[existing]] = await connection.execute(
          'SELECT checksum FROM schema_migrations WHERE version=?',
          [version],
        );
        if (existing) {
          if (existing.checksum !== checksum)
            throw new Error('已执行迁移被修改：' + version);
          continue;
        }
        const statements = sql
          .replace(/^\s*--.*$/gm, '')
          .split(';')
          .map((statement) => statement.trim())
          .filter(Boolean);
        for (const statement of statements) await connection.query(statement);
        await connection.execute(
          'INSERT INTO schema_migrations(version,checksum) VALUES (?,?)',
          [version, checksum],
        );
        applied.push(version);
      }
    } finally {
      await connection.query(`SELECT RELEASE_LOCK('${LOCK_NAME}')`);
    }
    return { applied: applied.length > 0, versions: applied };
  } finally {
    await connection.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const result = await migrate();
    console.log(
      result.applied
        ? `已应用迁移：${result.versions.join(', ')}`
        : '数据库结构已是最新，无需迁移',
    );
  } catch (error) {
    // 不打印任何凭据或 SQL 参数。
    console.error(`迁移失败：${error.code ?? error.message}`);
    process.exitCode = 1;
  }
}
