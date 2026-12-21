-- study_pad 业务表 — MySQL 8.4+, utf8mb4。依赖 001_accounts.sql 的 users。
-- 建表顺序即外键依赖顺序：study_files → study_errors → study_error_reviews。
-- 无 DROP 语句：重复执行不破坏已有数据。

-- ---------------------------------------------------------------------------
-- 每个用户一行的低频状态。points 是「物化余额」，只由服务端在同一事务里按
-- study_point_events 汇总重算；客户端上报的 points 一律拒绝（见 DESIGN.md 4）。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_state (
  user_id INT UNSIGNED NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
  points INT NOT NULL DEFAULT 0,
  start_date DATE NULL,
  settings JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id),
  CONSTRAINT fk_state_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_state_points CHECK (points >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- progress: Record<date, Record<taskKey, boolean>> 拍平成行，
-- 于是「本周完成几个任务」「学习了几天」可以直接 SQL 聚合。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_task_done (
  user_id INT UNSIGNED NOT NULL,
  date DATE NOT NULL,
  task_key VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  completed_at DATETIME(3) NOT NULL,
  PRIMARY KEY (user_id, date, task_key),
  INDEX idx_task_done_date (user_id, date),
  CONSTRAINT fk_task_done_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_task_done_key CHECK (CHAR_LENGTH(task_key) BETWEEN 1 AND 128)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 每日全勤 +20 的历史留痕；AppState.bonusDates 的新家。
CREATE TABLE IF NOT EXISTS study_bonus_days (
  user_id INT UNSIGNED NOT NULL,
  date DATE NOT NULL,
  awarded_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, date),
  CONSTRAINT fk_bonus_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 每次练习结果（Session[]）。只追加、不修改，INSERT IGNORE 即幂等。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_sessions (
  user_id INT UNSIGNED NOT NULL,
  id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  date DATE NOT NULL,
  content_id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  title VARCHAR(120) NOT NULL,
  subject ENUM('chinese','english','mixed') NOT NULL,
  skill ENUM('reading','writing','listening','speaking','review','quiz') NOT NULL,
  correct SMALLINT UNSIGNED NULL,
  total SMALLINT UNSIGNED NULL,
  short_total SMALLINT UNSIGNED NULL,
  short_passed SMALLINT UNSIGNED NULL,
  created_at_ms BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, id),
  INDEX idx_sessions_date (user_id, date),
  INDEX idx_sessions_skill (user_id, subject, skill),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_sessions_rate CHECK (correct IS NULL OR total IS NULL OR correct <= total)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 照片元数据。真实字节在 UPLOAD_DIR 磁盘上，文件名由 sha256 推导，
-- 所以 URL（/api/files/:id）不含可猜测信息，且必须走鉴权路由。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_files (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  stored_name VARCHAR(80) CHARACTER SET ascii NOT NULL,
  mime ENUM('image/jpeg','image/png','image/webp') NOT NULL,
  bytes INT UNSIGNED NOT NULL,
  width SMALLINT UNSIGNED NULL,
  height SMALLINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_files_user_sha (user_id, sha256),
  CONSTRAINT fk_files_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_files_bytes CHECK (bytes > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 错题本（ErrorItem[] 的 photo / question 两类合并一表）。
-- kind 决定哪些列必须为空，由 chk_errors_shape 兜住，防脏行入库。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_errors (
  user_id INT UNSIGNED NOT NULL,
  id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  kind ENUM('photo','question') NOT NULL,
  subject ENUM('chinese','english') NOT NULL,
  unit VARCHAR(32) NOT NULL DEFAULT '',
  cause ENUM('不会','审题错','粗心','没做完','待分析') NOT NULL DEFAULT '待分析',
  source_label VARCHAR(80) NOT NULL DEFAULT '',
  note VARCHAR(500) NULL,
  review_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  correct_streak SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  mastered TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  last_reviewed_at DATETIME(3) NULL,
  question_kind ENUM('choice','fill') NULL,
  prompt TEXT NULL,
  options JSON NULL,
  answer_index SMALLINT NULL,
  acceptable JSON NULL,
  explanation TEXT NULL,
  context TEXT NULL,
  audio_script TEXT NULL,
  skill ENUM('reading','listening') NULL,
  file_id BIGINT UNSIGNED NULL,
  PRIMARY KEY (user_id, id),
  -- 服务 dueErrorQueue()：未掌握、按最久没复习排前
  INDEX idx_errors_review (user_id, mastered, last_reviewed_at),
  INDEX idx_errors_subject (user_id, subject, kind),
  CONSTRAINT fk_errors_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_errors_file FOREIGN KEY (file_id) REFERENCES study_files (id) ON DELETE SET NULL,
  -- 注意：MySQL 禁止 CHECK 约束引用带引用动作的外键列，
  -- 所以这里只锁 kind 与 prompt 的关系；"题目错题不得挂文件"由服务层保证
  -- （question 分支永远写 file_id = NULL，photo 分支永远写 prompt = NULL）。
  CONSTRAINT chk_errors_shape CHECK (
    (kind = 'question' AND prompt IS NOT NULL)
    OR (kind = 'photo' AND prompt IS NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 错题重做流水。id 由客户端生成，同时充当积分 ref_id 的一部分，
-- 因此断网重放同一次重做不会重复发分。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_error_reviews (
  user_id INT UNSIGNED NOT NULL,
  id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  error_id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  correct TINYINT(1) NOT NULL,
  review_count SMALLINT UNSIGNED NOT NULL,
  correct_streak SMALLINT UNSIGNED NOT NULL,
  mastered TINYINT(1) NOT NULL DEFAULT 0,
  reviewed_at DATETIME(3) NOT NULL,
  PRIMARY KEY (user_id, id),
  INDEX idx_reviews_error (user_id, error_id, reviewed_at),
  CONSTRAINT fk_reviews_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_error FOREIGN KEY (user_id, error_id)
    REFERENCES study_errors (user_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 奖励清单（AppState.rewards）与兑换记录。
-- custom 区分内置三条与家长自加，便于将来「恢复默认奖励」。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_rewards (
  user_id INT UNSIGNED NOT NULL,
  id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  name VARCHAR(80) NOT NULL,
  cost SMALLINT UNSIGNED NOT NULL,
  custom TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, id),
  CONSTRAINT fk_rewards_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_reward_cost CHECK (cost BETWEEN 1 AND 100000)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 兑换会扣账本，所以必须走接口，不出现在快照 PUT 里。
CREATE TABLE IF NOT EXISTS study_redemptions (
  user_id INT UNSIGNED NOT NULL,
  id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
  reward_name VARCHAR(80) NOT NULL,
  cost SMALLINT UNSIGNED NOT NULL,
  date DATE NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (user_id, id),
  INDEX idx_redemptions_date (user_id, date),
  CONSTRAINT fk_redemptions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------------------------------------------------------------------
-- 积分账本（唯一事实源）。UNIQUE(user_id, ref_id) 是整套幂等设计的地基：
--   task:<date>:<taskKey> | bonus:<date> | review:<reviewId>
--   master:<reviewId>     | redeem:<redemptionId> | manual:<uuid>
-- 重复上行被 INSERT IGNORE 吃掉，因此不会重复加分/扣分。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_point_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  ref_id VARCHAR(160) COLLATE utf8mb4_bin NOT NULL,
  delta INT NOT NULL,
  reason ENUM('task_done','daily_bonus','review_correct','review_mastered','redeem','manual') NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_points_ref (user_id, ref_id),
  INDEX idx_points_user (user_id, created_at),
  CONSTRAINT fk_points_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_points_delta CHECK (delta <> 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
