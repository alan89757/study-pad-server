# Study Pad Server

小步学习（`E:\project\study-pad`）的后端服务：**NestJS 12 + MySQL 8.4**，把 App 的学习操作入库，供换设备恢复与家长看板读取。

设计与决策全部在 [DESIGN.md](DESIGN.md)，云端上线手顺在 [DEPLOY.md](DEPLOY.md)。

## 本机环境

- Node.js 22+（本机 v26.15.0 已验证）、pnpm 12.30.1。
- 复用本机已有的 MySQL 8.4 Windows 服务 `MySQL`，端口 3306。
  本服务只使用独立的 `study_pad` 库与 `study_pad_app` 账号，**不触碰同实例中的 `tomato_todo` / `sanlong`**。
- 依赖不含原生二进制，Windows / Linux 都能直接构建。

## 启动

### A. 用你本机已有的 MySQL（默认路径）

```powershell
pnpm install
pnpm db:setup      # 逐条建库建号授权，root 密码不回显、不落盘、不打印
# 再往 .env 填 ADMIN_USERNAME / ADMIN_PASSWORD（留空则不会创建任何登录账号）
pnpm start:dev     # 脚本末尾会自动跑迁移并验证应用账号连通
```

`scripts/setup-db.mjs` 是**重跑安全**的：

- 每次都会 `ALTER USER` 对齐数据库侧密码，并同步写回 `.env` 的 `DB_*`；
- 但**不会覆盖**你已填的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` / `API_KEY`（只在为空时填入）。

它建的是 `study_pad_app`（最小权限，两个 host 各一份）而不是 root，并额外授予
`` `study\_test\_%` `` 建库权限——**因此跑 e2e 也不需要 root**。

> 早期版本是 PowerShell + `mysql.exe source`，实测在非交互 stdin 下会阻塞、且对
> 引号/编码极敏感，已整体换成 Node + mysql2（与生产同一驱动）。

### B. 完全隔离的临时实例（不想动本机 MySQL 时）

```powershell
pnpm db:dev                # 在 .devdb 下初始化独立实例，默认端口 3307
Copy-Item .env.dev .env    # 注意：这会把 DB_PORT 改成 3307
pnpm start:dev
pnpm db:dev:stop           # 用完停掉；再删 .devdb 与 .env.dev 即彻底清除
```

> ⚠️ 走过 B 之后若改回 A，**记得把 `.env` 的 `DB_PORT` 改回 3306**——否则服务会连一个
> 已经不存在的 3307 实例（报 `ECONNREFUSED`，是本机最常踩的一次坑）。

- 健康检查：<http://localhost:3001/api/health>
- 接口文档：<http://localhost:3001/api/docs>（OpenAPI JSON：`/api/docs-json`）

### MySQL 8.4 的连接加密

MySQL 8.4 默认认证插件是 `caching_sha2_password`：非 TLS 连接的首次认证要向服务端索取 RSA 公钥，
而 mysql2 默认拒绝。服务端认证缓存会在 MySQL 重启后清空，所以**不能靠"先手动连一次"糊过去**。
本项目用 `DB_SSL` 控制：

| `DB_SSL` | 行为 | 适用 |
| --- | --- | --- |
| `preferred`（默认） | 走 TLS，但不校验自签证书 | 本机、同机 ECS 自建 MySQL |
| `required` | 走 TLS 并校验证书，需配 `DB_SSL_CA=/path/ApsaraDB-CA-Chain.pem` | 云上 RDS（推荐） |
| `disabled` | 不加密，改开 `allowPublicKeyRetrieval` | 仅排障，不建议生产 |

## 验证

```powershell
pnpm typecheck
pnpm lint
pnpm test        # 纯函数与载荷：日期口径、积分幂等键、快照拒收账本字段
pnpm test:e2e    # 真实 MySQL：随机临时库 study_test_*，跑完自动 DROP
pnpm smoke       # 对已运行实例做只读冒烟
```

当前状态：单元 25 + 端到端 29 全绿，lint 0 错，`pnpm smoke` 对真实运行实例 11 项全通过。

e2e 覆盖：鉴权与跨账号隔离、ETag/428/409 并发、快照重复上行不重复计分、**GET→PUT 往返自洽**、
每日全勤只发一次、错题重做 `+5/+10` 幂等与删除回收、**回收致负余额返回 400**、
照片真实类型嗅探与鉴权下载、统计字段齐备、进程重启持久化、迁移重跑安全、
**整轮测试服务端零 500**。

## 数据边界

- **题库入库，课文正文暂留 App**：题目由批量录题网页（`E:\project\study-pad-web`）解析 Excel/Word/Markdown 后写进
  `questions`；课文正文、口语与习作题干仍内置在 App 的 `src/content.ts`，随 APK 版本走。
- **入库的是操作结果 + 题库**：打卡、练习记录、错题（含照片）、奖励与兑换、设置，以及题目与卷。
- **积分是服务端账本**：`study_point_events` 为唯一事实源，`study_state.points` 只是物化余额。
  快照写入若带 `points` / `bonusDates` / `sessions` / `errors` / `redemptions` 一律 400。
- **录音不上传**，留在设备本地。

## 表

| 表 | 内容 |
| --- | --- |
| `users` / `auth_sessions` | 家长账号与 7 天会话（token 只存 SHA-256 摘要） |
| `study_state` | 低频状态 + `revision`（ETag）+ 物化 `points` |
| `study_task_done` | `progress` 的 `date → taskKey` 拍平行 |
| `study_bonus_days` | 每日全勤 +20 的去重记录 |
| `study_sessions` | 每次练习的正确率明细 |
| `study_errors` | 错题本（`photo` / `question` 两类） |
| `study_error_reviews` | 每次重做，客户端 id 作幂等键 |
| `study_files` | 照片元数据，字节在 `UPLOAD_DIR` |
| `study_rewards` / `study_redemptions` | 奖励清单与兑换 |
| `study_point_events` | 积分流水（唯一事实源） |
| `subjects` | 课程字典（数学/语文/英语），科目从此表取而非硬编码枚举 |
| `questions` | 题库。业务编号 `math_4_1_0001` = 数学·四年级·上册·第 1 题；`content_hash` 唯一键去重 |
| `import_batches` | 一次上传 = 一个批次，可整批撤销 |
| `papers` / `paper_questions` | 抽出来的卷与卷内有序题目；`rule` 存抽卷参数与 seed |
| `question_files` | 题目图片预留表（本期不接上传） |

## 目录

`src/auth` 账号与会话，`src/study` 快照/明细/统计/载荷，`src/question` 题库与抽卷，
`src/database` MySQL 池，`src/common` 守卫、错误与响应头，`scripts` 建库、迁移、冒烟，
`sql` 编号迁移，`test` 单元与端到端。

## 已知取舍

- 与现网 tomato 一致，当前为**公网明文 HTTP**（仅 IP:端口）。口令与照片因此可被同网段观测；
  上域名 + ICP 备案 + HTTPS 只需改配置与 `EXPO_PUBLIC_API_URL`，代码无需改动。
- `X-API-Key` 会进 APK，它只是扫描降噪，不是多用户安全边界；真正的隔离靠 `user_id` + Bearer 会话。
- 本期不做独立网页看板，看板仍在 App 内的「家长」页，只是改为读服务端统计。
