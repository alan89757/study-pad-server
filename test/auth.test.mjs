import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hashPassword,
  verifyPassword,
} from '../dist/auth/password.js';
import { tokenDigest } from '../dist/common/tokens.js';

test('scrypt 哈希可验证，且同口令两次哈希不同（随机盐）', async () => {
  const a = await hashPassword('correct horse');
  const b = await hashPassword('correct horse');
  assert.notEqual(a, b);
  assert.match(a, /^[a-f0-9]{32}:[a-f0-9]{128}$/);
  assert.equal(await verifyPassword('correct horse', a), true);
  assert.equal(await verifyPassword('correct horse', b), true);
});

test('verifyPassword 对错误口令与畸形哈希都返回 false 而不抛', async () => {
  const good = await hashPassword('pw');
  assert.equal(await verifyPassword('PW', good), false);
  assert.equal(await verifyPassword('pw', ''), false);
  assert.equal(await verifyPassword('pw', 'no-colon'), false);
  assert.equal(await verifyPassword('pw', 'deadbeef:zzzz'), false);
  // 长度不足的 key 不能把 timingSafeEqual 抛穿到接口层
  assert.equal(await verifyPassword('pw', 'ab:cd'), false);
});

test('tokenDigest 是稳定的 64 位十六进制 SHA-256', () => {
  const first = tokenDigest('abc');
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(first, tokenDigest('abc'));
  assert.notEqual(first, tokenDigest('abd'));
});
