#requires -Version 5.1
<#
.SYNOPSIS
    Create the project .venv and install the local development pack dependencies.
.DESCRIPTION
    Windows PowerShell 5.1+ script. It never asks for or prints credentials.
    Optional -WithAsr also installs torch and the local FunASR runtime.
#>
[CmdletBinding()]
param(
    [switch]$WithAsr,
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

function Test-Python311 {
    param([string]$Command, [string[]]$Arguments = @())
    try {
        & $Command @Arguments -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" 2>$null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

$venv = Join-Path $Root ".venv"
$venvPy = Join-Path $venv "Scripts\python.exe"
if (-not (Test-Path $venvPy)) {
    $baseCommand = $null
    $baseArgs = @()
    if ((Get-Command py -ErrorAction SilentlyContinue) -and (Test-Python311 -Command "py" -Arguments @("-3"))) {
        $baseCommand = "py"
        $baseArgs = @("-3")
    } elseif ((Get-Command python -ErrorAction SilentlyContinue) -and (Test-Python311 -Command "python")) {
        $baseCommand = "python"
    }
    if (-not $baseCommand) {
        Write-Error "Python 3.11+ not found. Install Python 3.11 or newer, then run this script again."
        exit 1
    }
    Write-Host "Creating .venv with $baseCommand ..."
    & $baseCommand @baseArgs -m venv $venv
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $venvPy)) {
        Write-Error ".venv creation failed."
        exit 1
    }
}

if (-not (Test-Python311 -Command $venvPy)) {
    Write-Error "The existing .venv is not Python 3.11+. Remove it and run this script again."
    exit 1
}

if ($CheckOnly) {
    & $venvPy "devpack\check_env.py" --profile local-ui
    exit $LASTEXITCODE
}

Write-Host "Installing requirements-live.txt ..."
& $venvPy -m pip install -r "requirements-live.txt"
if ($LASTEXITCODE -ne 0) {
    Write-Error "requirements-live.txt installation failed."
    exit $LASTEXITCODE
}

if ($WithAsr) {
    Write-Host "Installing optional local ASR dependencies (large download) ..."
    & $venvPy -m pip install "torch==2.14.1"
    if ($LASTEXITCODE -ne 0) {
        Write-Error "torch installation failed."
        exit $LASTEXITCODE
    }
    & $venvPy -m pip install -r "requirements-asr.txt"
    if ($LASTEXITCODE -ne 0) {
        Write-Error "FunASR installation failed."
        exit $LASTEXITCODE
    }
}

& $venvPy "devpack\check_env.py" --profile local-ui
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

Write-Host ""
Write-Host "Setup complete. Next steps:"
Write-Host "  Local UI demo (no credentials needed):"
Write-Host "    .\.venv\Scripts\python.exe start-psyche.py --profile local-ui --no-creds"
Write-Host "  Full voice-defense profile (requires provider/DashScope credentials, real ASR deps and TTS):"
Write-Host "    1. Copy devpack\lab-tts.env.example to devpack\lab-tts.env and edit it locally (never commit it)."
Write-Host "    2. Self-check:  .\.venv\Scripts\python.exe devpack\check_env.py --profile full --probe-tts"
Write-Host "    3. Start:       .\.venv\Scripts\python.exe start-psyche.py --profile full"
Write-Host "See docs\lab-tts-final-guide.md for full Windows/macOS instructions."
