#Requires -Version 7.2
[CmdletBinding()]
param(
    [switch]$Publish,
    [ValidatePattern('^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$')]
    [string]$PagesProject = 'swords',
    [string]$AccountId = $env:CLOUDFLARE_ACCOUNT_ID,
    [string]$SecretsFile = (Join-Path $PSScriptRoot '.dev-secrets.json')
)

$ErrorActionPreference = 'Stop'
$workerName = 'swords-api'
$databaseName = 'swords-db'
$bucketName = 'swords-files'
$wrangler = 'wrangler@4.168.0'
$productionBranch = 'main'

function Invoke-ReleaseCli {
    param([string[]]$Arguments)
    & pnpm @Arguments
    if ($LASTEXITCODE -ne 0) { throw "pnpm $($Arguments[0]) 失败，退出码 $LASTEXITCODE。" }
}

function Invoke-CloudflareApi {
    param([string]$Method, [string]$Path, [object]$Body, [switch]$AllowNotFound)
    $request = @{
        Uri = "https://api.cloudflare.com/client/v4/accounts/$AccountId$Path"
        Method = $Method
        Headers = @{ Authorization = "Bearer $env:CLOUDFLARE_API_TOKEN" }
        SkipHttpErrorCheck = $true
        StatusCodeVariable = 'httpStatus'
        TimeoutSec = 30
    }
    if ($null -ne $Body) {
        $request.ContentType = 'application/json'
        $request.Body = ConvertTo-Json -InputObject $Body -Depth 10 -Compress
    }
    $response = Invoke-RestMethod @request
    if ($AllowNotFound -and $httpStatus -eq 404) { return }
    if ($httpStatus -ge 400 -or $response.success -ne $true) {
        $details = ($response.errors | ForEach-Object { "$($_.code) $($_.message)" }) -join ' · '
        $message = "Cloudflare $Method $Path 失败，HTTP $httpStatus $details"
        if ($httpStatus -in 401, 403) {
            if ($Path -eq '/tokens/verify') {
                $message += "。请确认账户级令牌是在账户 $AccountId 下创建的，并检查有效期和 IP 限制。"
            } elseif ($Path -like '/pages/projects/*') {
                $message += "。请在账户 $AccountId 的「账户 API 令牌」中使用带 Cloudflare Pages 编辑权限的发布令牌。R2 专用令牌和 S3 凭证无法访问 Pages。"
            }
        }
        throw $message
    }
    return $response.result
}

function Test-PagesTarget {
    param([object]$Project)
    if ($null -eq $Project) { return }
    $binding = $Project.deployment_configs.production.services.SWORDS_API
    if (($Project.source.type -and $Project.source.type -ne 'direct_upload') -or
        $Project.production_branch -ne $productionBranch -or $binding.service -ne $workerName -or
        ($binding.environment -and $binding.environment -ne 'production') -or
        ($binding.entrypoint -and $binding.entrypoint -ne 'default')) {
        throw "Pages 项目「$PagesProject」的现有配置与 Swords 不符。请用 -PagesProject 指定一个新的项目名。"
    }
}

function Confirm-InitialSecrets {
    param([string]$File)
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw '首次发布前请准备 .dev-secrets.json，字段见使用说明。' }
    try { $values = Get-Content -LiteralPath $File -Raw | ConvertFrom-Json -AsHashtable }
    catch { throw '无法读取发布密钥文件，请检查 JSON 格式。' }
    $supported = @('PASSWORD_PEPPER', 'ADMIN_PASSWORD', 'ADMIN_NAME')
    if ($values -isnot [System.Collections.IDictionary] -or
        @($values.Keys | Where-Object { $_ -cnotin $supported }).Count -gt 0 -or
        $values.PASSWORD_PEPPER -isnot [string] -or $values.PASSWORD_PEPPER.Length -lt 32 -or
        $values.ADMIN_PASSWORD -isnot [string] -or $values.ADMIN_PASSWORD.Length -notin (12..256) -or
        ($values.Contains('ADMIN_NAME') -and ($values.ADMIN_NAME -isnot [string] -or $values.ADMIN_NAME -notmatch '^[\p{L}\p{N}_.-]{1,40}$'))) {
        throw '发布密钥文件需要有效的 PASSWORD_PEPPER、ADMIN_PASSWORD 和可选的 ADMIN_NAME。'
    }
    foreach ($name in $supported) {
        $override = [Environment]::GetEnvironmentVariable($name, 'Process')
        if ($null -ne $override -and $override -cne $values[$name]) {
            throw "进程环境变量 $name 会覆盖密钥文件，请先清除该变量。"
        }
    }
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { throw '找不到 pnpm。请重新打开 PowerShell，使用户 PATH 生效。' }
if ($Publish -and ($AccountId -notmatch '^[0-9a-f]{32}$' -or [string]::IsNullOrWhiteSpace($env:CLOUDFLARE_API_TOKEN))) {
    throw '正式发布需要 Cloudflare 账户 ID 和本机环境变量 CLOUDFLARE_API_TOKEN。'
}
if ($Publish -and -not [IO.Path]::IsPathFullyQualified($SecretsFile)) {
    $SecretsFile = [IO.Path]::GetFullPath($SecretsFile, (Get-Location).ProviderPath)
}
$previousAccountId = $env:CLOUDFLARE_ACCOUNT_ID
$previousDbId = $env:SWORDS_D1_DATABASE_ID

Push-Location -LiteralPath $PSScriptRoot
try {
    if ($Publish) {
        Write-Host "正在检查 Cloudflare 账户 $AccountId 和 Pages 项目「$PagesProject」。"
        $env:CLOUDFLARE_ACCOUNT_ID = $AccountId
        if ($env:CLOUDFLARE_API_TOKEN.StartsWith('cfat_', [StringComparison]::Ordinal)) {
            $token = Invoke-CloudflareApi GET '/tokens/verify'
            if ($token.status -ne 'active') { throw 'Cloudflare 账户级令牌未处于有效状态。请检查令牌状态或创建新的发布令牌。' }
        }
        $page = Invoke-CloudflareApi GET "/pages/projects/$PagesProject" -AllowNotFound
        Test-PagesTarget $page
    }

    if (-not (Test-Path -LiteralPath 'node_modules/.bin/cf.cmd') -and -not (Test-Path -LiteralPath 'node_modules/.bin/cf')) {
        Invoke-ReleaseCli @('install', '--frozen-lockfile')
    }
    Invoke-ReleaseCli @('check')
    Invoke-ReleaseCli @('test')
    if (-not $Publish) {
        Invoke-ReleaseCli @('exec', 'cf', 'deploy', '--dry-run')
        Write-Host "本地验证通过。使用 -Publish 发布到 Pages 项目「$PagesProject」。"
        return
    }

    $worker = Invoke-CloudflareApi GET "/workers/scripts/$workerName/settings" -AllowNotFound
    $db = @(Invoke-CloudflareApi GET "/d1/database?name=$databaseName" | Where-Object { $_.name -eq $databaseName })
    $bucket = Invoke-CloudflareApi GET "/r2/buckets/$bucketName" -AllowNotFound
    if ($db.Count -gt 1) { throw '发现多个同名 D1 数据库，请先在 Cloudflare 核对。' }
    if ($worker) {
        $boundDb = $worker.bindings | Where-Object { $_.name -eq 'DB' -and $_.type -eq 'd1' }
        $boundBucket = $worker.bindings | Where-Object { $_.name -eq 'FILES' -and $_.type -eq 'r2_bucket' }
        $pepper = $worker.bindings | Where-Object { $_.name -eq 'PASSWORD_PEPPER' -and $_.type -eq 'secret_text' }
        if (-not $db.Count -or -not $bucket -or ($boundDb.database_id ?? $boundDb.id) -ne $db[0].uuid -or
            $boundBucket.bucket_name -ne $bucketName -or -not $pepper) {
            throw "已有 Worker「$workerName」的 D1、R2 或密码密钥配置与 Swords 不符，发布已停止。"
        }
    } else {
        Confirm-InitialSecrets $SecretsFile
    }
    Invoke-ReleaseCli @('dlx', $wrangler, '--version')

    if (-not $db.Count) { $db = @(Invoke-CloudflareApi POST '/d1/database' @{ name = $databaseName }) }
    $databaseId = $db[0].uuid
    if ($databaseId -notmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'Cloudflare 未返回有效的 D1 数据库 ID。' }
    if (-not $bucket) { $null = Invoke-CloudflareApi POST '/r2/buckets' @{ name = $bucketName } }
    $env:SWORDS_D1_DATABASE_ID = $databaseId
    Invoke-ReleaseCli @('exec', 'cf', 'd1', 'migrations', 'apply', $databaseId, '--dir', 'migrations')
    $deployment = @('exec', 'cf', 'deploy', '--no-provision')
    if (-not $worker) { $deployment += @('--secrets-file', $SecretsFile) }
    Invoke-ReleaseCli $deployment

    if (-not $page) {
        $page = Invoke-CloudflareApi POST '/pages/projects' @{
            name = $PagesProject
            production_branch = $productionBranch
            deployment_configs = @{ production = @{ services = @{ SWORDS_API = @{ service = $workerName } } } }
        }
        Test-PagesTarget $page
    }
    if ($page.subdomain -notmatch '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.pages\.dev$') { throw 'Cloudflare 未返回有效的 Pages 地址。' }
    Invoke-ReleaseCli @('dlx', $wrangler, 'pages', 'deploy', 'dist', '--project-name', $PagesProject,
        '--branch', $productionBranch, '--commit-dirty=true')

    $url = "https://$($page.subdomain)"
    for ($attempt = 0; $attempt -lt 12; $attempt++) {
        try { $session = Invoke-RestMethod -Uri "$url/api/session" -TimeoutSec 6 }
        catch { $session = $null }
        if ($session.configured -eq $true) { Write-Host "发布成功 · $url"; return }
        if ($attempt -lt 11) { Start-Sleep -Seconds 3 }
    }
    throw "已提交 Pages 部署，登录接口尚未就绪。请查看 $url/api/session 和 Cloudflare 日志。"
} finally {
    $env:CLOUDFLARE_ACCOUNT_ID = $previousAccountId
    $env:SWORDS_D1_DATABASE_ID = $previousDbId
    Pop-Location
}
