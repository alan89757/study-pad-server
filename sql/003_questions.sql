-- study_pad 题库表 — MySQL 8.4+, utf8mb4。依赖 001_accounts.sql 与 002_study.sql。
-- 这一期把「批量录题」的题源搬进数据库：网页端负责解析 Excel/Word/Markdown 并归一化，
-- 服务端只接收结构化题目数组、落库、发号、去重与抽卷。
--
-- 与 DESIGN.md 旧口径的关系：原来写的是「课程正文不入库」，因为课文/题目都打包在 App 的
-- src/content.ts 里随 APK 走。现在题目改由数据库供给（课文正文仍留在 App），
-- 所以 DESIGN.md 该条已同步改为「题库入库，课文正文暂留 App」。
--
-- 无 DROP、无 UPDATE/DELETE 既有业务数据。ALTER 只做两类：
--   1. 给 ENUM 末尾追加成员（元数据变更，不重写行、不动数据）；
--   2. 给已有表加带默认值的新列。
-- 注意 runner 按分号切分语句，因此本文件的字符串字面量里不得出现分号。

-- ---------------------------------------------------------------------------
-- 课程字典。科目从「硬编码 ENUM」升级成一张可扩充的表：
-- 录题、抽卷、列表筛选都以 code 为准，以后加物理/化学只多插一行。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS subjects (
  code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  label VARCHAR(32) NOT NULL,
  sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 幂等种子：只在缺失时插入，已存在则刷新显示名与排序，绝不覆盖 enabled
-- （enabled=0 是人为停用某门课，重跑迁移不该把它悄悄打开）。
INSERT INTO subjects (code, label, sort_order) VALUES
  ('math', '数学', 1),
  ('chinese', '语文', 2),
  ('english', '英语', 3)
ON DUPLICATE KEY UPDATE label = VALUES(label), sort_order = VALUES(sort_order);

-- ---------------------------------------------------------------------------
-- 导入批次。一次「上传一个文件」= 一个批次 = 一个（课程, 年级, 册次）。
-- 存在意义是误录后可以整批撤销，以及让列表页能回答「这批题哪来的」。
-- 统计列由导入接口在同一事务里写入，只作展示，不参与任何判定。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS import_batches (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  owner_user_id INT UNSIGNED NOT NULL,
  source_filename VARCHAR(255) NOT NULL,
  source_kind ENUM('xlsx','docx','markdown') NOT NULL,
  course VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  grade TINYINT UNSIGNED NOT NULL,
  volume TINYINT UNSIGNED NOT NULL,
  unit VARCHAR(64) NOT NULL DEFAULT '',
  knowledge VARCHAR(80) NOT NULL DEFAULT '',
  textbook VARCHAR(40) NOT NULL DEFAULT '',
  total_rows INT UNSIGNED NOT NULL DEFAULT 0,
  inserted INT UNSIGNED NOT NULL DEFAULT 0,
  updated INT UNSIGNED NOT NULL DEFAULT 0,
  skipped INT UNSIGNED NOT NULL DEFAULT 0,
  failed INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_batches_owner (owner_user_id, created_at),
  CONSTRAINT fk_batches_user FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_batches_course FOREIGN KEY (course) REFERENCES subjects (code),
  CONSTRAINT chk_batch_grade CHECK (grade BETWEEN 1 AND 6),
  CONSTRAINT chk_batch_volume CHECK (volume BETWEEN 1 AND 2)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 题库。
-- code 是给人看、也给 App 当 contentId 素材的业务编号（math_4_1_0001 =
-- 数学 四年级 上册 第 1 题），由服务端在同 (course,grade,volume) 内递增发号，
-- 4 位补零。字符集正好落在 CLIENT_ID 白名单 [a-zA-Z0-9:_-] 内。
-- 内部主键仍是自增 id：改课程/年级/册次等于换编号，代价太大，
-- 因此这三列一旦写入即不可改（服务层拒绝 PATCH 它们）。
--
-- options 形如 [{"key":"A","text":"…"}]，前缀（A. / A、）已在解析端剥掉。
-- answer 是按题型归一化后的 JSON，原始文本留在 answer_raw：
--   single -> {"letters":["C"]}
--   multi  -> {"letters":["A","B","C"]}
--   judge  -> {"correct":true}
--   fill   -> {"blanks":["安全性、流动性","盈利性"]}
--   essay  -> null（参考答案通常写在 explanation 里）
-- dedup_hash = sha256(course|grade|volume|归一题干|归一答案)，唯一键挡住重复导入。
-- status='archived' 是软删：进过卷的题必须留着，否则历史卷会残缺（FK RESTRICT 兜底）。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS questions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(64) COLLATE utf8mb4_bin NOT NULL,
  owner_user_id INT UNSIGNED NOT NULL,
  course VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  grade TINYINT UNSIGNED NOT NULL,
  volume TINYINT UNSIGNED NOT NULL,
  unit VARCHAR(64) NOT NULL DEFAULT '',
  knowledge VARCHAR(80) NOT NULL DEFAULT '',
  textbook VARCHAR(40) NOT NULL DEFAULT '',
  type ENUM('single','multi','judge','fill','essay') NOT NULL,
  stem TEXT NOT NULL,
  options JSON NULL,
  answer JSON NULL,
  answer_raw VARCHAR(500) NULL,
  explanation TEXT NULL,
  material TEXT NULL,
  audio_script TEXT NULL,
  sort_order INT UNSIGNED NOT NULL DEFAULT 0,
  batch_id BIGINT UNSIGNED NULL,
  source_row SMALLINT UNSIGNED NULL,
  dedup_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status ENUM('active','archived') NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_questions_code (code),
  UNIQUE KEY uq_questions_dedup (owner_user_id, course, grade, volume, dedup_hash),
  INDEX idx_questions_scope (owner_user_id, course, grade, volume, status, sort_order),
  INDEX idx_questions_type (owner_user_id, course, grade, volume, status, type),
  INDEX idx_questions_unit (owner_user_id, course, grade, volume, status, unit),
  INDEX idx_questions_batch (batch_id),
  CONSTRAINT fk_questions_user FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_questions_course FOREIGN KEY (course) REFERENCES subjects (code),
  CONSTRAINT fk_questions_batch FOREIGN KEY (batch_id) REFERENCES import_batches (id) ON DELETE SET NULL,
  CONSTRAINT chk_questions_grade CHECK (grade BETWEEN 1 AND 6),
  CONSTRAINT chk_questions_volume CHECK (volume BETWEEN 1 AND 2),
  -- 只有选择题存选项：判断题不落「对/错」两个选项，
  -- 它存的是 answer={"correct":true|false}，选项文本由渲染端（网页表格 / App 答题页）
  -- 自己展开。否则「A 对 B 错」和「A 正确 B 错误」会变成两种不同的题，
  -- 还会让 dedup 把同一道判断题判成两道。
  -- 更细的一致性（答案字母 ⊆ 选项、多空段数）由 zod 在接口层保证。
  CONSTRAINT chk_questions_shape CHECK (
    (type IN ('single','multi') AND options IS NOT NULL AND JSON_LENGTH(options) > 0)
    OR (type IN ('judge','fill','essay') AND (options IS NULL OR JSON_LENGTH(options) = 0))
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 卷。抽卷规则的整体快照存在 rule 里，事后规则参数改了也不影响复现这张卷。
-- code 形如 math_4_1_p12，将来直接当 App 的 contentId。
-- 「同一天再点抽卷要返回同一张卷」由服务层先查后插实现（drawn_date + status），
-- 不加唯一键——因为作废后允许当天重抽。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS papers (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  -- 编号里带自增 id，只能插入后回填，所以这一列允许暂时为 NULL；
  -- 用空串占位会和 UNIQUE 打架（第二张卷就插不进去），MySQL 的 UNIQUE 允许多个 NULL。
  code VARCHAR(64) COLLATE utf8mb4_bin NULL,
  owner_user_id INT UNSIGNED NOT NULL,
  course VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  grade TINYINT UNSIGNED NOT NULL,
  volume TINYINT UNSIGNED NOT NULL,
  unit VARCHAR(64) NOT NULL DEFAULT '',
  limit_count SMALLINT UNSIGNED NOT NULL,
  rule JSON NOT NULL,
  question_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('active','void') NOT NULL DEFAULT 'active',
  drawn_date DATE NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_papers_code (code),
  INDEX idx_papers_scope (owner_user_id, course, grade, volume, status, drawn_date),
  CONSTRAINT fk_papers_user FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_papers_course FOREIGN KEY (course) REFERENCES subjects (code),
  CONSTRAINT chk_papers_grade CHECK (grade BETWEEN 1 AND 6),
  CONSTRAINT chk_papers_volume CHECK (volume IN (1,2)),
  CONSTRAINT chk_papers_limit CHECK (limit_count BETWEEN 1 AND 100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 卷内题目（有序）。FK RESTRICT 是 L1 的兜底：
-- 进过卷的题不允许物理删除，只能软删成 archived。
CREATE TABLE IF NOT EXISTS paper_questions (
  paper_id BIGINT UNSIGNED NOT NULL,
  question_id BIGINT UNSIGNED NOT NULL,
  sort_order SMALLINT UNSIGNED NOT NULL,
  PRIMARY KEY (paper_id, question_id),
  UNIQUE KEY uq_paper_order (paper_id, sort_order),
  INDEX idx_paper_questions_question (question_id, paper_id),
  CONSTRAINT fk_pq_paper FOREIGN KEY (paper_id) REFERENCES papers (id) ON DELETE CASCADE,
  CONSTRAINT fk_pq_question FOREIGN KEY (question_id) REFERENCES questions (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 题目图片/附件的关联表。本期只建表不接上传：数学几何题迟早要图，
-- 先把关系留好，避免以后改 questions 主结构。
-- 复用 002 的 study_files 存字节（sha256 去重 + 配额 + 签名链接都是现成的）。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS question_files (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  question_id BIGINT UNSIGNED NOT NULL,
  file_id BIGINT UNSIGNED NOT NULL,
  role ENUM('stem','option','explanation') NOT NULL DEFAULT 'stem',
  option_key VARCHAR(4) CHARACTER SET ascii NOT NULL DEFAULT '',
  sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_qfiles_question (question_id, role, sort_order),
  INDEX idx_qfiles_file (file_id),
  CONSTRAINT fk_qfiles_question FOREIGN KEY (question_id) REFERENCES questions (id) ON DELETE CASCADE,
  CONSTRAINT fk_qfiles_file FOREIGN KEY (file_id) REFERENCES study_files (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 既有表的最小改动。
-- ---------------------------------------------------------------------------

-- 数学进入科目枚举：追加成员是元数据变更，MySQL 不重写已有行。
-- 这是 App 侧 math 错题能上行（SERVER_SUPPORTS_MATH）的前置条件。
ALTER TABLE study_errors
  MODIFY COLUMN subject ENUM('chinese','english','math') NOT NULL;

ALTER TABLE study_sessions
  MODIFY COLUMN subject ENUM('chinese','english','mixed','math') NOT NULL;

-- 错题指向题库（存业务编号而非自增 id：编号跨设备稳定，且 App 手里拿的就是编号）。
-- 物理删除题目时置空而不是级联删错题——错题是孩子的学习记录，比题目更珍贵。
ALTER TABLE study_errors
  ADD COLUMN question_code VARCHAR(64) COLLATE utf8mb4_bin NULL AFTER subject,
  ADD INDEX idx_errors_question (user_id, question_code);

ALTER TABLE study_errors
  ADD CONSTRAINT fk_errors_question FOREIGN KEY (question_code)
    REFERENCES questions (code) ON DELETE SET NULL;

-- 账号自己的年级册次：列表页默认筛选与导入批次默认值都取它。
-- 默认值就是这个孩子现在的进度（四年级上册），可在接口里改。
ALTER TABLE users
  ADD COLUMN grade TINYINT UNSIGNED NOT NULL DEFAULT 4,
  ADD COLUMN volume TINYINT UNSIGNED NOT NULL DEFAULT 1;
