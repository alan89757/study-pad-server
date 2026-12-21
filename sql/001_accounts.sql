-- 账号体系 — MySQL 8.4+, utf8mb4。
-- schema_migrations 由 scripts/migrate.mjs 先行创建，不在本文件内。
-- 表名列名全小写 snake_case：本机 lower_case_table_names=1，Linux 大小写敏感。

-- 口令用 node:crypto scrypt 哈希，存储格式 "saltHex:keyHex"（16 字节盐 + 64 字节密钥）。
-- username 走 ascii_bin：大小写敏感且比较开销低，避免 "Admin" 与 "admin" 混淆。
CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  password_hash VARCHAR(256) CHARACTER SET ascii NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

-- 会话令牌是 64 位十六进制随机串；库内只存它的 SHA-256 摘要，
-- 因此数据库被完整读出也无法反推可用 token。
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_auth_session_expiry (expires_at),
  CONSTRAINT fk_auth_session_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB;
