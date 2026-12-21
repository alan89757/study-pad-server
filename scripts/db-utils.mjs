import 'dotenv/config';
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

const port = Number(process.env.DB_PORT ?? 3306);
const host = process.env.DB_HOST ?? '127.0.0.1';
const user = process.env.DB_USER;
const password = process.env.DB_PASSWORD;

/**
 * 必须与 src/config.ts 的 dbSsl 保持同一套语义，
 * 否则会出现"脚本能连、应用连不上"这种最难查的分裂。
 */
const dbSslMode = process.env.DB_SSL ?? 'preferred';
export const dbSsl =
  dbSslMode === 'disabled'
    ? undefined
    : dbSslMode === 'required'
      ? {
          rejectUnauthorized: true,
          ...(process.env.DB_SSL_CA
            ? { ca: readFileSync(process.env.DB_SSL_CA, 'utf8') }
            : {}),
        }
      : { rejectUnauthorized: false };

/** 连接业务库（DB_NAME）。 */
export const dbOptions = {
  host,
  port,
  user,
  password,
  database: process.env.DB_NAME ?? 'study_pad',
  ssl: dbSsl,
  allowPublicKeyRetrieval: dbSslMode === 'disabled',
  charset: 'utf8mb4',
  timezone: 'Z',
  dateStrings: true,
  connectTimeout: 10000,
};

/**
 * 不指定库的连接，用于建/删随机测试库。
 * 应用账号只对 study_pad 与 `study\_test\_%` 有权限，
 * 因此无需把 root 密码交给任何人。
 */
export const serverOptions = { ...dbOptions, database: undefined };

export function checkedIdentifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_]+$/.test(value))
    throw new Error('无效数据库标识符');
  return '`' + value + '`';
}

function assertCredentials(options) {
  if (!options.user || !options.password)
    throw new Error('请先配置 .env 中的数据库账号与密码（或运行 pnpm db:setup）');
}

export async function connect(options = dbOptions) {
  assertCredentials(options);
  if (options.database !== undefined) checkedIdentifier(options.database);
  return mysql.createConnection(options);
}

export async function connectServer() {
  assertCredentials(serverOptions);
  return mysql.createConnection(serverOptions);
}
