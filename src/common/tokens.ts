import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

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
//
// 刻意不 import config：这些是纯函数，要能在没有任何环境变量的情况下被
// 单元测试覆盖（此前引入 config 就让 23 个纯函数用例集体失败）。
// secret 由调用方传入；secret 为空时机制自动关闭，只认 Bearer 会话。
// ---------------------------------------------------------------------------
const signature = (secret: string, fileId: number, exp: number) =>
  createHmac('sha256', secret).update(`file:${fileId}:${exp}`).digest();

export function signFileAccess(
  fileId: number,
  ttlSeconds: number,
  secret: string,
) {
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return { exp, sig: signature(secret, fileId, exp).toString('hex') };
}

export function verifyFileAccess(
  fileId: number,
  expRaw: string | undefined,
  sigRaw: string | undefined,
  secret: string,
): boolean {
  if (!secret || !expRaw || !sigRaw) return false;
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const expected = signature(secret, fileId, exp);
  const received = Buffer.from(sigRaw.slice(0, 256), 'hex');
  return received.length === expected.length && timingSafeEqual(expected, received);
}
