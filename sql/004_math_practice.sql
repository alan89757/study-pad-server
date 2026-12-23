-- 004 —— 数学「抽卷 → 做题 → 服务端判分」闭环
--
-- 这一迁移只做两件事，都是 App 接入题库的前置：
--   1. study_errors.skill 追加 practice：数学练习错题既不是阅读也不是听力。
--      003 只放开了 subject 的 math，skill 仍是 ENUM('reading','listening')，
--      而 schemas.ts 对 kind='question' 的错题强制要求 skill，
--      不加这一成员数学错题就只能谎报成 reading。
--   2. paper_submissions：一张卷存一份服务端判分结果。
--      答案是服务端算的，判分口径必须在服务端留痕，否则「重放返回同一结果」
--      只能靠客户端自觉，App 断网重传就会二次判分、把成绩算歪。

-- ---------------------------------------------------------------------------
-- 错题的技能维度：数学练习用 practice。
-- 追加 ENUM 成员是元数据变更，MySQL 不重写已有行；老客户端不上行该值，向后兼容。
-- ---------------------------------------------------------------------------
ALTER TABLE study_errors
  MODIFY COLUMN skill ENUM('reading','listening','practice') NULL;

-- ---------------------------------------------------------------------------
-- 交卷结果。
-- UNIQUE(paper_id)：一张卷只有一份成绩。孩子同日重做（App 侧不产生新记录）、
-- 或换设备后重复交同一张卷，都命中这一约束并原样返回首次结果。
-- UNIQUE(user_id, submission_id)：客户端生成的提交号，与全工程「业务主键由
-- 客户端生成、离线可写」的约定一致，也让日志能回溯到具体一次提交。
-- results 存逐题明细（提交的作答 + 正确答案 + 解析），
-- 是换设备后仍能看到「当时错在哪一题」的唯一依据。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS paper_submissions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  paper_id BIGINT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  submission_id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  -- 自动判分口径：correct/total 只统计有标准答案的题；
  -- 无答案（模板里「答案：略」）与主观题计入 skipped，由 App 自评走 short_*。
  correct SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  total SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  skipped SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  -- 设备本地日，口径与 study_sessions.date 一致（不做时区换算）。
  graded_date DATE NOT NULL,
  results JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_paper_submissions_paper (paper_id),
  UNIQUE KEY uq_paper_submissions_client (user_id, submission_id),
  INDEX idx_paper_submissions_user (user_id, graded_date),
  CONSTRAINT fk_paper_submissions_paper FOREIGN KEY (paper_id) REFERENCES papers (id) ON DELETE CASCADE,
  CONSTRAINT fk_paper_submissions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_paper_submissions_total CHECK (correct <= total)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
