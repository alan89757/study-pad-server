# study-pad-server 设计定稿

小步学习（`E:\project\study-pad`）的后端服务：Node.js + NestJS + MySQL，把学习机 App 的**学习操作**持久化入库。

> 本文是评审稿。确认后才开始写实现代码。
> `E:\project\tomato-server` **只作为工程架构参考**（迁移器、配置校验、版本并发、部署手顺），
> 其业务表、字段、接口、领域概念（tasks / collections / timer / stats 等）**一律不带入本项目**。

---

## 1. 已锁定的边界

| 主题 | 结论 |
| --- | --- |
| 目标 | 云端持久化备份（换设备不丢错题）+ 家长看板读云端数据。本期**不做独立网页看板**，看板仍在 App 内的 ParentScreen，只是数据改读后端 |
| 课程正文 | **题目已改为入库**（见 §12 批量录题）：题源来自 `study-pad-web` 上传的 Excel/Word/Markdown，落在 `questions` 表。**课文正文、听力原文、口语与习作题干仍内置在 App 的 `src/content.ts`**，随 APK 版本走。库里依然是"操作结果 + 题库" |
| 同步粒度 | 快照（`PUT /snapshot`）承载低频状态；`sessions` 批量幂等追加；**错题走细粒度 CRUD**（增删改最频繁且带文件） |
| 统计口径 | **服务端为唯一口径**：`GET /api/stats` 由 SQL 派生；App 联网读服务端，离线显示上次缓存并标注"数据截至 X"。客户端不再自己算 stats/badges/streak |
| 积分 | **服务端账本唯一**。积分流水表 `study_point_events` + 物化余额；`PUT /snapshot` **绝不接受 `points` 字段**（收到即 400） |
| 每日全勤 +20 | **客户端判定**（依赖未入库的 `WEEK_PLANS`），服务端靠唯一键 `UNIQUE(user_id, ref_id)` 保证只发一次 |
| 照片 | 上传到**服务器本地磁盘**（multer + 鉴权流式下载），不引入 OSS。**录音仍留设备本地，不上传** |
| 认证 | 复用参考项目的形状：scrypt 口令哈希 + 随机 token 的 SHA-256 入库 + 7 天会话 + 全局 `X-API-Key` 双层 |
| 传输 | 先明文 HTTP（与现网一致），但 baseUrl、明文例外主机、HTTPS 全部做成配置，日后可只改配置切换 |
| 部署 | 同一台阿里云 ECS（杭州）新开 **3001** 端口、新建 `study_pad` 库，pm2 挂 `study-pad-server`，不碰 tomato |
| 本地调试 | 复用本机已有的 MySQL 8.4 服务（端口 3306），只新建 `study_pad`，**绝不触碰同实例里的 `tomato_todo` / `sanlong`** |
| 包管理 | 后端 **pnpm**（本机 12.30.1 / Node v26）；前端 **npm**（现状 `package-lock.json`） |

---

## 2. 技术栈与目录

`pnpm` + ESM + TypeScript 严格模式 + NestJS 12（`@nestjs/platform-express` → Express 5）+ `zod` + `mysql2` 裸 SQL（**无 ORM、无 auto-sync**）+ `@nestjs/swagger` + `node --test`。

```
study-pad-server/
  sql/001_init.sql              编号迁移，可审阅的建表 SQL
  scripts/
    setup-db.mjs                  一次性建库建号（Node + mysql2，重跑安全）
    migrate.mjs                 迁移 runner：GET_LOCK 串行 + schema_migrations 校验和
    smoke.mjs                   只读冒烟
    package-deploy.ps1          可选 zip 兜底
  src/
    config.ts                   zod 校验 env，缺项/密钥过短直接启动失败（报错只列 key 名）
    main.ts                     全局前缀 api、CORS、Swagger、HttpErrorFilter、RevisionInterceptor
    auth/                       login / me / logout，users + auth_sessions
    study/                      schemas.ts(zod) snapshot.service.ts errors.service.ts
                              files.controller.ts stats.ts study.service.ts
    uploads/                    仅本地开发用；生产走 UPLOAD_DIR 绝对路径
  test/                         domain / auth / api(.mjs, 真 MySQL 随机临时库)
  DEPLOY.md  DESIGN.md  .env.example
```

版本策略：范围符对齐参考项目（`@nestjs/*@^12.0.1`、`typescript@^6.0.2`、`zod@^4`、`mysql2@^3.24`、`express@^5`），`packageManager` 写 **`pnpm@12.30.1`**（本机真实版本，不照抄 tomato 的 11.19.0），`engines.node: ">=22"`。

---

## 3. 数据模型

约定（全部沿用参考工程，与 MySQL 8.4 + 阿里云 Linux 均安全）：`ENGINE=InnoDB`、`utf8mb4` / `utf8mb4_0900_ai_ci`；表名列名**全小写 snake_case**（本机 `lower_case_table_names=1`，Linux 大小写敏感，混用必炸）；业务主键 `VARCHAR(128) COLLATE utf8mb4_bin`（**客户端生成，离线可写**）；用户主键 `INT UNSIGNED AUTO_INCREMENT`；时间 `DATETIME(3)` 存 UTC；**天粒度日期用 `DATE` 列原样存设备本地日**（不做时区换算，否则"今日任务/连续打卡"会差一天）。

### 3.1 `study_state`（每个用户一行，低频状态）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` | `INT UNSIGNED PK` | → `users.id` ON DELETE CASCADE |
| `revision` | `BIGINT UNSIGNED` | 乐观锁，出 `ETag` |
| `points` | `INT NOT NULL DEFAULT 0` | **物化余额**，只由服务端在事务里按流水重算 |
| `start_date` | `DATE NULL` | 来自 `AppState.startDate` |
| `settings` | `JSON NOT NULL` | `autoCollectErrors`、`ttsSlow` |
| `updated_at` | `DATETIME(3)` | |

`AppState.points` / `bonusDates` 不再由客户端上报：前者来自流水汇总，后者来自 `study_bonus_days` 表。

### 3.2 `study_task_done`（把 `progress: Record<date, Record<taskKey, bool>>` **拍平成行**）

`PK(user_id, date, task_key)` + `completed_at DATETIME(3)` + `INDEX(user_id, date)`。
`task_key` 即前端 `PlanTask.key`（如 `mon-read-guanchao`）。这样才能直接 SQL 出"本周完成几个任务""学习天数"。

### 3.3 `study_sessions`（`Session[]`）

`PK(user_id, id)`，列：`date DATE`、`content_id`、`title`、`subject ENUM('chinese','english','mixed')`、`skill ENUM('reading','writing','listening','speaking','review','quiz')`、`correct`、`total`、`short_total`、`short_passed`、`created_at_ms BIGINT`（前端原始 `createdAt` 毫秒）。索引：`(user_id,date)`、`(user_id,subject,skill)`。
`INSERT IGNORE` 追加 ⇒ 天然幂等，断网重传不会重复计数。

### 3.4 `study_errors`（`ErrorItem[]` 两类合并一表）

`PK(user_id, id)`；公共列 `kind ENUM('photo','question')`、`subject ENUM('chinese','english')`、`unit`、`cause ENUM('不会','审题错','粗心','没做完','待分析')`、`source_label`、`note`、`review_count`、`correct_streak`、`mastered TINYINT(1)`、`created_at`、`updated_at`、`last_reviewed_at`；
question 专用 `question_kind ENUM('choice','fill')`、`prompt TEXT`、`options JSON`、`answer_index`、`acceptable JSON`、`explanation TEXT`、`context TEXT`、`audio_script TEXT`、`skill ENUM('reading','listening')`；
photo 专用 `file_id BIGINT NULL` → `study_files.id`。
索引 `(user_id, mastered, last_reviewed_at)`——直接服务 `dueErrorQueue()` 的"未掌握、按最久没复习排前"。

### 3.5 `study_files`

`id BIGINT AI PK`、`user_id`、`sha256 CHAR(64) ascii`、`stored_name`、`mime ENUM('image/jpeg','image/png','image/webp')`、`bytes INT UNSIGNED`、`width/height SMALLINT NULL`、`created_at`、`UNIQUE(user_id, sha256)`。
磁盘路径 `UPLOAD_DIR/<user_id>/<sha256[0:2]>/<sha256>.<ext>`，**文件名不含任何可猜信息**，URL 是 `/api/files/:id`。

### 3.6 `study_point_events`（积分账本）

`id BIGINT AI PK`、`user_id`、`ref_id VARCHAR(160) utf8mb4_bin`、`delta INT`、`reason ENUM('task_done','daily_bonus','review_correct','review_mastered','redeem','manual')`、`created_at`，**`UNIQUE(user_id, ref_id)`**。

`ref_id` 规则（决定幂等性，客户端生成、服务端只认这个键）：

| 事件 | `ref_id` | `delta` |
| --- | --- | --- |
| 完成任务 | `task:<date>:<taskKey>` | +10 |
| 每日全勤 | `bonus:<date>` | +20 |
| 错题重做对 | `review:<客户端 reviewId>` | +5 |
| 因该次掌握 | `master:<客户端 reviewId>` | +10 |
| 兑换奖励 | `redeem:<客户端 redemptionId>` | −cost |

`points = SUM(delta)`，在**同一事务内**重算写回 `study_state.points`。重复上行被 `INSERT IGNORE` 吃掉 ⇒ 不会重复加分/扣分。

### 3.7 `study_bonus_days`

`PK(user_id, date)` + `awarded_at`。既是全勤判定的历史留痕，也是 `AppState.bonusDates` 的新家。

### 3.8 `study_rewards` / `study_redemptions`

rewards：`PK(user_id, id)`、`name VARCHAR(80)`、`cost SMALLINT`、`custom TINYINT(1)`（区分内置 3 条与家长自加）、`created_at`。
redemptions：`PK(user_id, id)`、`reward_name`、`cost`、`date DATE`、`created_at`。**兑换必须走接口**（要扣账本），不在快照里。

### 3.9 `users` / `auth_sessions`

与参考工程同形：`username VARCHAR(64) ascii_bin UNIQUE`、`password_hash VARCHAR(256)`（scrypt，`salt:key`）、`token_hash CHAR(64) ascii_bin PK`（库内只存 SHA-256 摘要）、`expires_at` + 过期索引。**不做注册/找回密码**，首个管理员由环境变量幂等创建。

---

## 4. 接口

全局前缀 `/api`，Swagger 在 `/api/docs`。除 `/health`、`/auth/login` 外都需要 `X-API-Key`（prod ≥32 字符）**且** `Authorization: Bearer <64hex>`；成功响应带 `ETag: "<revision>"` 与 `X-Study-Pad-Data-Scope: user:<id>`（客户端据此确认没连错环境）。错误体沿用 `{statusCode, message, error, timestamp, errors?}`；校验失败 400、缺 `If-Match` 428、版本冲突 409、未登录 401、超限 413。JSON 字段 **camelCase**，DB 列 snake_case，映射手写。请求体上限 **2 MB**（照片走 multipart，不进 JSON）。

```
GET    /api/health                          { status, database }
POST   /api/auth/login                      { username, password } → { user, token, expiresAt }
GET    /api/auth/me                         → { id, username }
POST   /api/auth/logout

GET    /api/snapshot                        全量读：state + taskDone + sessions + errors + rewards + redemptions + points
PUT    /api/snapshot            If-Match    低频写：settings / startDate / rewards / taskDone / bonusDates
                                             ⚠ 出现 points / sessions / errors / redemptions 字段 → 400
POST   /api/sessions/batch                  { sessions: [...] } INSERT IGNORE 幂等追加
GET    /api/errors                          ?mastered=0
POST   /api/errors                          新增或按 id 更新题目错题（含"已在库则清零 streak"的既有语义）
PATCH  /api/errors/:id                      改 cause / note
DELETE /api/errors/:id                      删行；若该文件不再被引用则一并删除磁盘文件
POST   /api/errors/:id/reviews              { id, correct, reviewCount, correctStreak, mastered, at } 幂等发分
POST   /api/errors/:id/photo                multipart file ≤ MAX_PHOTO_BYTES，服务端校验 magic number
GET    /api/files/:id                       鉴权流式返回，Cache-Control: private
POST   /api/redemptions                     { id, rewardName, cost, date } 余额不足 → 409
GET    /api/stats?days=7                    服务端派生：正确率、学习天数、任务数、错题分布、连续天数、徽章、points

GET    /api/subjects                        课程字典（math/chinese/english，subjects 表可扩充）
GET    /api/auth/me                         → { id, username, grade, volume }
PATCH  /api/auth/me                         { grade?, volume? }                    改当前账号的年级册次
POST   /api/questions/import                结构化题目数组批量入库（去重 + 批次）
GET    /api/questions                       ?course&grade&volume&unit&type&knowledge&batchId&status&q&limit&offset
GET    /api/questions/facets                某册已有章节与知识点，喂筛选下拉
GET    /api/questions/:code                 单题（管理视图，含答案）
PATCH  /api/questions/:code                 改内容；course/grade/volume 一律 400
DELETE /api/questions/:code                 默认软删 archived；?hard=true 仅未进卷的题可用
POST   /api/questions/delete                { codes: [...] } → { deleted, archived, refused }
GET    /api/import-batches                  批次列表
DELETE /api/import-batches/:id              整批撤销（软删该批创建的题）
POST   /api/papers/draw                     抽一卷并落库；同日幂等，redraw=true 先作废旧卷
                                            ⚠ 响应是答题视图：与 GET /papers/:code 一样剥掉答案
GET    /api/papers                          卷列表
GET    /api/papers/:code                    ?view=answer（默认，服务端剥掉答案）| ?view=manage
POST   /api/papers/:code/submit             交卷：服务端判分，返回逐题对错 + 正确答案 + 解析
DELETE /api/papers/:code                    作废，不物理删
```

`POST /api/papers/:code/submit` 的契约（App 交卷链路的落点，`sql/004_math_practice.sql`）：

- 请求 `{ submissionId, answers: [{ code, answer?, self? }] }`。`answer` 三选一：
  `{letters:[…]}`（单选/多选）、`{correct:bool}`（判断）、`{text:"…"}`（填空，交**原始文本**）；
  缺省 = 没做，服务端判错而不是跳过。`self:{passed}` 是主观题自评，不参与判分只留痕。
  **填空题刻意不让客户端切段**：切分与逐空比对属于服务端的判分口径，
  抄一份进 APK 就等于有了第二套真值。
- 响应 `{ paper, reused, submissionId, correct, total, skipped, gradedDate, results[] }`；
  `results` 按**卷内顺序**且覆盖整卷（App 漏传的题也在里面，`given:null`），
  每题带 `gradable / correct / answer / answerRaw / explanation`。
- **一张卷只有一份成绩**（`paper_submissions` 上 `UNIQUE(paper_id)`）：
  断网重放、换设备重复交、事后想改答案，一律原样返回首次那份并标 `reused:true`。
  App 因此可以放心把交卷丢进 outbox 重放。
- `gradable:false` 的情况：主观题，以及库里 `answer` 为空（模板里「答案：略」）的客观题。
  这类题不计入 `correct/total`，App 侧计进 `short_total/short_passed`。
- 判分只在服务端发生 → **抽卷响应也不再下发答案**（原本 `draw` 返回管理视图，
  交卷接口存在后它就成了漏点）。网页端「试抽」弹窗改为勾选时另发
  `GET /api/papers/:code?view=manage`。
- 交卷**不动积分账本**：本期数学练习不给分（见 §12.4）。

`/api/stats` 输出的字段名与前端 `Stats` / `Badge[]` 接口**保持一致**，ParentScreen 只做渲染，不再自己算。

> **刻意的不对称**：`GET /snapshot` 会附带 `sessions` 与 `errors`（换设备恢复需要一次性拉全），
> 但 `PUT /snapshot` 拒收这两个字段（它们只能走各自接口以保证幂等）。
> 因此客户端**不能**把 GET 的返回原样 PUT 回去——前端的 `snapshotPayload()` 只挑选允许的四项。

---

## 5. 前端（`study-pad`）接线方案

AsyncStorage **仍是设备端主缓存**（App 秒开、断网可玩），后端是**云端副本 + 统计口径**。所有同步都是"先落本地、再入队、后台重放"，UI 永不 await 网络。

新增文件：

- `src/api/client.ts`：baseUrl 与 token 从本地配置读；统一带 `X-API-Key` + Bearer；导出 `snapshot()/putSnapshot()/appendSessions()/upsertError()/deleteError()/reviewError()/uploadPhoto()/redeem()/stats()`。
- `src/sync/outbox.ts`：`AsyncStorage` 键 `xiaobu:outbox:v1`，存待发消息。`snapshot` 类操作**合并为最新一条**，`sessions` 按 id 去重合并，其余按序保留。
- `src/sync/sync.ts`：排空循环。触发时机：App 回前台、网络恢复、每次变更后 debounce 3 秒、家长页"立即同步"。失败按指数退避重试，队列不清空。
- `src/screens/Parent.tsx` 底部新增折叠的**「云端同步」**区：API 地址、用户名密码、登录/退出、上次同步时间、待同步条数、立即同步、**重新上传全部**。**孩子日常完全不感知登录**。
- `plugins/with-api-network.cjs` + `app.json`：仿参考工程，只为配置里的少数主机开明文 HTTP 例外，其余仍禁止。
- `.env.example`：`EXPO_PUBLIC_API_URL`、`EXPO_PUBLIC_API_KEY`。

**首次上云**（当前设备无历史数据）：登录后若服务端为空 → 直接把本机 `state`/`errors` 全量上行；若服务端已有数据 → 以服务端为准覆盖本机并留一份本地备份键。同一 `id` 冲突一律取较新 `updatedAt`。

**409 处理**：收到 409 不覆盖服务端——重新 `GET`、按上述规则合并、再试一次；仍失败则留在队列里，家长页显示"同步待处理 N 条"。

---

## 6. 环境变量

`.env.example`（真实 `.env` 进 `.gitignore`）：

```dotenv
NODE_ENV=development
HOST=0.0.0.0
PORT=3001
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=study_pad_app
DB_PASSWORD=
DB_NAME=study_pad
API_KEY=
ADMIN_USERNAME=
ADMIN_PASSWORD=
CORS_ORIGINS=http://localhost:8081
UPLOAD_DIR=
MAX_PHOTO_BYTES=8388608
TOTAL_PHOTO_BYTES=1610612736
```

生产硬性校验（`config.ts`，`zod`）：`API_KEY ≥ 32`、`ADMIN_USERNAME`/`ADMIN_PASSWORD` 非空且密码 ≠ `123456`、`UPLOAD_DIR` 必须是绝对路径。违反即拒绝启动，且**错误信息只列 key 名，绝不打印值**。

---

## 7. 照片上传与访问（唯一必须偏离参考工程之处）

参考工程完全没有文件上传能力，因此这一节是新写的，规则：

1. `POST /api/errors/:id/photo` 用 multer **内存存储**，立刻校验：`Content-Length` 与 `MAX_PHOTO_BYTES`（默认 8 MB）、文件头 magic number（JPEG `FF D8 FF` / PNG `89 50 4E 47` / WEBP `RIFF....WEBP`），**不信客户端 MIME**；
2. 算 sha256 → `UNIQUE(user_id, sha256)` 命中即复用（防重试重复），否则落盘；
3. 单用户总量配额（默认 1.5 GB / 200 张），超额返回 413/429；
4. 访问只能走 `GET /api/files/:id`，双凭证校验 + 校验 `file.user_id`，**没有任何公开静态目录**；
5. 删除错题时引用计数归零才删磁盘文件；
6. 磁盘文件不参与数据库备份 —— `DEPLOY.md` 里明确要求 ECS 快照覆盖 `UPLOAD_DIR`。

> 注意：本条与前端 `README.md` 现有表述"照片、录音不上传"冲突。落地时同步改 README：**照片上云（可关）、录音仍留本机**。

---

## 8. 测试与验证

`pnpm typecheck` / `pnpm lint` / `pnpm test` / `pnpm test:e2e` / `pnpm smoke`。

- 单元测试：zod schema 边界（枚举、日期格式、`taskKey` 长度）、`ref_id` 生成规则、stats 每条派生规则的 SQL 断言。
- E2E：**随机临时库 `study_test_<16hex>`**，跑完 DROP，绝不碰 `study_pad`。覆盖：快照往返、并发 `If-Match` 冲突返回 409 且原数据不变、校验失败不写入、sessions 重复 id 幂等、**同一 `ref_id` 重复上行不重复加分**、错题删除的磁盘文件级联、`X-API-Key` 缺失 401、重启后数据持久。
- **并发回归**：两个请求持同一 ETag 并发 PUT，必须恰好一个 200 一个 409（`lockState` 的 `FOR UPDATE` 行锁保证）；三个并发兑换全额余额，必须只有一个成功、其余 409，最终余额恰好归零且不为负。
- 载荷回归测试还锁住了两个曾写错过的坑：`points` 等账本字段出现在快照载荷必须 400；错题创建载荷带 `id/cause/createdAt` 不能被 `strict()` 误判为未知键。
- 迁移器专项：重复执行不报错、改动已应用的 SQL 文件被校验和拦住。

---

## 9. 实现期间发现并修正的问题（实测结论，非推断）

| # | 问题 | 后果 | 处理 |
| --- | --- | --- | --- |
| 1 | **MySQL 8.4 `caching_sha2_password` 在非 TLS 下索取 RSA 公钥被 mysql2 拒绝**（`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`） | **MySQL 重启后认证缓存清空 ⇒ 应用连不上库**。本地此前能跑只是因为缓存过一次，属真实上线事故 | 新增 `DB_SSL`：`preferred`（默认，加密不校验自签证书）/ `required` + `DB_SSL_CA`（云上 RDS 建议）/ `disabled`（此时才开 `allowPublicKeyRetrieval`）。`config.ts`、`db-utils.mjs`、e2e 三处连接语义强制一致 |
| 2 | `chk_errors_shape` 引用了外键列 `file_id` | 迁移直接失败 `ER_CHECK_CONSTRAINT_CLAUSE_USING_FK_REFER_ACTION_COLUMN`（MySQL 禁止 CHECK 引用带引用动作的外键列） | CHECK 只锁 `kind` 与 `prompt`；"题目错题不得挂文件"移到服务层 |
| 3 | 删除错题时先删了 `study_errors` 行 | `ON DELETE CASCADE` 连带删掉 reviews，之后按 reviews 找 `ref_id` 查无数据 ⇒ **积分永久留在账上** | 先回收账本事件，再删错题行 |
| 4 | `remove()` 回收了事件却没重算物化余额 | 快照返回旧 `points` | `remove()` 内同步 recompute 并返回新余额 |
| 5 | `GET /snapshot` 返回 MySQL 原始 `YYYY-MM-DD HH:mm:ss.SSS` | **读写不自洽**：客户端把 GET 结果原样 PUT 会被自家校验器 400 | 读路径统一 `toIsoFromSql`；新增 GET→PUT 往返回归用例锁死 |
| 6 | 快照回收任务分时若积分已被兑换 | 余额转负撞 `chk_state_points` ⇒ 裸 500 | 显式回滚 + 400 中文原因；补专用测试 |
| 7 | `awardDailyBonus` 只用 `\d{4}-\d{2}-\d{2}` 正则 | `2026-13-45` 过关，又被 `INSERT IGNORE` 把日期错误降级成警告 ⇒ 静默 200 | 改用真历法 `isDateKey()` |
| 8 | `assertNoLedgerFields` 抛裸 `ValidationError` | 快照带 `points` 返回 500 而非 400 | 统一走 `validateSnapshot()` 转 `BadRequestException` |
| 9 | `db:backup`、`ecosystem.config.cjs`、打包脚本均被引用但**当时不存在** | `pnpm db:backup` 必失败；部署手顺落不了地 | 全部补齐；打包脚本用注入假 `.env` 实测守卫会拦 |
| 10 | `setup-db.ps1` 用 `-e "source C:\..."` | mysql 客户端把路径里的 `\U` 当命令 ⇒ `Unknown command '\U'`，**首次 `pnpm db:setup` 就崩** | 路径统一转正斜杠 |
| 11 | 整条 PowerShell + `mysql.exe` 建库链路 | 实测在**非交互 stdin 下直接阻塞**（`Read-Host` 挂住），且对引号/编码极敏感、无逐条错误定位 | 整体改写为 `scripts/setup-db.mjs`（Node + mysql2，与生产同一驱动），逐条执行逐条报错；旧 ps1/sql 已删除 |
| 12 | `db-utils.mjs` 在**模块加载时**就把 `DB_*` 固化成常量 | `setup-db.mjs` 里 `ALTER USER` 改了密码后静态 `import` 的 `migrate()` 仍拿旧密码 ⇒ `ER_ACCESS_DENIED` | 改为设好环境变量后 `await import('./migrate.mjs')` |
| 13 | 建库脚本重跑会重新生成密码 | 若 `.env` 采用"只补空值"策略，数据库侧已改而 `.env` 留旧值 → 重跑即断连；反过来无脑覆盖又会抹掉用户填的 `ADMIN_*` | 区分强制键（`DB_*`）与保留键（`ADMIN_*` / `API_KEY`），并新增 `ADMIN_*` 不被覆盖的回归验证 |
| 14 | `.env.dev`（临时实例，`DB_PORT=3307`）被复制成 `.env` | 实例已停 → `ECONNREFUSED`，排查成本高 | 交付中已清除 `.env.dev` / `.devdb`，README 明确标注两条路径的端口差异 |

## 10. 遗留风险

1. **现网 tomato 疑似仍是默认账号 `admin/123456`，且公网明文 HTTP**。建议尽快改密。
2. **本机 3306 监听在 `::`（所有网卡）**，同实例含真实库 `tomato_todo`、`sanlong`。应用账号已锁 `@127.0.0.1`（实测 `CURRENT_USER()` 按 IP 精确匹配，可正常登录），仍建议给 `my.ini` 加 `bind-address=127.0.0.1`。
3. 明文 HTTP 下口令与照片可被同网段观测；`DB_SSL` 只保护到数据库这一跳，**客户端→服务端的 HTTPS 仍需域名 + ICP 备案**。
4. 统计口径已迁到服务端 SQL。将来改 `WEEK_PLANS` 或分值，需同步改 `domain.ts` 的 `POINTS` / `MASTER_STREAK` 与 e2e 断言。
5. 照片进云端 = 孩子试卷数据离开设备。ECS 磁盘快照必须覆盖 `UPLOAD_DIR`，否则照片不在任何备份里。

---

## 11. 进度

1. ✅ 工程骨架 + `sql/001_accounts.sql`、`sql/002_study.sql` + `migrate.mjs`
2. ✅ `config.ts` + DB 池 + auth + Swagger + health
3. ✅ 全接口实现；**单测 25 + e2e 29 全绿、lint 0 错、真机冒烟 11/11 通过 ⇒ 接口已冻结**
4. ✅ `DEPLOY.md` + `scripts/package-deploy.ps1` + `ecosystem.config.cjs` + `scripts/backup-schema.mjs`
5. ✅ 前端 `src/api` + `src/sync`（含 `CloudPhoto`）+ 家长页云端同步区 + 网络配置插件
6. ✅ 已推送 GitHub：后端 `alan89757/study-pad-server`、前端 `alan89757/study-pad`
7. ✅ 本机 MySQL(3306) 建库：`study_pad_app` 最小权限账号 + 13 张表 + 迁移登记
8. ✅ **真机链路验证**（vivo 镜像模拟器，1600x900 横屏，Android 15）：
   - APK 内 JS bundle 确认已内联 `http://192.168.2.5:3001/api` 与 API_KEY
   - 设备直连宿主局域网 IP：`HTTP/1.1 200 {"status":"ok","database":"up"}`，无需改防火墙
   - App 内登录 → `auth_sessions` 由 3 增至 4 行，`study_state` 建行
   - App 内完成微写作打卡 → `study_task_done` 落 `tue-micro-1`、
     `study_point_events` 落 `task:2026-12-22:tue-micro-1` +10、余额 10、revision 3
   - 存储的 `date` 确为设备本地日 `2026-12-22`（非 UTC 偏移值），API 返回已归一 ISO
   - 服务端派生 `streak=1 / daysStudied=1 / tasksDone=1 / writingCount=1` 与本机一致
9. ⏳ ECS 上线（仍需你提供 Workbench 探测：`node -v / git --version / df -h /`）
10. ✅ `sql/004_math_practice.sql` + `POST /api/papers/:code/submit` + `draw` 改答题视图
    + **App 数学接入**（详见 §12.4）：
    - 单测 54 例、e2e 45 例全绿，`pnpm typecheck` / `oxlint` 0 错
    - 本机 `study_pad` 已迁移；`scripts/verify-paper-chain.mjs` 跑通 19 项断言
    - 落库核对：`paper_submissions(correct=4,total=5,skipped=1,results 6 条)`、
      `study_sessions(subject=math,skill=quiz,short_total=1)`、
      `study_errors(skill=practice,question_code=math_4_1_0002,answer_index=0)`、
      `study_point_events` **未被交卷改动**（本期数学不给分）
    - ⚠ 同步改了 `study-pad-web`：`draw` 不再带答案后，「试抽」弹窗的「显示答案」
      改为另发 `GET /api/papers/:code?view=manage`

### 实现 §12.4 时新发现的口径问题

| # | 问题 | 处理 |
| --- | --- | --- |
| 15 | `study_errors.skill` 只有 `reading/listening`，而 `schemas.ts` 对 `kind='question'` **强制**要求 skill | 004 追加 `practice`；数学错题不再被迫谎报成「阅读」 |
| 16 | 抽卷时判分答案随 `draw` 一起下发，使 §12.3 的「答题视图剥答案」形同虚设 | `draw` 改用答题视图；网页端配套改 |
| 17 | 填空题若由客户端切段，判分口径就有了第二份实现（APK 里那份） | 交原始文本，切段与逐空比对全在服务端 `gradeQuestion` |
| 18 | 题库里「答案：略」的客观题 `answer=null`，端上无从判对错 | 引入 `gradable:false`：不计入 `correct/total`，App 侧转成自评口径（`short_*`） |

### 真机验证时发现的前端缺陷

`runSync()` 结束时刷新了统计缓存并写入 AsyncStorage，但**没有回推 React 状态**，
导致家长页停留在上一次登录时的旧数字（实测：库里 `streak=1`，界面显示 0）。
已加 `onStatsUpdate` 订阅修复，并重新打包验证。

### 已完成的验证手段（不是推断）

- 后端：在一个**独立初始化的 MySQL 8.4 实例**上跑通迁移、e2e、真实进程冒烟。
  该实例只绑回环、只建 `study_pad`，**未使用也未改动你已有的 `MySQL` 服务、`tomato_todo`、`sanlong`**。
- 一次曾在 `lower_case_table_names=0`（等同阿里云 Linux 大小写敏感）的实例上验证通过。
- 前端：`npx tsc --noEmit` 通过；`npx expo config --type introspect` 确认插件真的注入了
  `android:networkSecurityConfig` 与按 http 判定的 `usesCleartextTraffic`。
- 打包脚本：注入含密钥的假 `.env` 实测守卫会拦截；产物经解包复查不含 `.env`/`node_modules`/`uploads`。

---

## 12. 批量录题与抽卷（`sql/003_questions.sql`）

需求来自家长侧：手上一份 Excel/Word 的题集，要一次录进题库，孩子在 App 里做。
设计前已确认的边界（**这些是决策，不是待议项**）：

| 主题 | 结论 |
| --- | --- |
| 解析在哪一端 | **网页端解析**。浏览器用 exceljs / jszip+DOMParser 读文件，归一化成结构化 JSON 后 `POST /api/questions/import`。后端**不引入任何 xlsx/docx 依赖**，也不接 multipart |
| 为什么在前端 | Word 模板的结构全靠文字约定（`答案：` 后的解析可能跨 6 个段落、填空题的真实答案常写在解析里），后端解析出错只能整体重传；前端解析能让用户**当场看到并改** |
| 题库归属 | 独立 `questions` 表，**不复用** `study_errors`（后者是"某孩子做错的题"，带 `cause/mastered/review_count` 与 user 隔离，且 `question_kind` 只有 `choice/fill`，装不下多选/判断）。`study_errors.question_code` 是可空软链 |
| 课程维度 | `subjects` 表（不再是硬编码 ENUM），种子 math/chinese/english；`users.grade`(1-6) + `users.volume`(1上/2下) |
| 题型 | 模板原有 6 种去掉**不定项选择题**（按多选导入并给警告），存 `single/multi/judge/fill/essay`。判断题**不落选项**，存 `answer={"correct":bool}`，"对/错"由渲染端展开 |
| 模板列 | 原 9 列 + 可选 `章节/知识点/材料/听力原文` = 13 列，**按表头名匹配**（允许插列换序），旧模板继续可用 |
| 一个文件 | = 一个（课程, 年级, 册次）批次。混册要求分次导入 |
| 去重 | `dedup_hash = sha256(course|grade|volume|归一题干|归一答案)`，唯一键兜底；`skip` 或 `overwrite` 由调用方选 |
| 删除 | **软删** `status='archived'`；`paper_questions.question_id` 是 `ON DELETE RESTRICT`，进过卷的题物理删不掉 |
| 图片/公式 | 两份模板都是纯文本（0 图片 0 OMML 0 OLE，已逐字节核实）。本期只建 `question_files` 预留表，不接上传 UI |

### 12.1 表

- `subjects` — `code` PK / `label` / `sort_order` / `enabled`
- `questions` — `code`(业务编号，`math_4_1_0001`) / 归属三键 / `unit`/`knowledge`/`textbook` / `type` / `stem` / `options` JSON / `answer` JSON / `answer_raw` / `explanation` / `material` / `audio_script` / `sort_order` / `batch_id` / `source_row` / `dedup_hash` / `status`
- `import_batches` — 文件名、来源类型、作用域、`total_rows/inserted/updated/skipped/failed`
- `papers` / `paper_questions` — 卷与卷内有序题目；`rule` 存抽卷参数快照以便复现
- `question_files` — 预留（`file_id` 复用 `study_files`）

`answer` 的四种形态：`{"letters":["C"]}` / `{"letters":["A","B"]}` / `{"correct":true}` / `{"blanks":["3500","5"]}`；`essay` 为 `NULL`。原始文本始终留在 `answer_raw`，因为模板里"答案：略"是常态。

### 12.2 编号为什么不可改

`questions.code` 会被错题（`study_errors.question_code`）和将来的 App session `content_id` 引用。
改年级/册次等于换编号 → 断链。因此 PATCH 拒绝 `course/grade/volume`（返回 400 并给中文原因），
挪册只能"删了重录"。这是刻意的摩擦。

### 12.3 抽卷

`POST /api/papers/draw`：候选池（`status='active'`，可带 `unit`）→ 排除最近 `DRAW_NO_REPEAT_DAYS` 天出现过的题
→ 按 `DRAW_MIX`（单选 40% / 判断 20% / 填空 25% / 主观 15%，缺该型由其他型补位）分配
→ 用 **seed 而不是 Math.random** 洗牌（`papers.rule` 里存了 seed，同一天可复现）
→ 落 `papers` + `paper_questions`，编号 `math_4_1_p12`。

同日幂等：同一作用域当天已有 `active` 卷就直接返回（`reused:true`）；`redraw:true` 先把旧卷置 `void` 再抽。
可用题 < `DRAW_MIN_QUESTIONS` → 400「题库不足，请先录题」。排除窗口导致不够时**自动放宽窗口**，因为用户要的是有题做。

答题视图 `GET /api/papers/:code`（默认）**在服务端剥掉** `answer`/`answerRaw`/`explanation`/`audioScript`。
现网是明文 HTTP + 共享 `X-API-Key`（密钥会进 APK），客户端隐藏答案挡不住抓包，只能靠服务端不下发。

### 12.4 App 接入（已实现）

实现时与本页原方案有 **4 处偏离**，都是动手前确认过的决策，不是顺手改的：

| 原方案 | 实际做成 | 为什么 |
| --- | --- | --- |
| 「判分复用现成的 `QuestionFlow`」，端上按 `answerIndex`/`acceptable` 判 | **服务端判分**（新增 `submit`），App 只做整卷作答与结果展示 | `QuestionFlow` 判分要求答案在设备上，而 §12.3 刚刚论证过「答案不能下发」。端上判分与剥答案两件事不可能同时为真 |
| 数学 tab 读 `GET /api/papers/today` | 读 **`POST /api/papers/draw`** | 后端从来没有 `papers/today` 这条路由（实测 404）；`draw` 本身同日幂等，多调一次返回同一张卷，不需要再包一层 |
| 多选与多空填空「App 判不了 → 降级纸上做+自评」 | 多空填空题**由服务端判**（交原始文本，服务端切段逐空比）；多选仍不做（`mix.multi=0` 由 App 显式钉死） | 缺口本来只因端上 `answerIndex` 是单值；判分搬到服务端后多空不再是能力缺口 |
| 删掉写死的 56 道题并同步改 `WEEK_PLANS` / `generate-audio.mjs` | **内置语文/英语内容一行不动**，数学另起一套模型 | 语文/英语后续要重构成与数学同流程，现在拆它们等于返工。`chineseReadings[].questions=[]` 那个空态崩溃点也一并留给重构 |

已落地的部分：

- `src/config.ts` 运行期探测 `GET /subjects` 的 `math` + `GET /auth/me` 的册次，
  缓存进 `xiaobu:caps:v1`。DESIGN 早先提到的 `SERVER_SUPPORTS_MATH` 开关就是它——
  做成运行期而不是编译期常量，是因为服务地址本来就可在家长页改，
  写死进构建等于换后端要重打包。
- `src/api/client.ts` 加 `subjects / me / patchMe / drawPaper / paper / submitPaper`，
  返回一律过一次收敛映射（驱动可能缺字段）。
- `src/sync/outbox.ts` 加 `paperSubmit` 操作（同一张卷只保留最后一次作答），
  `src/sync/engine.ts` 判分成功后广播结果 —— 于是**交卷完全复用既有的重放/退避/离线策略**，
  不必为数学再造一套"交卷重试"。
- `src/screens/Math.tsx`：底栏新增「数学」tab（`今天 · 数学 · 语文 · 英语 · 错题本 · 家长`），
  整卷作答 → 交卷 → 结果页（逐题对错 + 正确答案 + 解析）→ 再练一遍（不记录）。
- 记录与错题：session 记 `subject:'math'`、`skill:'quiz'`、`contentId=paper.code`；
  做错的题按现有形态回填进错题本（`skill='practice'`、带 `questionCode` 与可比对的答案），
  所以错题本的重做、连对 2 次掌握、`review:<id>` 发分这条链路一行没改。
- 家长页「云端同步」区里加：年级册次选择器（`PATCH /auth/me`）与「重新抽今日数学卷」（二次确认）。

**本期刻意不做**：数学不进 `WEEK_PLANS`、不给积分、不计学习天数。
`+10` 只由 `study_task_done` 行触发，而数学不产生该行，所以做完一张卷在家长看板上
只体现为「小测正确率」多了一个样本（`skill='quiz'` 口径），`daysStudied`/`streak` 不受影响。
将来把数学正式排进计划时，要同时改 `WEEK_PLANS` 的 `target` 与全勤判定。

验收：`scripts/verify-paper-chain.mjs`（在 App 仓库）用 App 的同一串请求跑完整链路，
19 项断言全过；`paper_submissions` / `study_sessions` / `study_errors(math)` 落行已核对，
积分账本确认未被交卷改动。



