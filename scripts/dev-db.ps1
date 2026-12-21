#requires -Version 5.1
<#
  起一个**隔离的开发用 MySQL 实例**：不需要你现有 MySQL 的 root 密码，
  也不读写它的数据目录。适合不想交出 root、或本机 MySQL 不可用的情况。

  原理：复用已安装的 mysqld 程序文件，在独立目录里 --initialize 一个新实例，
  监听另一个端口，只建 study_pad。

  .\scripts\dev-db.ps1          # 首次初始化 + 启动 + 建库建号 + 写 .env.dev + 迁移
  .\scripts\dev-db.ps1 -Stop    # 停掉该临时实例（只杀命令行匹配本目录的进程）
#>
param(
  [switch]$Stop,
  [int]$Port = 3307,
  [string]$BaseDir = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$bin = @(
  'C:\Program Files\MySQL\MySQL Server 8.4\bin',
  'C:\Program Files\MySQL\mysql-8.4.11-winx64\bin'
) | Where-Object { Test-Path (Join-Path $_ 'mysqld.exe') } | Select-Object -First 1
if (-not $bin) {
  $found = (Get-Command mysqld.exe -ErrorAction SilentlyContinue).Source
  if ($found) { $bin = Split-Path -Parent $found }
}
if (-not $bin) { throw '找不到 mysqld.exe。请安装 MySQL 8.4，或改用 pnpm db:setup 走你已有的实例。' }
$mysqld = Join-Path $bin 'mysqld.exe'
$mysql  = Join-Path $bin 'mysql.exe'

if (-not $BaseDir) { $BaseDir = Join-Path $root '.devdb' }

# 只处理命令行里带有本临时目录的进程，绝不触碰你的 MySQL 服务
$mine = Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" |
  Where-Object { $_.CommandLine -like "*$BaseDir*" }

if ($Stop) {
  if (-not $mine) { '没有发现该临时实例在运行。'; return }
  foreach ($p in $mine) { Stop-Process -Id $p.ProcessId -Force }
  '已停止 mysqld PID: ' + (($mine | ForEach-Object { $_.ProcessId }) -join ', ')
  '只停止了命令行匹配本临时目录的进程，未触碰你的 MySQL 服务。'
  return
}

foreach ($p in $mine) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
if ($mine) { Start-Sleep -Seconds 3 }

New-Item -ItemType Directory -Force -Path "$BaseDir\data", "$BaseDir\run", "$BaseDir\log" | Out-Null

# 尝试开启目录大小写敏感：成功后 lower_case_table_names=0，
# 行为等同阿里云 Linux 上的 RDS，能提前暴露表名大小写混用的问题。
$lctn = '1'
try {
  fsutil file setCaseSensitiveInfo "$BaseDir\data" enable | Out-Null
  if (((fsutil file queryCaseSensitiveInfo "$BaseDir\data") -join ' ') -match 'enabled') { $lctn = '0' }
} catch { }

$appPwd = ''
$apiKey = ''
$existing = Join-Path $root '.env.dev'
if (Test-Path $existing) {
  # 复用上次生成的密钥：否则重跑本脚本会让此前 Copy-Item .env.dev .env 得到的
  # .env 变成旧密码，出现"没改任何东西却突然连不上"的怪事。
  foreach ($line in Get-Content $existing) {
    if ($line -match '^DB_PASSWORD=(.+)$' -and -not $appPwd) { $appPwd = $Matches[1] }
    if ($line -match '^API_KEY=(.+)$' -and -not $apiKey) { $apiKey = $Matches[1] }
  }
  if ($appPwd) { '沿用 .env.dev 中已有的 DB_PASSWORD' }
}
if (-not $appPwd) { $appPwd = -join ((48..57) + (97..122) | Get-Random -Count 28 | ForEach-Object { [char]$_ }) }
if (-not $apiKey) { $apiKey = -join ((48..57) + (97..102) | Get-Random -Count 48 | ForEach-Object { [char]$_ }) }


# 先算好正斜杠路径，避免在 here-string 里写嵌套子表达式
$fwdBase = $BaseDir -replace '\\', '/'
$fwdBin  = $bin -replace '\\', '/'
$ini = @"
[mysqld]
port=$Port
# 只绑回环：这个实例的 root 是空密码，不能依赖授权表兜底
bind-address=127.0.0.1
basedir="$fwdBin"
datadir="$fwdBase/data"
log-error="$fwdBase/log/mysqld.log"
pid-file="$fwdBase/run/mysqld.pid"
loose_mysqlx_port=$($Port + 400)
loose_mysqlx_bind_address=127.0.0.1
secure-file-priv=""
lower_case_table_names=$lctn
character-set-server=utf8mb4
collation-server=utf8mb4_0900_ai_ci
default-time-zone=+00:00
max_connections=40

[client]
port=$Port
default-character-set=utf8mb4
"@
Set-Content "$BaseDir\my.cnf" -Value $ini -Encoding ascii

if (-not (Test-Path "$BaseDir\data\mysql")) {
  '首次运行：初始化独立数据目录 ...'
  & $mysqld "--defaults-file=$BaseDir\my.cnf" --initialize-insecure
  if ($LASTEXITCODE -ne 0) {
    Get-Content "$BaseDir\log\mysqld.log" -Tail 10
    throw '初始化失败。若报 lower_case_table_names 相关错误，说明该卷不支持大小写敏感。'
  }
}

'启动临时实例 ...'
Start-Process -FilePath $mysqld -ArgumentList "--defaults-file=$BaseDir\my.cnf" -WindowStyle Hidden
$ready = $false
foreach ($i in 1..60) {
  Start-Sleep -Milliseconds 500
  & $mysql -u root --host=127.0.0.1 --port=$Port -e 'SELECT 1' 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { $ready = $true; break }
}
if (-not $ready) {
  Get-Content "$BaseDir\log\mysqld.log" -Tail 15
  throw "临时实例未能在 30 秒内就绪（端口 $Port）"
}

# 单引号 here-string：反引号与反斜杠都按字面处理，不会被 PowerShell 吃掉
# 两个主机都要建：绑到 127.0.0.1 时 MySQL 常把它反解成 localhost，
# 只建其中一个会出现"命令行能连、应用连不上"（实测踩过）。
$sqlTemplate = @'
CREATE DATABASE IF NOT EXISTS study_pad CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER IF NOT EXISTS 'study_pad_app'@'127.0.0.1' IDENTIFIED BY '__APP_PWD__';
CREATE USER IF NOT EXISTS 'study_pad_app'@'localhost' IDENTIFIED BY '__APP_PWD__';
-- 必须再 ALTER：本脚本每次运行都会新生成随机密码，
-- 而 CREATE USER IF NOT EXISTS 不会改已存在用户的密码，
-- 少了这两行就会出现"库里旧密码、.env.dev 新密码"的重跑即断连。
ALTER USER 'study_pad_app'@'127.0.0.1' IDENTIFIED BY '__APP_PWD__';
ALTER USER 'study_pad_app'@'localhost' IDENTIFIED BY '__APP_PWD__';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP
  ON study_pad.* TO 'study_pad_app'@'127.0.0.1';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP
  ON study_pad.* TO 'study_pad_app'@'localhost';
GRANT ALL PRIVILEGES ON `study\_test\_%`.* TO 'study_pad_app'@'127.0.0.1';
GRANT ALL PRIVILEGES ON `study\_test\_%`.* TO 'study_pad_app'@'localhost';
FLUSH PRIVILEGES;
'@
$sqlFile = "$BaseDir\grant.sql"
$sqlTemplate.Replace('__APP_PWD__', $appPwd) | Set-Content $sqlFile -Encoding ascii
# mysql 客户端会解析 source 路径里的反斜杠，必须用正斜杠
& $mysql -u root --host=127.0.0.1 --port=$Port -e ('source ' + ($sqlFile -replace '\\','/')) 2>&1 |
  Select-String -NotMatch 'Warning'
if ($LASTEXITCODE -ne 0) { throw '建库建号失败' }

@(
  'NODE_ENV=development'
  'HOST=0.0.0.0'
  'PORT=3001'
  'DB_HOST=127.0.0.1'
  "DB_PORT=$Port"
  'DB_USER=study_pad_app'
  "DB_PASSWORD=$appPwd"
  'DB_NAME=study_pad'
  'DB_SSL=preferred'
  "API_KEY=$apiKey"
  'ADMIN_USERNAME=papa'
  'ADMIN_PASSWORD=change-me-123'
  'CORS_ORIGINS=http://localhost:8081'
  "UPLOAD_DIR=$fwdBase/uploads"
) | Set-Content (Join-Path $root '.env.dev') -Encoding utf8

Set-Location $root
$env:DB_HOST='127.0.0.1'
$env:DB_PORT="$Port"
$env:DB_USER='study_pad_app'
$env:DB_PASSWORD=$appPwd
$env:DB_NAME='study_pad'
node scripts/migrate.mjs
if ($LASTEXITCODE -ne 0) { throw '迁移失败' }

''
'临时实例已就绪'
"  端口     : $Port  (lower_case_table_names=$lctn)"
"  数据目录 : $BaseDir  （已在 .gitignore 内，删掉即彻底清除）"
'  连接配置 : .env.dev （含随机 DB_PASSWORD 与 API_KEY）'
''
'用它启动与测试：'
'  Copy-Item .env.dev .env     # 应用与脚本都从 .env 读配置'
'  pnpm start:dev              # http://localhost:3001/api/docs'
'  pnpm test:e2e'
''
'用完停掉这个临时实例：  .\scripts\dev-db.ps1 -Stop'
'彻底清除：             再删掉 .devdb 目录与 .env.dev 即可'
