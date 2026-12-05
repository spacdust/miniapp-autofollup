# AutoFollowUp — Mini App Auto Follow-Up WhatsApp Multi-Nomor (Maks 24 Jam)

Aplikasi standalone ringan untuk menjalankan **Auto Follow-Up WhatsApp bertahap (maks 24 jam / 1440 menit)** untuk **banyak nomor WhatsApp sekaligus dalam 1 aplikasi & 1 port**, tanpa perlu menyalakan mode bot CS AI.

## Fitur Utama

- **Multi-Nomor dalam 1 Port dengan Halaman Terpisah**:
  - Setiap nomor WhatsApp memiliki halaman khusus (`#/account/<id>`) lengkap dengan QR pairing, daftar kontak/antrean, aturan follow-up, riwayat chat, dan log masing-masing.
  - Bisa dibuka di tab browser terpisah per nomor.
- **Antrean AI Global + Antrean Kirim WA Per Nomor**:
  - **1 Antrean AI Global** (`aiQueue.ts`): semua request generate AI dari seluruh nomor mengantre berurutan agar tidak bentrok atau terkena *rate limit*.
  - **Antrean Kirim WA Per Nomor** (`sendQueue.ts`): cooldown pengiriman berjalan independen per nomor tanpa saling memblokir.
- **Filter Label WhatsApp Otomatis**:
  - Otomatis menyinkronkan label WhatsApp dari HP utama dan melewati kontak yang memiliki label (kategori **Berlabel**).
- **Evaluasi Per Customer & Per Pesan + Backup/Restore**:
  - Statistik response rate per customer, kecepatan balas, efektivitas per layer, serta backup/restore konfigurasi `.json` (termasuk API Key, Endpoint, dan Model AI).

## Cara Menjalankan Cepat (Otomatis Update + Install + Start)

> Prasyarat: **Node.js >= 22** (menggunakan modul bawaan `node:sqlite`).

- **Windows**: Klik ganda `start.bat` (atau jalankan `.\start.ps1` di PowerShell).
  - Untuk mode dev: `.\start.ps1 -Dev`
- **Linux / macOS**:
  ```bash
  chmod +x start.sh
  ./start.sh
  ```
  - Untuk mode dev: `./start.sh --dev`

Script otomatis akan:
1. Mengecek versi Node.js (>= 22).
2. Mengecek & menarik update terbaru dari GitHub (`git pull --ff-only origin main`).
3. Menjalankan `npm run install:all` otomatis jika dependensi belum terinstall atau baru ada update.
4. Menjalankan `npm run build` lalu membuka aplikasi di `http://localhost:3005`.

## Menjalankan Manual

1. Install semua dependensi:
   ```bash
   npm run install:all
   ```
2. Mode development:
   ```bash
   npm run dev
   ```
   - Dashboard: `http://localhost:5175`
   - Server API: `http://localhost:3005`
3. Mode produksi:
   ```bash
   npm run build
   npm start
   ```
