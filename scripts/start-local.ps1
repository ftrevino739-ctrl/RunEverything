$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

function Stop-WithMessage([string]$Message) {
    Write-Host $Message -ForegroundColor Red
    Read-Host "Presiona Enter para cerrar"
    exit 1
}

if (-not (Test-Path ".env")) {
    Stop-WithMessage "Falta .env. Ejecuta primero scripts\install-local.ps1 una sola vez."
}

$docker = Get-Command docker -ErrorAction SilentlyContinue
if (-not $docker) {
    Stop-WithMessage "Docker Desktop no está instalado."
}

# Start Docker Desktop quietly if its engine is not already available.
docker info *> $null
if ($LASTEXITCODE -ne 0) {
    $desktopPath = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
    if (-not (Test-Path $desktopPath)) {
        Stop-WithMessage "No encuentro Docker Desktop en la ruta habitual."
    }
    $desktopProcess = Get-Process -Name "Docker Desktop" -ErrorAction SilentlyContinue
    if (-not $desktopProcess) {
        Start-Process -FilePath $desktopPath -ArgumentList "-minimized"
    }

    Write-Host "Iniciando el motor de contenedores en segundo plano..." -ForegroundColor Cyan
    $engineReady = $false
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
        docker info *> $null
        if ($LASTEXITCODE -eq 0) { $engineReady = $true; break }
        Start-Sleep -Seconds 2
    }
    if (-not $engineReady) {
        Stop-WithMessage "Docker no pudo iniciar. Abre Docker Desktop y espera a Engine running."
    }
}

Write-Host "Iniciando RunEverything..." -ForegroundColor Cyan
docker compose up -d runner api cleanup
if ($LASTEXITCODE -ne 0) { Stop-WithMessage "No se pudieron iniciar los servicios locales." }

$ready = $false
for ($attempt = 0; $attempt -lt 45; $attempt++) {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:8000/api/health" -TimeoutSec 3
        if ($health.status -eq "ok" -and $health.execution -eq "session-gateway") {
            $ready = $true
            break
        }
    } catch { Start-Sleep -Seconds 2 }
}
if (-not $ready) { Stop-WithMessage "RunEverything no respondió. Ejecuta docker compose logs api runner para revisar." }

Start-Process "https://ftrevino739-ctrl.github.io/RunEverything/"
Write-Host "RunEverything está listo. Docker permanece en segundo plano; no necesitas abrir su ventana." -ForegroundColor Green
Start-Sleep -Seconds 3
