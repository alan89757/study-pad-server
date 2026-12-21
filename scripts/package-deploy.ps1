#requires -Version 5.1
<#
  生成可上传到 ECS 的部署包（tar.gz）。
  只带运行所需内容：dist / sql / scripts / 配置清单 / 文档。
  绝不打包：.env（密钥）、node_modules（跨操作系统不可复用）、uploads（照片）、.git。
  产物：artifacts/study-pad-deploy-<UTC时间戳>.tar.gz
#>
param(
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$include = @(
  'dist',
  'sql',
  'scripts',
  'ecosystem.config.cjs',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.env.example',
  'README.md',
  'DESIGN.md',
  'DEPLOY.md'
)

if (-not $SkipBuild) {
  '构建 dist ...'
  pnpm build
  if ($LASTEXITCODE -ne 0) { throw '构建失败，未生成分发包。' }
}
if (-not (Test-Path (Join-Path $root 'dist/main.js'))) {
  throw '缺少 dist/main.js，先跑 pnpm build（或去掉 -SkipBuild）。'
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
$stageName = 'study-pad-server'
$stage = Join-Path $env:TEMP ("sp_deploy_$stamp/$stageName")
New-Item -ItemType Directory -Force -Path $stage | Out-Null

foreach ($item in $include) {
  $from = Join-Path $root $item
  if (-not (Test-Path $from)) { throw "缺少 $item，包内容不完整。" }
  Copy-Item -Path $from -Destination $stage -Recurse -Force
}

# 迁移脚本在 Windows 上是 CRLF，Linux 端 shell 读它没问题，但保险起见统一 LF。
foreach ($mjs in Get-ChildItem -Path (Join-Path $stage 'scripts') -Filter '*.mjs') {
  $text = [IO.File]::ReadAllText($mjs.FullName)
  [IO.File]::WriteAllText($mjs.FullName, ($text -replace "`r`n", "`n"), [Text.UTF8Encoding]::new($false))
}

# 交付前自检：包里不能有任何凭据或照片。
$forbidden = @(
  (Join-Path $stage '.env'),
  (Join-Path $stage 'node_modules'),
  (Join-Path $stage 'uploads'),
  (Join-Path $stage 'test')
)
foreach ($bad in $forbidden) {
  if (Test-Path $bad) { throw "安全检查失败：包里出现了 $bad" }
}
$leaks = Get-ChildItem -Path $stage -Recurse -File |
  Select-String -Pattern '^\s*DB_PASSWORD=\S|^\s*API_KEY=\S|^\s*ADMIN_PASSWORD=\S' -List -ErrorAction SilentlyContinue
if ($leaks) {
  throw ('安全检查失败：以下文件含有真实密钥取值：' + (($leaks | ForEach-Object { $_.Path }) -join ', '))
}

$outDir = Join-Path $root 'artifacts'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$archive = Join-Path $outDir "study-pad-deploy-$stamp.tar.gz"
tar -czf $archive -C (Split-Path -Parent $stage) $stageName
if ($LASTEXITCODE -ne 0) { throw 'tar 打包失败。' }

$size = [math]::Round((Get-Item $archive).Length / 1kb, 1)
"已生成：$archive（$size KB）"
"上传后在 ECS 执行："
"  tar -xzf study-pad-deploy-$stamp.tar.gz -C /opt --overwrite"
"  cd /opt/study-pad-server && pnpm install --frozen-lockfile --prod"
"  pnpm db:migrate && pm2 startOrRestart ecosystem.config.cjs --update-env"
