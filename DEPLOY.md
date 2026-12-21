# 阿里云部署（ECS 复用，端口 3001）

与 `tomato-server` 同一台 ECS（`116.62.128.29`，华东1 杭州），**互不干扰**：新进程、新端口、新库、新账号。
登录方式沿用你现有习惯：阿里云控制台 → ECS → **Workbench 网页终端**（本机 `~/.ssh/known_hosts` 里没有这台机，说明从没从这里 SSH 过）。

---

## 0. 先探测环境（结果决定下面用哪套命令）

在 Workbench 里执行，把输出记下来：

```bash
node -v; npm -v; pnpm -v; git --version; pm2 -v; df -h / | tail -1
echo "本机 mysql:"; mysql -u root -p -e "SELECT VERSION();" 2>/dev/null || echo "ECS 上没有 mysql 客户端 → 用的是 RDS"
```

待填：<需要你把上面输出贴给我>

影响两点：

- **没有 `git`** → 走第 4 节的 zip 兜底方案。
- **`node -v` < 22** → 先装 Node 22 LTS，NestJS 12 + TS 6 起不来。
- **`df -h /` 剩余空间** → 决定 `MAX_PHOTO_BYTES` / `TOTAL_PHOTO_BYTES` 的取值（默认单张 8 MB、总量 1.5 GB）。

---

## 1. 一次性准备（只做一次）

GitHub 上已建空仓库 `alan89757/study-pad-server`（SSH，你本机 key 已配好走 443）。

```bash
# ECS 上
cd /opt
git clone git@github.com:alan89757/study-pad-server.git study-pad-server
cd study-pad-server
pnpm install --frozen-lockfile
```

> GitHub 私有仓库需要 ECS 上有部署用的 SSH key 或改用 HTTPS + PAT。
> 最省事：GitHub 仓库 → Settings → Deploy keys → Add，公钥同时在 ECS 上生成：
> `ssh-keygen -t ed25519 -f ~/.ssh/study_pad_deploy -N "" && cat ~/.ssh/study_pad_deploy.pub`
> 然后在 `/opt/.gitconfig` 不用配，只对该仓库指定：
> `git config core.sshCommand "ssh -i ~/.ssh/study_pad_deploy -F /dev/null"`

### 1.1 建库建号（ECS 上的 MySQL）

```bash
mysql -u root -p <<'SQL'
CREATE DATABASE IF NOT EXISTS study_pad CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
-- 两个主机都建：127.0.0.1 是否被反解成 localhost 取决于命名解析，
-- 只建一个容易出现"命令行能连、应用连不上"的怪现象。
CREATE USER IF NOT EXISTS 'study_pad_app'@'localhost' IDENTIFIED BY '在这里填一个随机长密码';
CREATE USER IF NOT EXISTS 'study_pad_app'@'127.0.0.1' IDENTIFIED BY '与上面同一个密码';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP
  ON study_pad.* TO 'study_pad_app'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP
  ON study_pad.* TO 'study_pad_app'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL
```

> ECS 上**不需要** `study\_test\_%` 那条授权——e2e 只在本机跑，不上生产。

> **MySQL 8.4 认证**：默认插件 `caching_sha2_password` 在非 TLS 下需要索取 RSA 公钥，
> mysql2 默认拒绝，且服务端认证缓存会在 MySQL 重启后清空。因此 `.env` 里保持
> `DB_SSL=preferred`（默认值）即可；若用云 RDS，建议 `DB_SSL=required` 并配 `DB_SSL_CA`。

> **不要用 ORM 的 schema sync**。Linux 侧表名**大小写敏感**（`lower_case_table_names=0`），
> 本项目标识符已统一小写；e2e 正是在一个 `lower_case_table_names=0` 的实例上验证通过的。

### 1.2 生产环境变量

```bash
cp .env.example .env
openssl rand -hex 48        # 作为 API_KEY
openssl rand -hex 24        # 作为 DB_PASSWORD（与上面建号一致）
vi .env
```

`.env` 必填项与生产约束（`src/config.ts` 会硬校验，不满足直接拒绝启动）：

| 键 | 生产值 | 校验 |
| --- | --- | --- |
| `NODE_ENV` | `production` | — |
| `PORT` | `3001` | 别和 tomato 的 3000 撞 |
| `DB_HOST` | `127.0.0.1` | 自建 MySQL；若用 RDS 改成内网地址 |
| `DB_NAME` / `DB_USER` | `study_pad` / `study_pad_app` | 库名只允许 `[a-zA-Z0-9_]` |
| `DB_SSL` | `preferred`（默认）或 `required` | 8.4 的 `caching_sha2_password` 必须走 TLS；`required` 需配 `DB_SSL_CA` |
| `DB_PASSWORD` | 随机值 | 非空 |
| `API_KEY` | `openssl rand -hex 48` | **≥ 32 字符**，否则启动失败 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 你的家长账号 | **必填**，密码为 `123456` 会被拒绝启动 |
| `UPLOAD_DIR` | `/opt/study-pad-uploads` | 必须是**绝对路径**；目录在**项目之外**，重新部署不会覆盖 |
| `CORS_ORIGINS` | 留空或填实际 Web 来源 | 原生 App 不依赖浏览器 CORS |

```bash
mkdir -p /opt/study-pad-uploads && chmod 750 /opt/study-pad-uploads
```

---

## 2. 建安全组规则

阿里云控制台 → ECS → 本实例 → 安全组 → 入方向添加：

- **TCP 3001**，源 `0.0.0.0/0`（和 tomato 的 3000 同样放行方式）。
- **确认 3306 仍然不对公网开放**（tomato 现网实测 3306 不通，这是对的，保持）。

---

## 3. 日常发布（改了代码之后）

顺序不能颠倒——**先迁移、再重启**，避免新代码碰到旧表结构：

```bash
cd /opt/study-pad-server
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
pnpm db:migrate          # 幂等：按文件名顺序发现 sql/*.sql，已应用的跳过，改动旧文件会被校验和拦住
pm2 startOrRestart ecosystem.config.cjs --update-env
pm2 save
```

首次启动用：

```bash
pm2 start dist/main.js --name study-pad-server --update-env
pm2 save
```

> `tomato-server` 的进程名不动，两个服务在同一台机上并存。

## 4. zip 兜底（ECS 上没有 git 时）

本机已实现 `pnpm deploy:package`（即 `scripts/package-deploy.ps1`）：构建后只打包
`dist`、`sql`、`scripts`、`package.json`、`pnpm-lock.yaml`、`ecosystem.config.cjs`、文档与 `.env.example`，
输出到 `artifacts/study-pad-deploy-<UTC时间戳>.tar.gz`。

脚本采用**白名单打包**（默认什么都不带），并在出包前自检：包里出现 `.env`、`node_modules`、
`uploads`、`test` 或任何含真实密钥取值的文件即直接失败退出。该守卫已用注入假密钥的方式验证过会触发。

```powershell
pnpm build
pnpm deploy:package
# 用 Workbench 的文件上传把 tar.gz 传到 /opt
```

```bash
# ECS 上
tar -xzf study-pad-deploy-<时间戳>.tar.gz -C /opt --overwrite
cd /opt/study-pad-server
pnpm install --frozen-lockfile
pnpm db:migrate
pm2 startOrRestart ecosystem.config.cjs --update-env
```

> `ecosystem.config.cjs` 已在仓库里：进程名 `study-pad-server`、fork 单实例、
> `max_memory_restart: 320M`、日志落在项目内 `logs/`（记得一并 gitignore）。

---

## 5. 验收

```bash
curl -s http://127.0.0.1:3001/api/health                       # 未带 key 应 401（说明守卫生效）
curl -s -H "X-API-Key: $API_KEY" http://127.0.0.1:3001/api/health
# 期望 {"status":"ok","database":"up"}
```

外网（在你本机跑，不走服务器）：

```powershell
Invoke-WebRequest -Uri 'http://116.62.128.29:3001/api/health' -Headers @{ 'X-API-Key' = '<API_KEY>' }
```

再从 ECS 之外确认没有把数据库裸露公网：

```powershell
Test-NetConnection 116.62.128.29 -Port 3306    # 必须 False
```

只读冒烟（不改数据）：

```bash
API_URL=http://127.0.0.1:3001/api API_KEY=<密钥> node scripts/smoke.mjs
```

## 6. 回滚

```bash
git -C /opt/study-pad-server log --oneline -5
git -C /opt/study-pad-server reset --hard <上一个可用 commit>
pnpm build && pm2 restart study-pad-server
```

迁移是**只增不改**的（新增编号 SQL 文件，不改已应用的），所以回滚代码不会让库结构错乱。
真需要回结构时：`mysqldump` 备份后手工 `DROP TABLE`，再由重跑 `pnpm db:migrate` 恢复。

## 7. 备份（必须自己安排，代码不管这块）

- **数据库**：`mysqldump --single-transaction --routines study_pad | gzip > /backup/study_pad-$(date +%F).sql.gz`，建议 cron 每天一次，留 7 天。
- **照片**：`/opt/study-pad-uploads` **不在数据库备份里**，必须靠 **ECS 磁盘快照**或额外 rsync 覆盖。
- 提醒：`study_pad` 库若和 tomato 的库在同一个 MySQL 实例里，**整个实例的快照会连带备份到别的库**——这既是备份便利，也是隐私边界，自己清楚。

## 8. 已知取舍与待办

1. **明文 HTTP**。与现网 tomato 一致，先跑通；将来上域名 + ICP 备案 + nginx + 免费证书后，只改 `EXPO_PUBLIC_API_URL` 与前端明文例外主机白名单即可，代码不用动。
2. **`X-API-Key` 会进 APK**。单家庭自用可接受，它不是多用户安全边界；真正的数据隔离靠 `user_id` + Bearer 会话。
3. 录音**不上传**，留在设备本地。
4. 独立网页家长看板**不在本期范围**（接口已可按 `user_id` 读，将来直接复用）。
