[CmdletBinding()]
param(
    [switch]$CheckOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$RepositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Requirements = Join-Path $RepositoryRoot "backend\requirements.txt"
$VenvDirectory = Join-Path $RepositoryRoot ".venv-ipa"
$VenvPython = Join-Path $VenvDirectory "Scripts\python.exe"
$UploadDirectory = Join-Path $RepositoryRoot "backend\uploads"
$SiLikeDirectory = Join-Path $RepositoryRoot "local-runtime\silike"
$PagesOrigin = "https://ftrevino739-ctrl.github.io"
$ApiUrl = "http://127.0.0.1:8000"

function Stop-WithMessage([string]$Message) {
    Write-Host $Message -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath $Requirements -PathType Leaf)) {
    Stop-WithMessage "No se encontró backend\requirements.txt. Ejecuta este script desde una copia completa de RunEverything."
}

$PythonLauncher = Get-Command py -ErrorAction SilentlyContinue
$PythonCommand = Get-Command python -ErrorAction SilentlyContinue
if ($PythonLauncher) {
    $PythonExecutable = $PythonLauncher.Source
    $PythonPrefixArguments = @("-3")
} elseif ($PythonCommand) {
    $PythonExecutable = $PythonCommand.Source
    $PythonPrefixArguments = @()
} else {
    Stop-WithMessage "Python 3 no está instalado. Instala Python 3.10 o posterior y vuelve a ejecutar este script."
}

$VersionOutput = & $PythonExecutable @PythonPrefixArguments -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"
if ($LASTEXITCODE -ne 0) {
    Stop-WithMessage "No se pudo iniciar Python."
}
$PythonVersion = [version]$VersionOutput
if ($PythonVersion -lt [version]"3.10") {
    Stop-WithMessage "RunEverything IPA necesita Python 3.10 o posterior; se encontró $PythonVersion."
}

if ($CheckOnly) {
    Write-Host "IPA local API launcher: OK" -ForegroundColor Green
    Write-Host "Python: $PythonVersion"
    Write-Host "API bind: 127.0.0.1:8000 (solo loopback)"
    Write-Host "GitHub Pages origin: $PagesOrigin"
    Write-Host "Docker: no requerido para el flujo IPA."
    exit 0
}

# Do not create a second API process when Docker or another local launcher already serves this port.
try {
    $ExistingHealth = Invoke-RestMethod -Uri "$ApiUrl/api/health" -TimeoutSec 2
    Write-Host "La API local ya responde en $ApiUrl." -ForegroundColor Green
    try {
        $ExistingIpaHealth = Invoke-RestMethod -Uri "$ApiUrl/api/ios/runtime/health" -TimeoutSec 5
        if ($ExistingIpaHealth.available) {
            Write-Host "SiLike IPA runtime: READY" -ForegroundColor Green
        } else {
            Write-Warning "La API funciona, pero faltan recursos SiLike. Ejecuta .\scripts\Install-SiLikeRuntime.ps1 -SkipApiRestart y acepta la descarga."
        }
    } catch {
        Write-Warning "La API responde, pero no se pudo comprobar SiLike: $($_.Exception.Message)"
    }
    Write-Host "Abre $PagesOrigin/RunEverything/ en este mismo PC Windows."
    exit 0
} catch {
    # Expected when the local IPA API is not started yet.
}

if (-not (Test-Path -LiteralPath $VenvPython -PathType Leaf)) {
    Write-Host "Creando el entorno Python local para IPA..." -ForegroundColor Cyan
    & $PythonExecutable @PythonPrefixArguments -m venv $VenvDirectory
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $VenvPython -PathType Leaf)) {
        Stop-WithMessage "No se pudo crear .venv-ipa."
    }
}

Write-Host "Comprobando dependencias FastAPI/Uvicorn (no se instala Docker)..." -ForegroundColor Cyan
& $VenvPython -m pip install --disable-pip-version-check -r $Requirements
if ($LASTEXITCODE -ne 0) {
    Stop-WithMessage "No se pudieron instalar las dependencias de la API IPA."
}

New-Item -ItemType Directory -Path $UploadDirectory -Force | Out-Null
$env:RUNEVERYTHING_ALLOWED_ORIGINS = "$PagesOrigin,http://localhost:8000,http://127.0.0.1:8000"
$env:RUNEVERYTHING_UPLOAD_DIR = $UploadDirectory
$env:RUNEVERYTHING_SILIKE_ASSETS_DIR = $SiLikeDirectory
$env:RUNEVERYTHING_MAX_UPLOAD_BYTES = "536870912"
$env:PYTHONPATH = Join-Path $RepositoryRoot "backend"

Write-Host ""
Write-Host "RunEverything — API local exclusiva para el flujo IPA" -ForegroundColor Cyan
Write-Host "API: $ApiUrl"
Write-Host "GitHub Pages: $PagesOrigin/RunEverything/"
Write-Host "Almacenamiento IPA: $UploadDirectory"
Write-Host "Recursos SiLike: $SiLikeDirectory"
Write-Host "Docker y runner: no necesarios para inspeccionar/instalar IPAs en SiLike."
Write-Host "No publiques el puerto 8000. Mantén esta ventana abierta; Ctrl+C detiene la API."
Write-Host ""

if (-not (Test-Path -LiteralPath $SiLikeDirectory -PathType Container) -or
    -not (Test-Path -LiteralPath (Join-Path $SiLikeDirectory "prepared.json") -PathType Leaf)) {
    Write-Warning "SiLike todavía no está instalado. En otra PowerShell ejecuta .\scripts\Install-SiLikeRuntime.ps1 -SkipApiRestart y confirma la descarga local."
} else {
    Write-Host "Recursos SiLike detectados. La API comprobará los hashes y la imagen al recibir solicitudes." -ForegroundColor Green
}

Push-Location $RepositoryRoot
try {
    & $VenvPython -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000
    if ($LASTEXITCODE -ne 0) {
        Stop-WithMessage "La API IPA terminó con un error."
    }
} finally {
    Pop-Location
}
