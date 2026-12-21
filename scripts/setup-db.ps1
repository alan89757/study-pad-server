#requires -Version 5.1
<#
  一次性建库建号脚本（本机开发用）。
  - root 密码只在内存中使用，通过临时 defaults-file 传给 mysql.exe：
    不出现在命令行进程参数里、不落盘、不打印。
  - 应用账号密码与 API_KEY 随机生成，直接写入项目 .env。
  - 只创建 study_pad 相关对象，不触碰同实例的 tomato_todo / sanlong。
  执行：PowerShell 即可（需能连上本机 3306）。可选参数 -MysqlPath。
#>
param(
  [string]$MysqlPath
)
$ErrorActionPreference = 'Stop'

$root    = Split-Path -Parent $PSScriptRoot
$sqlFile = Join-Path $PSScriptRoot 'setup-db.sql'
$envFile = Join-Path $root '.env'

# 1) 定位 mysql.exe（本机不在 PATH 上）
if ($MysqlPath) {
  $mysql = $MysqlPath
} else {
  $candidates = @(
    'C:\Program Files\MySQL\MySQL Server 8.4\bin\mysql.exe',
    'C:\Program Files\MySQL\mysql-8.4.11-winx64\bin\mysql.exe'
  )
  $mysql = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $mysql) { $mysql = (Get-Command mysql.exe -ErrorAction SilentlyContinue).Source }
}
if (-not $mysql -or -not (Test-Path $mysql)) { throw '找不到 mysql.exe，请用 -MysqlPath 指定完整路径。' }
"mysql.exe: $mysql"

# 2) 确认服务在跑（当前是 Manual 启动类型）
$svc = Get-Service -Name MySQL -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -ne 'Running') {
  "MySQL 服务未运行，正在启动…"
  Start-Service -Name MySQL
  Start-Sleep -Seconds 3
}

# 3) 读 root 密码（不回显）
$secure  = Read-Host '请输入 MySQL root 密码' -AsSecureString
$ptr     = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($secure)
$rootPwd = [Runtime.InteropServices.Marshal]::PtrToStringUni($ptr)
[Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)

# 4) 生成随机密钥
function New-Hex([int]$bytes) {
  $buf = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buf)
  -join ($buf | ForEach-Object { $_.ToString('x2') })
}
$appPwd = New-Hex 32
$apiKey = New-Hex 48

# 5) 执行建库 SQL（临时 defaults-file，用完即删）
$tmpCnf = Join-Path $env:TEMP ("sp_cn_"  + [guid]::NewGuid().ToString('N') + '.cnf')
$tmpSql = Join-Path $env:TEMP ("sp_sql_" + [guid]::NewGuid().ToString('N') + '.sql')
try {
  @(
    '[client]'
    'user=root'
    "password=`"$rootPwd`""
    'host=127.0.0.1'
    'port=3306'
  ) -join "`n" | Set-Content -Path $tmpCnf -Encoding ascii

  (Get-Content -Path $sqlFile -Raw).Replace('__APP_PASSWORD__', $appPwd) |
    Set-Content -Path $tmpSql -Encoding utf8

  # mysql 客户端会解析 source 路径里的反斜杠（C:\Users\... 会被当成 \`、\U 等命令），
  # 必须转成正斜杠，否则首次执行就报 "Unknown command"。
  $fwdSql = $tmpSql -replace '\\', '/'
  & $mysql "--defaults-extra-file=$tmpCnf" '--default-character-set=utf8mb4' '-e' "source $fwdSql"
  if ($LASTEXITCODE -ne 0) { throw "建库失败，退出码 $LASTEXITCODE" }
}
finally {
  Remove-Item -Path $tmpCnf, $tmpSql -Force -ErrorAction SilentlyContinue
  $rootPwd = $null
}

# 6) 写 .env：保留已有条目，只覆盖/追加下列键
$desired = [ordered]@{
  NODE_ENV     = 'development'
  HOST         = '0.0.0.0'
  PORT         = '3001'
  DB_HOST      = '127.0.0.1'
  DB_PORT      = '3306'
  DB_USER      = 'study_pad_app'
  DB_PASSWORD  = $appPwd
  DB_NAME      = 'study_pad'
  API_KEY      = $apiKey
  CORS_ORIGINS = 'http://localhost:8081'
  UPLOAD_DIR   = (Join-Path $root 'uploads')
  ADMIN_USERNAME = ''
  ADMIN_PASSWORD = ''
}

$lines = @()
if (Test-Path $envFile) { $lines = @(Get-Content -Path $envFile) }
$seen = @{}
foreach ($name in $desired.Keys) {
  $idx = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match "^\s*$([regex]::Escape($name))\s*=") { $idx = $i; break }
  }
  if ($idx -ge 0) { $lines[$idx] = "$name=$($desired[$name])" }
  else           { $lines += "$name=$($desired[$name])" }
  $seen[$name] = $true
}
Set-Content -Path $envFile -Value $lines -Encoding utf8

""
"完成。"
"  数据库  : study_pad（独立库，未触碰 tomato_todo / sanlong）"
"  应用账号: study_pad_app@127.0.0.1（含 study\_test_% 测试库权限）"
"  密码    : 已随机生成并写入 .env（未打印）"
"  API_KEY : 已随机生成并写入 .env（未打印）"
""
"还需你在 .env 里手工填两项（故意不给弱默认值）："
"  ADMIN_USERNAME=..."
"  ADMIN_PASSWORD=...      # 生产环境为 123456 会被拒绝启动"
""
"下一步："
"  pnpm install"
"  pnpm db:migrate"
"  pnpm start:dev     # http://localhost:3001/api/health"
