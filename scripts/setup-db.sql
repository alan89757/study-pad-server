-- study-pad-server 建库建号（MySQL 8.4，utf8mb4）
-- ⚠ 本文件里的 __APP_PASSWORD__ 由 scripts/setup-db.ps1 自动替换成随机密码。
--   手工执行请自行替换，root 密码不要写进任何文件。
-- 只新建 study_pad 相关对象，不影响同实例中的 tomato_todo / sanlong。

CREATE DATABASE IF NOT EXISTS study_pad
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

-- 应用账号：仅允许本机连接。生产在 ECS 上同样是 127.0.0.1。
-- 两个主机都要建：MySQL 常把 127.0.0.1 反解成 localhost，
-- 只建其中一个会出现"命令行能连、应用连不上"（本仓库实测踩过）。
CREATE USER IF NOT EXISTS 'study_pad_app'@'127.0.0.1'
  IDENTIFIED BY '__APP_PASSWORD__';
CREATE USER IF NOT EXISTS 'study_pad_app'@'localhost'
  IDENTIFIED BY '__APP_PASSWORD__';
ALTER USER 'study_pad_app'@'127.0.0.1'
  IDENTIFIED BY '__APP_PASSWORD__';
ALTER USER 'study_pad_app'@'localhost'
  IDENTIFIED BY '__APP_PASSWORD__';

-- 业务库权限：读写 + 迁移所需 DDL。不给全局权限，不给 SUPER / FILE。
GRANT SELECT, INSERT, UPDATE, DELETE,
      CREATE, ALTER, INDEX, REFERENCES, DROP
  ON study_pad.* TO 'study_pad_app'@'127.0.0.1';
GRANT SELECT, INSERT, UPDATE, DELETE,
      CREATE, ALTER, INDEX, REFERENCES, DROP
  ON study_pad.* TO 'study_pad_app'@'localhost';

-- e2e 测试库权限（DESIGN.md 第 8 节）：
-- 测试用随机库 study_test_<16hex>，跑完自行 DROP，不碰 study_pad。
GRANT SELECT, INSERT, UPDATE, DELETE,
      CREATE, ALTER, INDEX, REFERENCES, DROP, CREATE VIEW, SHOW VIEW
  ON `study\_test\_%`.* TO 'study_pad_app'@'127.0.0.1';
GRANT SELECT, INSERT, UPDATE, DELETE,
      CREATE, ALTER, INDEX, REFERENCES, DROP, CREATE VIEW, SHOW VIEW
  ON `study\_test\_%`.* TO 'study_pad_app'@'localhost';

FLUSH PRIVILEGES;

-- 自检
SELECT user, host, plugin FROM mysql.user WHERE user = 'study_pad_app';
SHOW GRANTS FOR 'study_pad_app'@'127.0.0.1';
