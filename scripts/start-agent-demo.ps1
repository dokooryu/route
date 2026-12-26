param(
    [switch]$Live,
    [ValidateRange(1024, 65535)][int]$AgentPort = 8000,
    [ValidateRange(1024, 65535)][int]$FrontendPort = 3000
)

$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'activate-dev.ps1')
$root = Split-Path $PSScriptRoot -Parent
$agentDirectory = Join-Path $root 'services\agent'
$python = Join-Path $agentDirectory '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python)) { throw 'Run uv sync --locked in services/agent first.' }
if ($AgentPort -eq $FrontendPort) { throw 'Choose different Agent and Frontend ports.' }
if ($Live) {
    Push-Location $agentDirectory
    try {
        & $python -c 'from app.config import Settings; from app.agents.model import missing_model_settings; raise SystemExit(bool(missing_model_settings(Settings())))'
        if ($LASTEXITCODE) { throw 'Live mode requires OpenAI settings and a LangSmith key if tracing is enabled.' }
    } finally { Pop-Location }
}

$previousToken = $env:ROUTE_AGENT_DEMO_TOKEN
$previousPort = $env:ROUTE_AGENT_DEMO_PORT
$previousOrigin = $env:APP_ORIGIN
$previousSearchPort = $env:ROUTE_SEARCH_FETCH_PORT
$previousNextDistDir = $env:ROUTE_NEXT_DIST_DIR
if (-not $previousToken -or $previousToken.Length -lt 32) {
    $stateDirectory = Join-Path $agentDirectory '.agent-state'
    $tokenPath = Join-Path $stateDirectory 'local-gateway.token'
    [void][IO.Directory]::CreateDirectory($stateDirectory)
    if (-not [IO.File]::Exists($tokenPath)) {
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        try {
            $bytes = New-Object byte[] 32
            $random.GetBytes($bytes)
            $encoded = [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($bytes))
            try {
                $file = [IO.File]::Open($tokenPath, [IO.FileMode]::CreateNew)
                try { $file.Write($encoded, 0, $encoded.Length) } finally { $file.Dispose() }
            } catch [IO.IOException] {
                if (-not [IO.File]::Exists($tokenPath)) { throw }
            }
        } finally { $random.Dispose() }
    }
    $env:ROUTE_AGENT_DEMO_TOKEN = [IO.File]::ReadAllText($tokenPath).Trim()
    if ($env:ROUTE_AGENT_DEMO_TOKEN.Length -lt 32) { throw 'Invalid local Agent gateway token file.' }
}

$env:ROUTE_AGENT_DEMO_PORT = [string]$AgentPort
$env:APP_ORIGIN = "http://127.0.0.1:$FrontendPort"
$env:ROUTE_SEARCH_FETCH_PORT = [string]$FrontendPort
if (-not $env:ROUTE_NEXT_DIST_DIR) {
    $env:ROUTE_NEXT_DIST_DIR = if ($FrontendPort -eq 3000) { '.next' } else { ".next-agent-$FrontendPort" }
}
$entry = if ($Live) { @('app.main:app') } else { @('--app-dir', 'tests', 'run_demo:app') }
$agentArgs = @('-m', 'uvicorn') + $entry + @('--host', '127.0.0.1', '--port', [string]$AgentPort)
$agent = $null
Push-Location $root
try {
    $agent = Start-Process -FilePath $python -ArgumentList $agentArgs -WorkingDirectory $agentDirectory -WindowStyle Hidden -PassThru
    $ready = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        if ($agent.HasExited) { throw 'The Agent server exited during startup.' }
        try {
            $health = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$AgentPort/health" -TimeoutSec 1
            if ($health.StatusCode -eq 200) { $ready = $true; break }
        } catch {}
        Start-Sleep -Milliseconds 300
    }
    if (-not $ready) { throw 'The Agent server did not become ready.' }
    Write-Host "Open http://127.0.0.1:$FrontendPort/opportunities"
    & npm.cmd run dev --workspace @route/frontend -- --port $FrontendPort
    if ($LASTEXITCODE) { throw "Next.js exited with code $LASTEXITCODE." }
} finally {
    if ($agent -and -not $agent.HasExited) {
        Stop-Process -InputObject $agent -ErrorAction SilentlyContinue
        [void]$agent.WaitForExit(5000)
    }
    $env:ROUTE_AGENT_DEMO_TOKEN = $previousToken
    $env:ROUTE_AGENT_DEMO_PORT = $previousPort
    $env:APP_ORIGIN = $previousOrigin
    $env:ROUTE_SEARCH_FETCH_PORT = $previousSearchPort
    $env:ROUTE_NEXT_DIST_DIR = $previousNextDistDir
    Pop-Location
}
