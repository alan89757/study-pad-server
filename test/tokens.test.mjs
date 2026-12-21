import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BEARER_TOKEN,
  signFileAccess,
  tokenDigest,
  verifyFileAccess,
} from '../dist/common/tokens.js';

/**
 * 这些用例必须在**没有任何环境变量**的情况下运行——
 * 它们本身就是回归测试：tokens.ts 曾 import config，
 * 导致所有纯函数测试因环境校验失败而集体报错。
 */

const SECRET = 'a-very-long-shared-api-key-for-testing-1234';

test('signFileAccess / verifyFileAccess 往返一致', () => {
  const signed = signFileAccess(42, 3600, SECRET);
  assert.ok(signed);
  assert.equal(verifyFileAccess(42, String(signed.exp), signed.sig, SECRET), true);
});

test('签名与 fileId 绑定，不能挪用到别的文件', () => {
  const signed = signFileAccess(42, 3600, SECRET);
  assert.equal(verifyFileAccess(43, String(signed.exp), signed.sig, SECRET), false);
  assert.equal(verifyFileAccess(41, String(signed.exp), signed.sig, SECRET), false);
});

test('过期与非法 exp 一律拒绝', () => {
  const signed = signFileAccess(7, 3600, SECRET);
  assert.equal(verifyFileAccess(7, String(signed.exp - 7200), signed.sig, SECRET), false);
  assert.equal(verifyFileAccess(7, 'not-a-number', signed.sig, SECRET), false);
  assert.equal(verifyFileAccess(7, '1000000000', signed.sig, SECRET), false);
  assert.equal(verifyFileAccess(7, undefined, signed.sig, SECRET), false);
});

test('换密钥后同一签名失效（密钥不会出现在 URL 里）', () => {
  const signed = signFileAccess(9, 3600, SECRET);
  assert.ok(!signed.sig.includes(SECRET));
  assert.equal(verifyFileAccess(9, String(signed.exp), signed.sig, 'other-secret'), false);
});

test('secret 为空时签名机制自动关闭（纯开发环境只认会话）', () => {
  assert.equal(signFileAccess(1, 60, ''), null);
  assert.equal(verifyFileAccess(1, '9999999999', 'deadbeef', ''), false);
});

test('ttl 决定过期时间落在合理区间', () => {
  const before = Math.floor(Date.now() / 1000);
  const signed = signFileAccess(1, 120, SECRET);
  assert.ok(signed.exp >= before + 119 && signed.exp <= before + 121);
});

test('tokenDigest 稳定且与 Bearer 正则口径一致', () => {
  const hex = tokenDigest('abc');
  assert.match(hex, /^[a-f0-9]{64}$/);
  assert.equal(BEARER_TOKEN.test(`Bearer ${hex}`), true);
  assert.equal(BEARER_TOKEN.test('Bearer short'), false);
  assert.equal(BEARER_TOKEN.test(`bearer ${hex}`), false, 'scheme 大小写需严格');
});
