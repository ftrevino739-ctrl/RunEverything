$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Stop-WithMessage([string]$Message) {
    Write-Host $Message -ForegroundColor Red
    exit 1
}

$docker = Get-Command docker -ErrorAction SilentlyContinue
if (-not $docker) {
    Stop-WithMessage "Docker Desktop no está instalado. Instálalo desde https://www.docker.com/products/docker-desktop/ y activa Use WSL 2 based engine."
}

try {
    docker compose version | Out-Null
} catch {
    Stop-WithMessage "Docker Compose v2 no está disponible. Actualiza Docker Desktop."
}

try {
    docker info | Out-Null
} catch {
    Stop-WithMessage "Docker Desktop no está iniciado. Ábrelo, espera a que indique Engine running y vuelve a ejecutar este script."
}

if (-not (Test-Path ".env")) {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $internalBytes = New-Object byte[] 32
    $runnerBytes = New-Object byte[] 32
    $rng.GetBytes($internalBytes)
    $rng.GetBytes($runnerBytes)
    $internalToken = [Convert]::ToBase64String($internalBytes).TrimEnd("=")
    $runnerToken = [Convert]::ToBase64String($runnerBytes).TrimEnd("=")
    $rng.Dispose()
    $envContent = @"
RUNEVERYTHING_INTERNAL_TOKEN=$internalToken
RUNEVERYTHING_RUNNER_TOKEN=$runnerToken
RUNNER_MAX_ACTIVE_SESSIONS=1
RUNNER_MEMORY_LIMIT=1g
RUNNER_CPU_LIMIT=1.0
RUNNER_PIDS_LIMIT=256
RUNNER_MAX_PACKAGE_BYTES=536870912
RUNNER_SESSION_TTL_SECONDS=3600
RUNEVERYTHING_MAX_UPLOAD_BYTES=536870912
RUNEVERYTHING_UPLOAD_TTL_SECONDS=3600
RUNEVERYTHING_ALLOWED_ORIGINS=https://ftrevino739-ctrl.github.io
RUNEVERYTHING_BIND_ADDRESS=127.0.0.1
RUNEVERYTHING_PORT=8000
"@
    Set-Content -Path ".env" -Value $envContent -Encoding ascii
    Write-Host "Configuración local y secretos aleatorios creados." -ForegroundColor Green
} else {
    Write-Host "Se conserva el archivo .env que ya existe."
}

Write-Host "Construyendo los entornos Debian y Wine. La primera vez puede tardar y descargar varios GB." -ForegroundColor Cyan
docker compose --profile build-only build sandbox-image exe-sandbox-image
if ($LASTEXITCODE -ne 0) { Stop-WithMessage "Falló la construcción de las imágenes de ejecución." }

docker compose build runner api
if ($LASTEXITCODE -ne 0) { Stop-WithMessage "Falló la construcción de la API o del runner." }

docker compose up -d runner api cleanup
if ($LASTEXITCODE -ne 0) { Stop-WithMessage "No se pudieron iniciar los servicios." }

Write-Host "Esperando a que RunEverything esté listo..." -ForegroundColor Cyan
$ready = $false
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:8000/api/health" -TimeoutSec 3
        if ($health.status -eq "ok" -and $health.execution -eq "session-gateway") {
            $ready = $true
            break
        }
    } catch {
        Start-Sleep -Seconds 2
    }
}

if (-not $ready) {
    docker compose ps
    docker compose logs --tail=80 api runner
    Stop-WithMessage "Los servicios no respondieron a tiempo. Revisa los registros anteriores."
}

Write-Host ""
Write-Host "RunEverything está listo en este equipo." -ForegroundColor Green
Write-Host "Abre https://ftrevino739-ctrl.github.io/RunEverything/"
Write-Host "La página se conectará a este motor local en 127.0.0.1:8000."
Write-Host "No publiques el puerto 8000 en Internet ni compartas tu archivo .env."
