import {
  Injectable,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { createPool, type Pool } from 'mysql2/promise';
import { config } from '../config.js';

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  // caching_sha2_password（MySQL 8.4 默认）由 mysql2 处理，
  // 因此不能用已弃用的 mysql 驱动。
  readonly pool: Pool = createPool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    database: config.DB_NAME,
    ssl: config.dbSsl,
    allowPublicKeyRetrieval: config.allowPublicKeyRetrieval,
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectionLimit: 10,
    waitForConnections: true,
    queueLimit: 100,
    connectTimeout: 10000,
  });

  /**
   * 启动即校验核心表存在：配置写错或忘了迁移时立刻失败，
   * 而不是等第一个请求打进来才报 500。
   */
  async onModuleInit() {
    try {
      await this.pool.query('SELECT 1 FROM study_state LIMIT 1');
    } catch {
      throw new Error(
        '无法连接数据库或缺少表结构，请检查 .env 并运行 pnpm db:migrate。',
      );
    }
  }

  async health() {
    try {
      await this.pool.query('SELECT 1');
      return { status: 'ok', database: 'up' };
    } catch {
      throw new ServiceUnavailableException('数据库不可用');
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
