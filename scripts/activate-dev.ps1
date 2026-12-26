$routeTools = Join-Path $env:LOCALAPPDATA 'ROUTE-DevTools'
$uvDirectory = Join-Path $routeTools 'uv-0.13.17\bin'
$pythonInstallDirectory = Join-Path $routeTools 'python'
$pythonDirectory = Join-Path $pythonInstallDirectory 'cpython-3.12.16-windows-x86_64-none'
$nodeDirectory = Join-Path $routeTools 'node-v22.22.0-win-x64'

$executables = @(
    (Join-Path $uvDirectory 'uv.exe')
    (Join-Path $pythonDirectory 'python.exe')
    (Join-Path $nodeDirectory 'node.exe')
    (Join-Path $nodeDirectory 'npm.cmd')
)
foreach ($executable in $executables) {
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
        throw "ROUTE development tool is missing: $executable"
    }
}

$toolDirectories = @($uvDirectory, $pythonDirectory, $nodeDirectory)
$existingPath = $env:Path -split ';' | Where-Object { $_ -and $_ -notin $toolDirectories }
$env:Path = ($toolDirectories + @($existingPath)) -join ';'
$env:UV_PYTHON_INSTALL_DIR = $pythonInstallDirectory
$env:UV_CACHE_DIR = Join-Path ([IO.Path]::GetTempPath()) 'route-dev-uv-cache'

Write-Host 'ROUTE development tools are active in this PowerShell session.'
