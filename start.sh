#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== AutoFollowUp Launcher ==="

# 1. Check Node.js >= 22
if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js tidak ditemukan. Install Node.js >= 22 terlebih dahulu."
  exit 1
fi

NODE_VERSION="$(node -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VERSION%%.*}"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "[ERROR] Node.js v$NODE_VERSION terdeteksi. Wajib Node.js >= 22."
  exit 1
fi
echo "[OK] Node.js v$NODE_VERSION"

# 2. Check & pull latest from GitHub
PULLED_UPDATES=0
if command -v git >/dev/null 2>&1 && [ -d ".git" ]; then
  echo "[GIT] Mengecek pembaruan dari GitHub..."
  BEFORE_HASH="$(git rev-parse HEAD 2>/dev/null || true)"
  if git fetch origin main --quiet 2>/dev/null; then
    BEHIND="$(git rev-list --count HEAD..origin/main 2>/dev/null || echo 0)"
    if [ "$BEHIND" -gt 0 ]; then
      echo "[GIT] Ditemukan $BEHIND commit baru. Menarik update..."
      if git pull --ff-only origin main; then
        AFTER_HASH="$(git rev-parse HEAD 2>/dev/null || true)"
        if [ "$BEFORE_HASH" != "$AFTER_HASH" ]; then
          PULLED_UPDATES=1
          echo "[OK] Berhasil update ke commit terbaru."
        fi
      else
        echo "[WARN] git pull dilewati (ada perubahan lokal). Melanjutkan dengan kode saat ini."
      fi
    else
      echo "[OK] Kode sudah versi terbaru."
    fi
  else
    echo "[WARN] Gagal cek GitHub (mungkin offline). Melanjutkan dengan kode lokal."
  fi
fi

# 3. Install dependencies if missing or after update
if [ "$PULLED_UPDATES" -eq 1 ] || [ ! -d "node_modules" ] || [ ! -d "server/node_modules" ] || [ ! -d "client/node_modules" ]; then
  echo "[NPM] Menginstall dependensi (root, server, client)..."
  npm run install:all
else
  echo "[OK] Dependensi sudah lengkap."
fi

# 4. Run dev or build + start
if [ "${1:-}" = "--dev" ]; then
  echo "[START] Menjalankan mode development (http://localhost:5175)..."
  exec npm run dev
fi

if [ "$PULLED_UPDATES" -eq 1 ] || [ ! -f "server/dist/index.js" ] || [ ! -f "client/dist/index.html" ]; then
  echo "[BUILD] Membangun client & server..."
  npm run build
else
  echo "[OK] Hasil build sudah siap."
fi

echo "[START] Menjalankan AutoFollowUp di http://localhost:3005 ..."
exec npm start
