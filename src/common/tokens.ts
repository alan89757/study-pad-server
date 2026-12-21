import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

/** 会话令牌只以 SHA-256 摘要入库，库被完整读出也无法反推可用 token。 */
export const tokenDigest = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/** 与 SessionGuard 的正则一致：64 位十六进制随机串。 */
export const BEARER_TOKEN = /^Bearer ([a-f0-9]{64})$/;

// ---------------------------------------------------------------------------
// 照片短期签名 URL
//
// RN 的 <Image> 既带不了 Authorization，也带不了 X-API-Key，
// 而把 API_KEY 直接放进查询串等于永久泄露。
// 这里用 API_KEY 作 HMAC 密钥签发带过期时间的签名：密钥本身不出现在 URL 里，
// 签名又被限定到具体 fileId，泄露影响有 TTL 上限。
// API_KEY 为空（纯开发环境）时该机制自动关闭，只认 Bearer 会话。
// ---------------------------------------------------------------------------
const signature = (fileId: number, exp: number) =>
  createHmac('sha256', config.API_KEY).update(`file:${fileId}:${exp}`).digest();

export function signFileAccess(fileId: number, ttlSeconds: number) {
  if (!config.API_KEY) return null;
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return { exp, sig: signature(fileId, exp).toString('hex') };
}

export function verifyFileAccess(
  fileId: number,
  expRaw?: string,
  sigRaw?: string,
): boolean {
  if (!config.API_KEY || !expRaw || !sigRaw) return false;
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const expected = signature(fileId, exp);
  const received = Buffer.from(sigRaw.slice(0, 256), 'hex');
  return received.length === expected.length && timingSafeEqual(expected, received);
}
