#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
$release = Join-Path (Split-Path -Parent $PSScriptRoot) '发布到Cloudflare.ps1'
$trace = [System.Collections.Generic.List[string]]::new()
$account = 'a' * 32
$database = '10000000-0000-0000-0000-000000000001'
$pageName = 'swords-qacheck'
$fixturePage = @{
    name = $pageName
    production_branch = 'main'
    subdomain = "$pageName.pages.dev"
    deployment_configs = @{ production = @{ services = @{ SWORDS_API = @{ service = 'swords-api' } } } }
}
$existing = $false
$pageExists = $false
$allowPages = $true
$secretFile = [IO.Path]::GetTempFileName()
$keys = 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'SWORDS_D1_DATABASE_ID', 'PASSWORD_PEPPER', 'ADMIN_PASSWORD', 'ADMIN_NAME'
$previous = @{}
foreach ($key in $keys) { $previous[$key] = [Environment]::GetEnvironmentVariable($key) }

function pnpm {
    $trace.Add("cli $($args -join ' ')")
    if (($args -join ' ') -like 'exec cf deploy --no-provision*' -and $env:SWORDS_D1_DATABASE_ID -ne $database) {
        throw '发布 Worker 前没有固定 D1 绑定。'
    }
    $global:LASTEXITCODE = 0
}

function Invoke-RestMethod {
    param($Uri, $Method = 'GET', $Headers, [switch]$SkipHttpErrorCheck, $StatusCodeVariable, $TimeoutSec, $ContentType, $Body)
    $target = [uri]$Uri
    if ($target.Host -eq "$pageName.pages.dev" -and $target.AbsolutePath -eq '/api/session') {
        if ($Headers) { throw '登录接口验证带上了 Cloudflare Token。' }
        $trace.Add('health')
        return @{ configured = $true }
    }
    if ($target.Host -ne 'api.cloudflare.com' -or $Headers.Authorization -cnotin @('Bearer fake-test-token', 'Bearer cfat_mock-publish-token')) {
        throw '测试遇到未预期的 API 请求。'
    }
    $path = $target.AbsolutePath -replace '^/client/v4/accounts/[0-9a-f]{32}', ''
    $trace.Add("$Method $path")
    $code = 200
    $result = $null
    switch ("$Method $path") {
        'GET /tokens/verify' {
            if ($target.AbsolutePath.StartsWith("/client/v4/accounts/$account/")) { $result = @{ status = 'active' } }
            else { $code = 403 }
        }
        "GET /pages/projects/$pageName" {
            if (-not $allowPages) { $code = 403 }
            elseif ($pageExists) { $result = $fixturePage }
            else { $code = 404 }
        }
        'GET /workers/scripts/swords-api/settings' {
            if ($existing) {
                $result = @{ bindings = @(
                    @{ name = 'DB'; type = 'd1'; database_id = $database },
                    @{ name = 'FILES'; type = 'r2_bucket'; bucket_name = 'swords-files' },
                    @{ name = 'PASSWORD_PEPPER'; type = 'secret_text' }
                ) }
            } else { $code = 404 }
        }
        'GET /d1/database' { $result = if ($existing) { @(@{ name = 'swords-db'; uuid = $database }) } else { @() } }
        'GET /r2/buckets/swords-files' { if ($existing) { $result = @{ name = 'swords-files' } } else { $code = 404 } }
        'POST /d1/database' { $result = @{ name = 'swords-db'; uuid = $database } }
        'POST /r2/buckets' { $result = @{ name = 'swords-files' } }
        'POST /pages/projects' {
            $created = $Body | ConvertFrom-Json
            if ($created.name -cne $pageName -or $created.production_branch -ne 'main' -or
                $created.deployment_configs.production.services.SWORDS_API.service -ne 'swords-api') {
                throw '新 Pages 项目的名称或绑定有误。'
            }
            $result = $fixturePage
        }
        default { throw "未预期的模拟路由 $Method $path" }
    }
    Set-Variable -Name $StatusCodeVariable -Value $code -Scope 1
    return @{ success = ($code -eq 200); result = $result }
}

function Assert-Events {
    param([string[]]$Events)
    $last = -1
    foreach ($event in $Events) {
        $next = $trace.FindIndex([Predicate[string]]{ param($entry) $entry.StartsWith($event) })
        if ($next -le $last) { throw "发布步骤缺失或顺序不正确：$event" }
        $last = $next
    }
}

try {
    foreach ($key in $keys) { Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue }
    Set-Content -LiteralPath $secretFile -Value (@{
        PASSWORD_PEPPER = 'x' * 32
        ADMIN_PASSWORD = 'test-only-password'
    } | ConvertTo-Json)
    & $release -PagesProject $pageName
    if ($trace.Count -ne 3 -or $trace[2] -ne 'cli exec cf deploy --dry-run') { throw '本地预演发出了额外请求。' }
    $trace.Clear()

    $env:CLOUDFLARE_API_TOKEN = 'cfat_mock-publish-token'
    try { & $release -Publish -PagesProject $pageName -AccountId ('b' * 32) }
    catch {
        if ($_.Exception.Message -notlike '*请确认账户级令牌是在账户*') { throw }
    }
    if ($trace.Count -ne 1 -or $trace[0] -ne 'GET /tokens/verify') { throw '账户不匹配后仍继续部署。' }
    $trace.Clear()

    $allowPages = $false
    try { & $release -Publish -PagesProject $pageName -AccountId $account }
    catch {
        if ($_.Exception.Message -notlike '*R2 专用令牌和 S3 凭证无法访问 Pages*') { throw }
    }
    if ($trace.Count -ne 2) { throw 'Pages 权限不足后仍继续部署。' }
    Assert-Events @('GET /tokens/verify', "GET /pages/projects/$pageName")
    $trace.Clear()
    $allowPages = $true

    & $release -Publish -PagesProject $pageName -AccountId $account -SecretsFile $secretFile
    Assert-Events @('GET /tokens/verify', "GET /pages/projects/$pageName", 'cli check',
        'POST /d1/database', 'POST /r2/buckets', "cli exec cf d1 migrations apply $database",
        'cli exec cf deploy --no-provision --secrets-file', 'POST /pages/projects',
        "cli dlx wrangler@4.168.0 pages deploy dist --project-name $pageName", 'health')
    if ($env:CLOUDFLARE_ACCOUNT_ID -or $env:SWORDS_D1_DATABASE_ID) { throw '运行后的环境变量没有恢复。' }
    $trace.Clear()

    $env:CLOUDFLARE_API_TOKEN = 'fake-test-token'
    $existing = $true
    $pageExists = $true
    & $release -Publish -PagesProject $pageName -AccountId $account -SecretsFile $secretFile
    Assert-Events @("cli exec cf d1 migrations apply $database", 'cli exec cf deploy --no-provision',
        "cli dlx wrangler@4.168.0 pages deploy dist --project-name $pageName", 'health')
    if ($trace -match '^POST |--secrets-file') { throw '重复部署不应重新创建资源或覆盖密钥。' }
    $trace.Clear()

    $fixturePage.deployment_configs.production.services.SWORDS_API.service = 'another-worker'
    $blocked = $false
    try { & $release -Publish -PagesProject $pageName -AccountId $account -SecretsFile $secretFile }
    catch {
        if ($_.Exception.Message -notlike '*现有配置与 Swords 不符*') { throw }
        $blocked = $true
    }
    if (-not $blocked -or $trace -match '^POST |cf deploy --no-provision') { throw '目标冲突未阻止发布。' }
    $trace.Clear()

    $pageName = 'swords-new'
    $pageExists = $false
    $fixturePage.name = $pageName
    $fixturePage.subdomain = "$pageName.pages.dev"
    $fixturePage.deployment_configs.production.services.SWORDS_API.service = 'swords-api'
    & $release -Publish -PagesProject $pageName -AccountId $account
    Assert-Events @("cli exec cf d1 migrations apply $database", 'cli exec cf deploy --no-provision',
        'POST /pages/projects', "cli dlx wrangler@4.168.0 pages deploy dist --project-name $pageName", 'health')
    if ($trace -match '^POST /(d1|r2)/|--secrets-file') { throw '更换 Pages 项目不应重新创建存储或覆盖密钥。' }
    Write-Host '通过：本地预演、账户级令牌、账户不匹配、Pages 权限不足、首次发布、重复发布、同名冲突及更换 Pages 项目。'
} finally {
    foreach ($key in $keys) {
        if ($null -eq $previous[$key]) { Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue }
        else { Set-Item -LiteralPath "Env:$key" -Value $previous[$key] }
    }
    Remove-Item -LiteralPath $secretFile
}
