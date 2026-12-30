[CmdletBinding()]
param(
    [switch]$SkipApiRestart,
    [switch]$Yes
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# SiLike Android source snapshot inspected for this integration.
# The commit is pinned so the downloaded runtime cannot silently drift.
$UpstreamCommit = "cb39450ef8e32d47a0a73c9d043441d045dca8a7"
$ArchiveUrl = "https://codeload.github.com/rippleicethorn/SiLike-Android/zip/$UpstreamCommit"
$ArchivePrefix = "SiLike-Android-$UpstreamCommit/app/src/main/assets/silike/"
$MaximumArchiveBytes = 200MB
$MaximumExpandedBytes = 200MB
$MaximumFiles = 256
$ExpectedRootParts = 40
$BridgeReleasesUrl = "https://api.github.com/repos/ftrevino739-ctrl/RunEverything/releases?per_page=30"
$MaximumBridgeJsBytes = 5MB
$MaximumBridgeWasmBytes = 50MB
$BridgeAssetNames = @("metal2vulkan_bridge.js", "metal2vulkan_bridge_bg.wasm")

$RepositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Destination = Join-Path $RepositoryRoot "local-runtime\silike"
$WorkDirectory = Join-Path ([System.IO.Path]::GetTempPath()) ("RunEverything-SiLike-" + [guid]::NewGuid().ToString("N"))
$ArchivePath = Join-Path $WorkDirectory "silike-upstream.zip"
$StagingPath = Join-Path $WorkDirectory "assets"

Write-Host ""
Write-Host "RunEverything - instalador local del runtime IPA" -ForegroundColor Cyan
Write-Host "Origen: rippleicethorn/SiLike-Android"
Write-Host "Commit fijado: $UpstreamCommit"
Write-Host "Destino local: $Destination"
Write-Host ""
Write-Warning "El repositorio upstream no declara una licencia para el runtime y la imagen del sistema. NOTICE.txt solo identifica como Apache-2.0 determinados archivos de la interfaz web. Esta descarga queda en tu equipo, fuera de Git. No redistribuyas estos recursos sin confirmar sus permisos."
Write-Host "La descarga contiene aproximadamente 63 MB del runtime SiLike, además de los recursos del puente Metal AIR y del ZIP temporal."
if ($Yes) {
    $Confirmation = "DESCARGAR"
}
else {
    $Confirmation = Read-Host "Para continuar con la descarga local escribe DESCARGAR"
}
if ($Confirmation -cne "DESCARGAR") {
    Write-Host "Operación cancelada; no se descargó ningún archivo." -ForegroundColor Yellow
    return
}

$Archive = $null
try {
    New-Item -ItemType Directory -Path $WorkDirectory -Force | Out-Null
    New-Item -ItemType Directory -Path $StagingPath -Force | Out-Null

    Write-Host "Descargando el snapshot fijado de SiLike..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $ArchiveUrl -OutFile $ArchivePath -UseBasicParsing -TimeoutSec 300

    $ArchiveInfo = Get-Item -LiteralPath $ArchivePath
    if ($ArchiveInfo.Length -le 0 -or $ArchiveInfo.Length -gt $MaximumArchiveBytes) {
        throw "El ZIP descargado tiene un tamaño inválido o supera el límite de 200 MB."
    }

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $Archive = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)

    $AssetEntries = @(
        $Archive.Entries | Where-Object {
            $_.FullName.StartsWith($ArchivePrefix, [System.StringComparison]::Ordinal)
        }
    )
    $FileEntries = @($AssetEntries | Where-Object { -not $_.FullName.EndsWith("/") })

    if ($FileEntries.Count -lt 50 -or $FileEntries.Count -gt $MaximumFiles) {
        throw "El archivo no contiene la estructura de recursos SiLike esperada."
    }

    [long]$ExpandedBytes = 0
    $SeenPaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($Entry in $FileEntries) {
        $RelativePath = $Entry.FullName.Substring($ArchivePrefix.Length)
        if ([string]::IsNullOrWhiteSpace($RelativePath) -or $RelativePath.Contains("\")) {
            throw "El ZIP contiene una ruta vacía o inválida."
        }

        $Segments = $RelativePath.Split("/")
        foreach ($Segment in $Segments) {
            if ([string]::IsNullOrWhiteSpace($Segment) -or $Segment -eq "." -or $Segment -eq ".." -or $Segment.Contains(":")) {
                throw "El ZIP contiene una ruta insegura: $RelativePath"
            }
        }

        $UnixMode = ($Entry.ExternalAttributes -shr 16) -band 0xF000
        if ($UnixMode -eq 0xA000) {
            throw "El ZIP contiene un enlace simbólico: $RelativePath"
        }
        if (-not $SeenPaths.Add($RelativePath)) {
            throw "El ZIP contiene una ruta duplicada: $RelativePath"
        }

        $ExpandedBytes += [long]$Entry.Length
        if ($ExpandedBytes -gt $MaximumExpandedBytes) {
            throw "Los recursos extraídos superarían el límite de 200 MB."
        }

        $TargetFile = Join-Path $StagingPath ($RelativePath.Replace("/", [System.IO.Path]::DirectorySeparatorChar))
        $TargetDirectory = Split-Path -Parent $TargetFile
        New-Item -ItemType Directory -Path $TargetDirectory -Force | Out-Null

        $InputStream = $Entry.Open()
        $OutputStream = [System.IO.File]::Open($TargetFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
            $InputStream.CopyTo($OutputStream)
        }
        finally {
            $OutputStream.Dispose()
            $InputStream.Dispose()
        }
    }

    $Archive.Dispose()
    $Archive = $null

    $RequiredFiles = @("index.html", "silike.js", "silike.css", "gpu.js", "prepared.json", "NOTICE.txt")
    foreach ($Required in $RequiredFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $StagingPath $Required) -PathType Leaf)) {
            throw "Falta el archivo requerido: $Required"
        }
    }

    # Match the cross-platform installer: fetch the separately built browser AIR bridge
    # from a validated RunEverything release and verify its bounded size and format.
    $BridgeHeaders = @{
        "User-Agent" = "RunEverything-SiLike-installer/1.0"
        "Accept" = "application/vnd.github+json"
    }
    if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_TOKEN)) {
        $BridgeHeaders["Authorization"] = "Bearer $env:GITHUB_TOKEN"
    }

    Write-Host "Buscando la versión validada del puente gráfico Metal AIR..." -ForegroundColor Cyan
    $BridgeReleases = Invoke-RestMethod -Uri $BridgeReleasesUrl -Headers $BridgeHeaders -TimeoutSec 30
    $BridgeRelease = $BridgeReleases |
        Where-Object {
            $_.tag_name -is [string] -and $_.tag_name.StartsWith("metal-air-bridge-") -and -not $_.draft
        } |
        Select-Object -First 1
    if ($null -eq $BridgeRelease) {
        throw "No existe una release validada del puente Metal AIR. Ejecuta de nuevo el instalador cuando termine la compilación IPA."
    }

    $BridgeAssets = @{}
    foreach ($Asset in @($BridgeRelease.assets)) {
        if ($null -ne $Asset.name) {
            $BridgeAssets[[string]$Asset.name] = $Asset
        }
    }
    foreach ($Name in $BridgeAssetNames) {
        $Asset = $BridgeAssets[$Name]
        if ($null -eq $Asset) {
            throw "La release Metal AIR no contiene el archivo requerido: $Name"
        }
        $DownloadUrl = [string]$Asset.browser_download_url
        [long]$ExpectedAssetBytes = $Asset.size
        $AssetLimit = if ($Name.EndsWith(".wasm")) { $MaximumBridgeWasmBytes } else { $MaximumBridgeJsBytes }
        if (
            -not $DownloadUrl.StartsWith("https://github.com/ftrevino739-ctrl/RunEverything/releases/download/") -or
            $ExpectedAssetBytes -le 0 -or $ExpectedAssetBytes -gt $AssetLimit
        ) {
            throw "La metadata de la release Metal AIR no es válida para $Name"
        }

        $TargetAsset = Join-Path $StagingPath $Name
        Invoke-WebRequest -Uri $DownloadUrl -OutFile $TargetAsset -UseBasicParsing -TimeoutSec 180 -Headers @{
            "User-Agent" = "RunEverything-SiLike-installer/1.0"
        }
        $ActualAssetBytes = (Get-Item -LiteralPath $TargetAsset).Length
        if ([long]$ActualAssetBytes -ne $ExpectedAssetBytes -or $ActualAssetBytes -gt $AssetLimit) {
            throw "El tamaño descargado del recurso Metal AIR no coincide: $Name"
        }
    }

    $BridgeJavaScript = Get-Content -LiteralPath (Join-Path $StagingPath "metal2vulkan_bridge.js") -Raw
    foreach ($Export in @("inspect_metallib", "compile_metallib_function")) {
        if (-not $BridgeJavaScript.Contains($Export)) {
            throw "El puente Metal AIR no incluye la exportación requerida: $Export"
        }
    }
    $BridgeWasmPath = Join-Path $StagingPath "metal2vulkan_bridge_bg.wasm"
    $BridgeStream = [System.IO.File]::OpenRead($BridgeWasmPath)
    try {
        [byte[]]$BridgeMagic = New-Object byte[] 4
        $BridgeBytesRead = $BridgeStream.Read($BridgeMagic, 0, 4)
    }
    finally {
        $BridgeStream.Dispose()
    }
    if ($BridgeBytesRead -ne 4 -or [System.BitConverter]::ToString($BridgeMagic) -cne "00-61-73-6D") {
        throw "El puente Metal AIR no tiene una cabecera WebAssembly válida."
    }
    Write-Host "Puente Metal AIR instalado y verificado: $($BridgeRelease.tag_name)" -ForegroundColor Green

    $GpuPatcherPath = Join-Path $RepositoryRoot "scripts\patch-silike-gpu.py"
    $GpuModulePath = Join-Path $StagingPath "gpu.js"
    Write-Host "Integrando el compilador Metal AIR en gpu.js..." -ForegroundColor Cyan
    & python $GpuPatcherPath $GpuModulePath
    if ($LASTEXITCODE -ne 0) {
        throw "No se pudo aplicar el puente Metal AIR al módulo gpu.js."
    }
    $GpuModule = Get-Content -LiteralPath $GpuModulePath -Raw
    if (-not $GpuModule.Contains("// RunEverything AIR-to-WGSL bridge integration")) {
        throw "gpu.js no contiene la integración Metal AIR esperada."
    }

    $Prepared = Get-Content -LiteralPath (Join-Path $StagingPath "prepared.json") -Raw | ConvertFrom-Json
    $RuntimeId = [string]$Prepared.runtime.id
    if ($RuntimeId -notmatch "^[a-f0-9]{64}$" -or $Prepared.runtime.base -cne "./runtime/$RuntimeId/") {
        throw "prepared.json contiene una referencia de runtime inválida."
    }

    $RuntimeDirectory = Join-Path (Join-Path $StagingPath "runtime") $RuntimeId
    $RuntimeFiles = @(
        "bundle_fetch.js",
        "image_fetch.js",
        "silike-runtime.js",
        "silike-runtime.wasm",
        "silike-shaders.js",
        "silike-shaders.wasm",
        "neo_wgsl.wasm"
    )
    foreach ($Name in $RuntimeFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $RuntimeDirectory $Name) -PathType Leaf)) {
            throw "Falta el recurso del runtime: runtime/$RuntimeId/$Name"
        }
    }

    foreach ($Name in @("silike-runtime.wasm", "silike-shaders.wasm", "neo_wgsl.wasm")) {
        $WasmPath = Join-Path $RuntimeDirectory $Name
        $Stream = [System.IO.File]::OpenRead($WasmPath)
        try {
            [byte[]]$Magic = New-Object byte[] 4
            $BytesRead = $Stream.Read($Magic, 0, 4)
        }
        finally {
            $Stream.Dispose()
        }
        if ($BytesRead -ne 4 -or [System.BitConverter]::ToString($Magic) -cne "00-61-73-6D") {
            throw "El archivo no tiene una cabecera WebAssembly válida: $Name"
        }
    }

    $RootUrl = [string]$Prepared.root.url
    if ($RootUrl -notmatch "^\./root-image/[a-f0-9]{64}\.parts\.json$") {
        throw "prepared.json contiene una referencia de imagen de sistema inválida."
    }
    $ManifestRelative = $RootUrl.Substring(2).Replace("/", [System.IO.Path]::DirectorySeparatorChar)
    $ManifestPath = Join-Path $StagingPath $ManifestRelative
    if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
        throw "No se encontró el manifiesto de fragmentos de la imagen del sistema."
    }

    $Manifest = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
    if ($Manifest.id -cne $Prepared.root.id -or [long]$Manifest.bytes -ne [long]$Prepared.root.bytes) {
        throw "El manifiesto de la imagen del sistema no coincide con prepared.json."
    }
    $Parts = @($Manifest.parts)
    if ($Parts.Count -ne $ExpectedRootParts) {
        throw "Se esperaban $ExpectedRootParts fragmentos de la imagen del sistema y se encontraron $($Parts.Count)."
    }

    [long]$ExpectedOffset = 0
    foreach ($Part in $Parts) {
        $Digest = [string]$Part.encodedSha256
        if ($Digest -notmatch "^[a-f0-9]{64}$") {
            throw "El manifiesto contiene un SHA-256 inválido."
        }
        if ([long]$Part.offset -ne $ExpectedOffset -or [long]$Part.bytes -le 0 -or [long]$Part.encodedBytes -le 0) {
            throw "El manifiesto contiene offsets o tamaños discontinuos."
        }

        $PartPath = Join-Path (Join-Path $StagingPath "root-image") "$Digest.part.gz"
        if (-not (Test-Path -LiteralPath $PartPath -PathType Leaf)) {
            throw "Falta el fragmento de imagen $Digest.part.gz"
        }
        $PartInfo = Get-Item -LiteralPath $PartPath
        if ([long]$PartInfo.Length -ne [long]$Part.encodedBytes) {
            throw "El tamaño no coincide para el fragmento $Digest.part.gz"
        }
        $ActualHash = (Get-FileHash -LiteralPath $PartPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($ActualHash -cne $Digest) {
            throw "SHA-256 incorrecto para el fragmento $Digest.part.gz"
        }

        $ExpectedOffset += [long]$Part.bytes
    }
    if ($ExpectedOffset -ne [long]$Manifest.bytes) {
        throw "La suma de fragmentos no coincide con el tamaño de la imagen del sistema."
    }

    if (Test-Path -LiteralPath $Destination) {
        $DestinationItem = Get-Item -LiteralPath $Destination -Force
        if (($DestinationItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "El destino local es un enlace o punto de reanálisis; se cancela por seguridad."
        }
    }
    else {
        New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    }

    Write-Host "Recursos verificados. Copiando al directorio local excluido de Git..." -ForegroundColor Cyan
    $StagedFiles = Get-ChildItem -LiteralPath $StagingPath -File -Recurse -Force
    foreach ($File in $StagedFiles) {
        $RelativePath = $File.FullName.Substring($StagingPath.Length).TrimStart([char[]]@("\", "/"))
        $TargetFile = Join-Path $Destination $RelativePath
        $TargetDirectory = Split-Path -Parent $TargetFile

        $CurrentDirectory = $Destination
        $ParentRelative = Split-Path -Parent $RelativePath
        if ($ParentRelative -and $ParentRelative -ne ".") {
            foreach ($Segment in $ParentRelative.Split([System.IO.Path]::DirectorySeparatorChar)) {
                $CurrentDirectory = Join-Path $CurrentDirectory $Segment
                if (Test-Path -LiteralPath $CurrentDirectory) {
                    $CurrentItem = Get-Item -LiteralPath $CurrentDirectory -Force
                    if (($CurrentItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                        throw "Se detectó un enlace dentro del destino local: $CurrentDirectory"
                    }
                }
                else {
                    New-Item -ItemType Directory -Path $CurrentDirectory -Force | Out-Null
                }
            }
        }
        if (Test-Path -LiteralPath $TargetFile) {
            $ExistingFile = Get-Item -LiteralPath $TargetFile -Force
            if ($ExistingFile.PSIsContainer -or (($ExistingFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
                throw "El destino contiene un elemento que no es un archivo normal: $TargetFile"
            }
        }
        Copy-Item -LiteralPath $File.FullName -Destination $TargetFile -Force
    }

    Write-Host ""
    Write-Host "Recursos SiLike instalados y verificados localmente." -ForegroundColor Green
    Write-Host "Módulos WASM: silike-runtime.wasm, silike-shaders.wasm, neo_wgsl.wasm"
    Write-Host "Puente Metal AIR: metal2vulkan_bridge.js y metal2vulkan_bridge_bg.wasm"
    Write-Host "Fragmentos de la imagen del sistema: $($Parts.Count)"
    Write-Host "Estos archivos permanecen en local-runtime/silike y no se agregan a Git."
}
catch {
    Write-Host ("ERROR: No se pudo preparar el runtime SiLike: " + $_.Exception.Message) -ForegroundColor Red
    throw
}
finally {
    if ($null -ne $Archive) {
        $Archive.Dispose()
    }
    if (Test-Path -LiteralPath $WorkDirectory) {
        Remove-Item -LiteralPath $WorkDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if (-not $SkipApiRestart) {
    if (Get-Command docker -ErrorAction SilentlyContinue) {
        Push-Location $RepositoryRoot
        try {
            Write-Host "Recreando el servicio API para montar los recursos..." -ForegroundColor Cyan
            & docker compose up -d --force-recreate api
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "Los recursos ya están instalados. Docker Compose no pudo reiniciar la API; cuando Docker esté activo ejecuta: docker compose up -d --force-recreate api"
            }
            else {
                $Health = $null
                for ($Attempt = 0; $Attempt -lt 15; $Attempt++) {
                    try {
                        $Health = Invoke-RestMethod -Uri "http://127.0.0.1:8000/api/ios/runtime/health" -TimeoutSec 3
                        break
                    }
                    catch {
                        Start-Sleep -Seconds 2
                    }
                }
                if ($null -ne $Health -and $Health.available -eq $true) {
                    Write-Host "IPA runtime health: READY" -ForegroundColor Green
                    Write-Host "URL local: http://127.0.0.1:8000/ios-runtime/"
                }
                else {
                    Write-Warning "Los recursos están instalados, pero la API aún no informó available=true. Revisa Docker y ejecuta Invoke-RestMethod http://127.0.0.1:8000/api/ios/runtime/health"
                }
            }
        }
        finally {
            Pop-Location
        }
    }
    else {
        Write-Warning "Los recursos están instalados. Docker no está disponible; reinicia la API cuando Docker esté activo."
    }
}

Write-Host ""
Write-Host "Importante: que el runtime esté listo no demuestra que una IPA concreta pueda arrancar o conectarse a Internet." -ForegroundColor Yellow
