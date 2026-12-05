param(
    [switch]$Dev
)

$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot

Write-Host "=== AutoFollowUp Launcher ===" -ForegroundColor Cyan

# 1. Check Node.js >= 22
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "[ERROR] Node.js tidak ditemukan. Install Node.js >= 22 terlebih dahulu." -ForegroundColor Red
    exit 1
}

$nodeVersionRaw = (node -v).Trim().TrimStart("v")
$nodeMajor = [int]($nodeVersionRaw.Split(".")[0])
if ($nodeMajor -lt 22) {
    Write-Host "[ERROR] Node.js versi $nodeVersionRaw terdeteksi. Wajib Node.js >= 22." -ForegroundColor Red
    exit 1
}
Write-Host "[OK] Node.js v$nodeVersionRaw" -ForegroundColor Green

# 2. Check & pull latest from GitHub
$pulledUpdates = $false
if ((Get-Command git -ErrorAction SilentlyContinue) -and (Test-Path ".git")) {
    Write-Host "[GIT] Mengecek pembaruan dari GitHub..." -ForegroundColor Yellow
    $beforeHash = (git rev-parse HEAD 2>$null)
    try {
        git fetch origin main --quiet
        $behindCount = [int](git rev-list --count "HEAD..origin/main" 2>$null)
        if ($behindCount -gt 0) {
            Write-Host "[GIT] Ditemukan $behindCount commit baru. Menarik update..." -ForegroundColor Cyan
            git pull --ff-only origin main
            if ($LASTEXITCODE -eq 0) {
                $afterHash = (git rev-parse HEAD 2>$null)
                if ($beforeHash -ne $afterHash) {
                    $pulledUpdates = $true
                    Write-Host "[OK] Berhasil update ke commit terbaru." -ForegroundColor Green
                }
            } else {
                Write-Host "[WARN] git pull dilewati (ada perubahan lokal). Melanjutkan dengan kode saat ini." -ForegroundColor Yellow
            }
        } else {
            Write-Host "[OK] Kode sudah versi terbaru." -ForegroundColor Green
        }
    } catch {
        Write-Host "[WARN] Gagal cek GitHub (mungkin offline). Melanjutkan dengan kode lokal." -ForegroundColor Yellow
    }
}

# 3. Install dependencies if missing or after update
$needInstall = $pulledUpdates -or `
    (-not (Test-Path "node_modules")) -or `
    (-not (Test-Path "server\node_modules")) -or `
    (-not (Test-Path "client\node_modules"))

if ($needInstall) {
    Write-Host "[NPM] Menginstall dependensi (root, server, client)..." -ForegroundColor Cyan
    npm run install:all
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Gagal install dependensi." -ForegroundColor Red
        exit 1
    }
} else {
    Write-Host "[OK] Dependensi sudah lengkap." -ForegroundColor Green
}

# 4. Run dev or build + start
if ($Dev) {
    Write-Host "[START] Menjalankan mode development (http://localhost:5175)..." -ForegroundColor Green
    npm run dev
    exit $LASTEXITCODE
}

$needBuild = $pulledUpdates -or `
    (-not (Test-Path "server\dist\index.js")) -or `
    (-not (Test-Path "client\dist\index.html"))

if ($needBuild) {
    Write-Host "[BUILD] Membangun client & server..." -ForegroundColor Cyan
    npm run build
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Build gagal." -ForegroundColor Red
        exit 1
    }
} else {
    Write-Host "[OK] Hasil build sudah siap." -ForegroundColor Green
}

Write-Host "[START] Menjalankan AutoFollowUp di http://localhost:3005 (auto-restart aktif, tekan Ctrl+C untuk berhenti)..." -ForegroundColor Green
while ($true) {
    npm start
    $code = $LASTEXITCODE
    Write-Host "[WARN] Server berhenti dengan exit code $code. Restart otomatis dalam 3 detik..." -ForegroundColor Yellow
    Start-Sleep -Seconds 3
}
