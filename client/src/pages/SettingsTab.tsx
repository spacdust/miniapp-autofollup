import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, CheckCircle2, Copy, KeyRound, QrCode, RefreshCw, Save, Sliders, Smartphone, Trash2, WifiOff } from "lucide-react";
import { api } from "../services/api";
import type { Account, WaState } from "../types";

interface SettingsTabProps {
  account: Account;
  otherAccounts: Array<{ id: number; name: string }>;
  wa: WaState;
  canDeleteAccount: boolean;
  onSaved: () => void;
  onDeleted: () => void;
  onNotify: (msg: string, type?: "ok" | "err") => void;
}

export function SettingsTab({
  account,
  otherAccounts,
  wa,
  canDeleteAccount,
  onSaved,
  onDeleted,
  onNotify,
}: SettingsTabProps) {
  const [name, setName] = useState(account.name);
  const [csName, setCsName] = useState(account.cs_name || "");
  const [triggerMode, setTriggerMode] = useState<"after_outbound" | "after_any">(
    account.followup_trigger_mode
  );
  const [windowEnabled, setWindowEnabled] = useState(Boolean(account.followup_window_enabled));
  const [sendStart, setSendStart] = useState(account.followup_send_start || "08:00");
  const [sendEnd, setSendEnd] = useState(account.followup_send_end || "21:00");
  const [cooldownSec, setCooldownSec] = useState(String(account.followup_cooldown_seconds ?? 8));
  const [resetOnCustomerReply, setResetOnCustomerReply] = useState(
    account.reset_on_customer_reply !== 0
  );
  const [autoDoneAfterLastLayer, setAutoDoneAfterLastLayer] = useState(
    account.auto_done_after_last_layer !== 0
  );
  const [skipLabeledLeads, setSkipLabeledLeads] = useState(
    account.skip_labeled_leads !== 0
  );
  const [businessContext, setBusinessContext] = useState(account.business_context || "");
  const [saving, setSaving] = useState(false);
  const [waBusy, setWaBusy] = useState(false);
  const [copySourceId, setCopySourceId] = useState<string>(
    otherAccounts[0] ? String(otherAccounts[0].id) : ""
  );
  const [copying, setCopying] = useState(false);
  const [loginMethod, setLoginMethod] = useState<"qr" | "pairing">("qr");
  const [pairingPhone, setPairingPhone] = useState("");
  const [pairingBusy, setPairingBusy] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    setName(account.name);
    setCsName(account.cs_name || "");
    setTriggerMode(account.followup_trigger_mode === "after_any" ? "after_any" : "after_outbound");
    setWindowEnabled(Boolean(account.followup_window_enabled));
    setSendStart(account.followup_send_start || "08:00");
    setSendEnd(account.followup_send_end || "21:00");
    setCooldownSec(String(account.followup_cooldown_seconds ?? 8));
    setResetOnCustomerReply(account.reset_on_customer_reply !== 0);
    setAutoDoneAfterLastLayer(account.auto_done_after_last_layer !== 0);
    setSkipLabeledLeads(account.skip_labeled_leads !== 0);
    setBusinessContext(account.business_context || "");
    setCopySourceId(otherAccounts[0] ? String(otherAccounts[0].id) : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.id]);

  async function handleCopyFromOther() {
    const srcId = Number(copySourceId);
    if (!srcId) return;
    setCopying(true);
    try {
      const res = await api.copyAccountSettings(account.id, srcId);
      const copied = res.account;
      setCsName(copied.cs_name || "");
      setTriggerMode(copied.followup_trigger_mode === "after_any" ? "after_any" : "after_outbound");
      setWindowEnabled(Boolean(copied.followup_window_enabled));
      setSendStart(copied.followup_send_start || "08:00");
      setSendEnd(copied.followup_send_end || "21:00");
      setCooldownSec(String(copied.followup_cooldown_seconds ?? 8));
      setResetOnCustomerReply(copied.reset_on_customer_reply !== 0);
      setAutoDoneAfterLastLayer(copied.auto_done_after_last_layer !== 0);
      setSkipLabeledLeads(copied.skip_labeled_leads !== 0);
      setBusinessContext(copied.business_context || "");
      onNotify("Pengaturan & aturan layer berhasil disalin");
      onSaved();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal menyalin pengaturan", "err");
    } finally {
      setCopying(false);
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.updateAccount(account.id, {
        name,
        cs_name: csName,
        followup_trigger_mode: triggerMode,
        followup_window_enabled: windowEnabled,
        followup_send_start: sendStart,
        followup_send_end: sendEnd,
        followup_cooldown_seconds: Number(cooldownSec) || 8,
        reset_on_customer_reply: resetOnCustomerReply,
        auto_done_after_last_layer: autoDoneAfterLastLayer,
        skip_labeled_leads: skipLabeledLeads,
        business_context: businessContext,
      });
      onNotify("Pengaturan nomor berhasil disimpan");
      onSaved();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal simpan pengaturan", "err");
    } finally {
      setSaving(false);
    }
  }

  async function handleWaAction(fn: () => Promise<unknown>, msg: string) {
    setWaBusy(true);
    try {
      await fn();
      onNotify(msg);
      onSaved();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Aksi WA gagal", "err");
    } finally {
      setWaBusy(false);
    }
  }

  async function handleDeleteAccount() {
    if (!canDeleteAccount) return;
    if (!window.confirm(`Hapus nomor "${account.name}" beserta semua data chat & log-nya?`)) {
      return;
    }
    try {
      await api.deleteAccount(account.id);
      onNotify("Nomor berhasil dihapus");
      onDeleted();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal menghapus nomor", "err");
    }
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      {/* WhatsApp Pairing */}
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs">
        <div className="flex items-center gap-2 border-b border-zinc-100 pb-3.5">
          <Smartphone className="h-5 w-5 text-emerald-600" />
          <h2 className="text-base font-bold text-zinc-900">
            Koneksi WhatsApp — {account.name}
          </h2>
        </div>

        <div className="mt-4 space-y-4">
          <div className="flex items-center justify-between rounded-xl border border-zinc-200/80 bg-zinc-50 px-3.5 py-3 text-sm">
            <span className="text-zinc-600">Status Perangkat</span>
            <span
              className={`font-semibold ${
                wa.status === "connected"
                  ? "text-emerald-700"
                  : wa.status === "qr"
                    ? "text-amber-600"
                    : "text-zinc-600"
              }`}
            >
              {wa.status === "connected"
                ? `Terhubung (+${wa.phone || ""})`
                : wa.status === "qr"
                  ? "Menunggu Scan QR"
                  : wa.status === "connecting"
                    ? "Menghubungkan..."
                    : "Terputus"}
            </span>
          </div>

          {wa.status === "connected" && (
            <div className="flex items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5 text-sm text-emerald-900">
              <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
              <div>
                <div className="font-semibold">{wa.name || "WhatsApp Aktif"}</div>
                <div className="font-mono-num text-xs text-emerald-700">+{wa.phone}</div>
              </div>
            </div>
          )}

          {wa.status !== "connected" && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 rounded-xl border border-zinc-200 bg-zinc-100/80 p-1 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setLoginMethod("qr")}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 transition ${
                    loginMethod === "qr"
                      ? "bg-white text-zinc-900 shadow-xs"
                      : "text-zinc-600 hover:text-zinc-900"
                  }`}
                >
                  <QrCode className="h-3.5 w-3.5" />
                  Scan QR
                </button>
                <button
                  type="button"
                  onClick={() => setLoginMethod("pairing")}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 transition ${
                    loginMethod === "pairing"
                      ? "bg-white text-zinc-900 shadow-xs"
                      : "text-zinc-600 hover:text-zinc-900"
                  }`}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Kode Pairing (No. HP)
                </button>
              </div>

              {loginMethod === "qr" ? (
                wa.status === "qr" &&
                wa.qr && (
                  <div className="flex flex-col items-center gap-3 rounded-2xl border border-zinc-200 bg-white p-6">
                    <QRCodeSVG value={wa.qr} size={210} />
                    <p className="max-w-xs text-center text-xs leading-relaxed text-zinc-500">
                      Buka WhatsApp di HP → <strong>Perangkat Tertaut</strong> →{" "}
                      <strong>Tautkan Perangkat</strong> → Scan QR di atas.
                    </p>
                  </div>
                )
              ) : (
                <div className="space-y-3 rounded-2xl border border-zinc-200 bg-zinc-50/70 p-4">
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!pairingPhone.trim()) return;
                      setPairingBusy(true);
                      try {
                        await api.requestPairingCode(account.id, pairingPhone.trim());
                        onNotify("Kode pairing dibuat! Masukkan ke WhatsApp di HP.");
                        onSaved();
                      } catch (err) {
                        onNotify(
                          err instanceof Error ? err.message : "Gagal membuat kode pairing",
                          "err"
                        );
                      } finally {
                        setPairingBusy(false);
                      }
                    }}
                    className="flex flex-col gap-2 sm:flex-row"
                  >
                    <input
                      type="text"
                      required
                      placeholder="081234567890 atau 6281234567890"
                      value={pairingPhone}
                      onChange={(e) => setPairingPhone(e.target.value)}
                      className="font-mono-num min-w-0 flex-1 rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={pairingBusy || !pairingPhone.trim()}
                      className="btn-tactile inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <KeyRound className="h-4 w-4" />
                      {pairingBusy ? "Memproses..." : "Minta Kode"}
                    </button>
                  </form>

                  {wa.pairingCode && (
                    <div className="flex flex-col items-center gap-2 rounded-xl border border-emerald-200 bg-white p-4 text-center">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                        Kode Pairing WhatsApp
                      </div>
                      <div className="font-mono-num text-2xl font-bold tracking-[0.2em] text-emerald-700">
                        {wa.pairingCode.length === 8
                          ? `${wa.pairingCode.slice(0, 4)}-${wa.pairingCode.slice(4)}`
                          : wa.pairingCode}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(wa.pairingCode ?? "");
                          setCopiedCode(true);
                          setTimeout(() => setCopiedCode(false), 2000);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                      >
                        {copiedCode ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-600" />
                            Tersalin
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            Salin Kode
                          </>
                        )}
                      </button>
                      <p className="max-w-xs text-xs leading-relaxed text-zinc-500">
                        Buka WhatsApp di HP → <strong>Perangkat Tertaut</strong> →{" "}
                        <strong>Tautkan Perangkat</strong> → pilih{" "}
                        <strong>Tautkan dengan nomor telepon saja</strong> → masukkan kode di atas.
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            {wa.status === "disconnected" && (
              <button
                type="button"
                disabled={waBusy}
                onClick={() =>
                  void handleWaAction(() => api.connectWa(account.id), "Menghubungkan WhatsApp...")
                }
                className="btn-tactile inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
                Hubungkan WA
              </button>
            )}
            {wa.status === "connected" && (
              <>
                <button
                  type="button"
                  disabled={waBusy}
                  onClick={() =>
                    void handleWaAction(
                      () => api.syncWaLabels(account.id),
                      "Sinkronisasi label dari HP utama selesai"
                    )
                  }
                  className="btn-tactile inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                >
                  <RefreshCw className="h-4 w-4" />
                  Sinkron Label WA
                </button>
                <button
                  type="button"
                  disabled={waBusy}
                  onClick={() =>
                    void handleWaAction(() => api.disconnectWa(account.id), "WhatsApp diputus")
                  }
                  className="btn-tactile inline-flex items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                >
                  <WifiOff className="h-4 w-4" />
                  Putuskan
                </button>
              </>
            )}
            <button
              type="button"
              disabled={waBusy}
              onClick={() =>
                void handleWaAction(
                  () => api.resetWa(account.id),
                  "Sesi WhatsApp direset, QR baru akan muncul"
                )
              }
              className="btn-tactile inline-flex items-center gap-1.5 rounded-xl border border-red-200 bg-white px-4 py-2 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
            >
              <RefreshCw className="h-4 w-4" />
              Reset Sesi & QR Baru
            </button>
          </div>
        </div>
      </div>

      {/* Per-account Follow-Up Settings */}
      <form
        onSubmit={handleSaveSettings}
        className="space-y-4 rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs"
      >
        <div className="flex items-center justify-between border-b border-zinc-100 pb-3.5">
          <div className="flex items-center gap-2">
            <Sliders className="h-5 w-5 text-zinc-700" />
            <h2 className="text-base font-bold text-zinc-900">Pengaturan Nomor Ini</h2>
          </div>
          {canDeleteAccount && (
            <button
              type="button"
              onClick={() => void handleDeleteAccount()}
              className="btn-tactile inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Hapus Nomor
            </button>
          )}
        </div>

        {otherAccounts.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200/80 bg-emerald-50/50 p-3">
            <div className="text-xs text-emerald-950">
              <span className="font-semibold">Ambil dari Nomor Lain:</span>{" "}
              <span className="text-emerald-800">salin aturan layer &amp; semua pengaturan.</span>
            </div>
            <div className="flex items-center gap-2">
              <select
                value={copySourceId}
                onChange={(e) => setCopySourceId(e.target.value)}
                className="rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-800 focus:border-emerald-600 focus:outline-none"
              >
                {otherAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={copying || !copySourceId}
                onClick={() => void handleCopyFromOther()}
                className="btn-tactile inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <Copy className="h-3.5 w-3.5" />
                {copying ? "Menyalin..." : "Ambil"}
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-700">Label / Nama Nomor</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-zinc-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-700">
              Nama CS (untuk AI Kontekstual)
            </label>
            <input
              type="text"
              value={csName}
              onChange={(e) => setCsName(e.target.value)}
              placeholder="Contoh: Anin"
              className="w-full rounded-xl border border-zinc-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
            />
            <p className="text-[11px] text-zinc-500">
              AI akan menyebut diri dengan nama ini (tanpa kata &quot;saya&quot;/&quot;aku&quot;).
            </p>
          </div>
        </div>

        <div className="space-y-2">
          <label className="text-xs font-medium text-zinc-700">Pemicu Auto Follow-Up</label>
          <div className="grid grid-cols-1 gap-2">
            <button
              type="button"
              onClick={() => setTriggerMode("after_outbound")}
              className={`rounded-xl border p-3 text-left transition ${
                triggerMode === "after_outbound"
                  ? "border-emerald-600 bg-emerald-50/70 ring-1 ring-emerald-600/20"
                  : "border-zinc-200 bg-white hover:bg-zinc-50"
              }`}
            >
              <div className="text-xs font-semibold text-zinc-900">
                Setelah balasan kita belum dibalas pelanggan
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                Follow-up jalan jika pesan terakhir dari Admin/Follow-Up dan pelanggan belum membalas.
              </div>
            </button>
            <button
              type="button"
              onClick={() => setTriggerMode("after_any")}
              className={`rounded-xl border p-3 text-left transition ${
                triggerMode === "after_any"
                  ? "border-emerald-600 bg-emerald-50/70 ring-1 ring-emerald-600/20"
                  : "border-zinc-200 bg-white hover:bg-zinc-50"
              }`}
            >
              <div className="text-xs font-semibold text-zinc-900">
                Semua chat yang diam melewati batas waktu
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                Termasuk chat masuk dari pelanggan yang belum sempat dibalas.
              </div>
            </button>
          </div>
        </div>

        <div className="space-y-4 rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3.5">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-700">
              Jeda Antar Kirim Follow-Up (detik)
            </label>
            <div className="flex items-center gap-3">
              <input
                type="number"
                min={0}
                max={120}
                value={cooldownSec}
                onChange={(e) => setCooldownSec(e.target.value)}
                className="font-mono-num w-28 rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
              />
              <span className="text-xs text-zinc-500">
                Jeda aman antar pesan saat ada beberapa target jatuh tempo bersamaan, agar tidak dianggap spam oleh WhatsApp.
              </span>
            </div>
          </div>

          <div className="space-y-2 border-t border-zinc-200/70 pt-3">
            <label className="flex items-center gap-2 text-xs font-medium text-zinc-700">
              <input
                type="checkbox"
                checked={windowEnabled}
                onChange={(e) => setWindowEnabled(e.target.checked)}
                className="rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
              />
              Batasi Jam Kirim (WIB)
            </label>
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
              <input
                type="time"
                disabled={!windowEnabled}
                value={sendStart}
                onChange={(e) => setSendStart(e.target.value)}
                className="font-mono-num min-w-0 rounded-xl border border-zinc-300 bg-white px-3 py-1.5 text-sm disabled:bg-zinc-100 disabled:text-zinc-400"
              />
              <span className="text-xs font-medium text-zinc-400">s/d</span>
              <input
                type="time"
                disabled={!windowEnabled}
                value={sendEnd}
                onChange={(e) => setSendEnd(e.target.value)}
                className="font-mono-num min-w-0 rounded-xl border border-zinc-300 bg-white px-3 py-1.5 text-sm disabled:bg-zinc-100 disabled:text-zinc-400"
              />
            </div>
          </div>

          <div className="space-y-1 border-t border-zinc-200/70 pt-3">
            <label className="flex items-center gap-2 text-xs font-medium text-zinc-800">
              <input
                type="checkbox"
                checked={resetOnCustomerReply}
                onChange={(e) => setResetOnCustomerReply(e.target.checked)}
                className="rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
              />
              Reset Layer ke Awal saat Customer Membalas
            </label>
            <p className="pl-6 text-[11px] leading-relaxed text-zinc-500">
              Jika aktif, hitungan layer kembali ke Layer 1 saat customer membalas (balasan admin tidak mereset layer). Jika nonaktif, hitungan layer tetap lanjut ke layer berikutnya.
            </p>
          </div>

          <div className="space-y-1 border-t border-zinc-200/70 pt-3">
            <label className="flex items-center gap-2 text-xs font-medium text-zinc-800">
              <input
                type="checkbox"
                checked={autoDoneAfterLastLayer}
                onChange={(e) => setAutoDoneAfterLastLayer(e.target.checked)}
                className="rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
              />
              Otomatis Tandai Selesai Setelah Semua Layer Terkirim
            </label>
            <p className="pl-6 text-[11px] leading-relaxed text-zinc-500">
              Jika aktif, kontak otomatis berpindah ke status Selesai setelah layer terakhir terkirim agar daftar antrean Aktif tetap bersih.
            </p>
          </div>

          <div className="space-y-1 border-t border-zinc-200/70 pt-3">
            <label className="flex items-center gap-2 text-xs font-medium text-zinc-800">
              <input
                type="checkbox"
                checked={skipLabeledLeads}
                onChange={(e) => setSkipLabeledLeads(e.target.checked)}
                className="rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
              />
              Hanya Follow-Up Nomor Tanpa Label WhatsApp
            </label>
            <p className="pl-6 text-[11px] leading-relaxed text-zinc-500">
              Jika aktif, nomor yang memiliki label/daftar WhatsApp Business apa pun tidak akan difollow-up otomatis.
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="text-xs font-medium text-zinc-700">
            Konteks Bisnis / Produk Nomor Ini (untuk layer AI Kontekstual)
          </label>
          <textarea
            rows={3}
            value={businessContext}
            onChange={(e) => setBusinessContext(e.target.value)}
            placeholder="Contoh: Nomor ini khusus jualan Durian Kupas Jabodetabek, promo gratis ongkir min 2 box."
            className="w-full rounded-xl border border-zinc-300 p-3 text-sm focus:border-emerald-600 focus:outline-none"
          />
        </div>

        <button
          type="submit"
          disabled={saving}
          className="btn-tactile inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {saving ? "Menyimpan..." : "Simpan Pengaturan Nomor"}
        </button>
      </form>
    </div>
  );
}
