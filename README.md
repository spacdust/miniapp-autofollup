# AutoFollowUp — Mini App Auto Follow-Up WhatsApp Multi-Nomor (Maks 24 Jam)

Aplikasi standalone ringan untuk menjalankan **Auto Follow-Up WhatsApp bertahap (maks 24 jam / 1440 menit)** untuk **banyak nomor WhatsApp sekaligus dalam 1 aplikasi & 1 port**, tanpa perlu menyalakan mode bot CS AI.

## Fitur Utama

- **Multi-Nomor dalam 1 Port dengan Halaman Terpisah**:
  - Setiap nomor WhatsApp memiliki halaman khusus (`#/account/<id>`) lengkap dengan QR pairing, daftar kontak/antrean, aturan follow-up, riwayat chat, dan log masing-masing.
  - Bisa dibuka di tab browser terpisah per nomor.
- **Antrean AI Global + Antrean Kirim WA Per Nomor**:
  - **1 Antrean AI Global** (`aiQueue.ts`): semua request generate AI dari seluruh nomor mengantre berurutan agar tidak bentrok atau terkena *rate limit*.
  - **Antrean Kirim WA Per Nomor** (`sendQueue.ts`): cooldown pengiriman berjalan independen per nomor tanpa saling memblokir.
- **Berjalan Tanpa Mode AI CS**:
  - Bot tidak membalas chat pelanggan secara otomatis; hanya mencatat percakapan untuk memicu jadwal follow-up.
  - Setiap layer (1–1440 menit / maks 24 jam) mendukung **Template Manual (`{nama}`)** atau **AI Kontekstual**.

## Cara Menjalankan

> Prasyarat: **Node.js >= 22** (menggunakan modul bawaan `node:sqlite`).

1. Install semua dependensi:
   ```bash
   npm run install:all
   ```

2. Jalankan mode development:
   ```bash
   npm run dev
   ```
   - Dashboard: `http://localhost:5175`
   - Server API: `http://localhost:3005`

3. Build & jalankan mode produksi:
   ```bash
   npm run build
   npm start
   ```
