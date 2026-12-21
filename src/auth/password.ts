import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);

/**
 * 口令哈希与校验的纯实现，刻意不 import config：
 * 这样它能被单元测试直接覆盖，不需要任何环境变量或数据库。
 * 存储格式 `saltHex:keyHex`：16 字节随机盐 + 64 字节 scrypt 密钥。
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const key = (await derive(password, salt, 64)) as Buffer;
  return `${salt}:${key.toString('hex')}`;
}

export async function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  const [salt, hex] = encoded.split(':');
  if (!salt || !hex || !/^[a-f0-9]{128}$/.test(hex)) return false;
  const key = (await derive(password, salt, 64)) as Buffer;
  const expected = Buffer.from(hex, 'hex');
  // timingSafeEqual 在长度不等时会抛，必须先对齐长度。
  return expected.length === key.length && timingSafeEqual(key, expected);
}
