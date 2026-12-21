import { createHash } from 'node:crypto';

/** 会话令牌只以 SHA-256 摘要入库，库被完整读出也无法反推可用 token。 */
export const tokenDigest = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/** 与 SessionGuard 的正则一致：64 位十六进制随机串。 */
export const BEARER_TOKEN = /^Bearer ([a-f0-9]{64})$/;
