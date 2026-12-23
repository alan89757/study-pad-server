import {
  HttpException,
  Injectable,
  UnauthorizedException,
  type OnModuleInit,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { config } from '../config.js';
import { tokenDigest as digest } from '../common/tokens.js';
import { DatabaseService } from '../database/database.service.js';
import { toSqlDateTime } from '../study/domain.js';
import { hashPassword, verifyPassword } from './password.js';

interface UserRow extends RowDataPacket {
  id: number;
  username: string;
  password_hash: string;
}

const SESSION_DAYS = 7;

@Injectable()
export class AuthService implements OnModuleInit {
  /** 账号不存在时也跑一次 scrypt，抹平响应时间，防用户名枚举。 */
  private dummyHash = '';
  private readonly attempts = new Map<
    string,
    { count: number; until: number }
  >();

  constructor(private readonly db: DatabaseService) {}

  /**
   * 幂等创建管理员：INSERT IGNORE 保证已存在账号与被改过的密码不被覆盖。
   * 凭据只来自环境变量，代码里不存在任何默认口令。
   */
  async onModuleInit() {
    this.dummyHash = await hashPassword('dummy-for-timing-equalizer');
    const username = config.ADMIN_USERNAME.trim();
    if (!username || !config.ADMIN_PASSWORD) return;
    await this.db.pool.execute(
      'INSERT IGNORE INTO users (username, password_hash) VALUES (?, ?)',
      [username, await hashPassword(config.ADMIN_PASSWORD)],
    );
  }

  async login(username: string, password: string) {
    const now = Date.now();
    for (const [name, item] of this.attempts)
      if (item.until <= now) this.attempts.delete(name);

    const attempt = this.attempts.get(username) ?? {
      count: 0,
      until: now + 60_000,
    };
    if (
      attempt.count >= 10 ||
      (!this.attempts.has(username) && this.attempts.size >= 1000)
    ) {
      throw new HttpException('尝试次数过多，请一分钟后重试。', 429);
    }
    attempt.count += 1;
    this.attempts.set(username, attempt);

    const [rows] = await this.db.pool.execute<UserRow[]>(
      'SELECT id, username, password_hash FROM users WHERE username = ?',
      [username],
    );
    const user = rows[0];
    const valid = await verifyPassword(
      password,
      user?.password_hash ?? this.dummyHash,
    );
    if (!user || !valid) throw new UnauthorizedException('用户名或密码错误');
    this.attempts.delete(username);

    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(now + SESSION_DAYS * 24 * 60 * 60 * 1000);
    // 顺手回收过期会话，省掉一个定时任务。
    await this.db.pool.execute(
      'DELETE FROM auth_sessions WHERE expires_at <= UTC_TIMESTAMP(3)',
    );
    await this.db.pool.execute(
      'INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      [digest(token), user.id, toSqlDateTime(expiresAt)],
    );
    return {
      user: { id: user.id, username: user.username },
      token,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async me(userId: number) {
    const [rows] = await this.db.pool.execute<
      (RowDataPacket & {
        id: number;
        username: string;
        grade: number;
        volume: number;
      })[]
    >('SELECT id, username, grade, volume FROM users WHERE id = ?', [userId]);
    const user = rows[0];
    if (!user) throw new UnauthorizedException('登录已过期，请重新登录');
    return {
      id: user.id,
      username: user.username,
      // 年级册次是录题与抽卷的默认作用域；老客户端忽略多余字段即可。
      grade: user.grade,
      volume: user.volume,
    };
  }

  /** 改年级/册次（四年级上册 → 四年级下册）。 */
  async updateProfile(
    userId: number,
    input: { grade?: number; volume?: number },
  ) {
    const sets: string[] = [];
    const params: number[] = [];
    if (input.grade !== undefined) {
      sets.push('grade = ?');
      params.push(input.grade);
    }
    if (input.volume !== undefined) {
      sets.push('volume = ?');
      params.push(input.volume);
    }
    await this.db.pool.execute(
      `UPDATE users SET ${sets.join(', ')} WHERE id = ?`,
      [...params, userId],
    );
    return this.me(userId);
  }

  /** 会话撤销；Bearer 校验统一由 SessionGuard 负责。 */
  async logout(authorization?: string) {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(authorization ?? '');
    if (match)
      await this.db.pool.execute(
        'DELETE FROM auth_sessions WHERE token_hash = ?',
        [digest(match[1])],
      );
    return { success: true };
  }
}

export { hashPassword, verifyPassword };
