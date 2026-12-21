import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { connect, dbOptions } from './db-utils.mjs';

/**
 * 只导出**表结构**（SHOW CREATE TABLE），不含任何行数据、不含账号密码。
 * 产物落在 sql/backups/，该目录已在 .gitignore 中排除。
 * 完整数据备份请用 mysqldump（见 DEPLOY.md 第 7 节）。
 */
export async function backupSchema(options = dbOptions) {
  const connection = await connect(options);
  try {
    const [rows] = await connection.query(
      `SELECT table_name AS name
         FROM information_schema.tables
        WHERE table_schema = ? AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
      [options.database],
    );
    const chunks = [
      `-- study_pad 结构备份 ${new Date().toISOString()}`,
      `-- 数据库：${options.database}（仅 DDL，无行数据、无凭据）`,
      '',
    ];
    for (const row of rows) {
      const name = row.name ?? row.TABLE_NAME;
      const [created] = await connection.query(`SHOW CREATE TABLE \`${name}\``);
      const statement = created[0]?.['Create Table'];
      if (!statement) continue;
      // 刻意不写 DROP TABLE：备份文件可能被误指向别的库，
      // CREATE TABLE 在表已存在时会直接报错停下，比静默清表安全。
      chunks.push(statement + ';', '');
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = new URL('../sql/backups/', import.meta.url);
    await mkdir(dir, { recursive: true });
    const file = new URL(`schema-${stamp}.sql`, dir);
    await writeFile(file, chunks.join('\n'), 'utf8');
    return { tables: rows.length, file: file.pathname.replace(/^\/([A-Za-z]:)/, '$1') };
  } finally {
    await connection.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const result = await backupSchema();
    console.log(`已导出 ${result.tables} 张表的结构：${result.file}`);
  } catch (error) {
    // 只打印错误标识，不打印连接串。
    console.error(`结构备份失败：${error.code ?? error.message}`);
    process.exitCode = 1;
  }
}
