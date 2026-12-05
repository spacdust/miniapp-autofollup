import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Bot, Download, RefreshCw, Save, ShieldCheck, Upload } from "lucide-react";
import { api } from "../services/api";
import type { GlobalAiSettings } from "../types";

interface GlobalAiPageProps {
  onNotify: (msg: string, type?: "ok" | "err") => void;
}

export function GlobalAiPage({ onNotify }: GlobalAiPageProps) {
  const [data, setData] = useState<GlobalAiSettings | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com");
  const [model, setModel] = useState("deepseek-chat");
  const [cooldownMs, setCooldownMs] = useState("1000");
  const [models, setModels] = useState<string[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<{
    fileName: string;
    payload: unknown;
  } | null>(null);

  useEffect(() => {
    api.getGlobalSettings().then((res) => {
      setData(res);
      setBaseUrl(res.llm_base_url || "https://api.deepseek.com");
      setModel(res.llm_model || "deepseek-chat");
      setCooldownMs(res.ai_queue_cooldown_ms || "1000");
      if (res.has_llm_key) {
        api
          .detectGlobalModels({ baseUrl: res.llm_base_url || "https://api.deepseek.com" })
          .then((m) => setModels(m.models))
          .catch(() => {
            // ignore auto-detect failure on initial load
          });
      }
    });
  }, []);

  async function handleDetectModels() {
    setDetecting(true);
    try {
      const res = await api.detectGlobalModels({
        apiKey: apiKey.trim() || undefined,
        baseUrl: baseUrl.trim() || undefined,
      });
      setModels(res.models);
      if (res.models.length > 0 && !res.models.includes(model)) {
        setModel(res.models[0]);
      }
      onNotify(`Berhasil mendeteksi ${res.models.length} model`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal mendeteksi model", "err");
    } finally {
      setDetecting(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const updated = await api.updateGlobalSettings({
        ...(apiKey.trim() ? { llm_api_key: apiKey.trim() } : {}),
        llm_base_url: baseUrl,
        llm_model: model,
        ai_queue_cooldown_ms: Number(cooldownMs) || 1000,
      });
      setData(updated);
      setApiKey("");
      onNotify("Pengaturan AI Global berhasil disimpan");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal simpan AI Global", "err");
    } finally {
      setSaving(false);
    }
  }

  function handleSelectRestoreFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result ?? ""));
        setPendingRestore({ fileName: file.name, payload: parsed });
      } catch {
        onNotify("File JSON backup tidak valid", "err");
      }
    };
    reader.readAsText(file);
  }

  async function confirmRestore() {
    if (!pendingRestore) return;
    setRestoring(true);
    try {
      const res = await api.restoreBackup(pendingRestore.payload);
      setData(res.globalSettings);
      setBaseUrl(res.globalSettings.llm_base_url || "https://api.deepseek.com");
      setModel(res.globalSettings.llm_model || "deepseek-chat");
      setCooldownMs(res.globalSettings.ai_queue_cooldown_ms || "1000");
      setApiKey("");
      setPendingRestore(null);
      onNotify(
        `Konfigurasi AI Global & ${res.restoredAccounts} nomor berhasil di-restore`
      );
      if (res.globalSettings.has_llm_key) {
        api
          .detectGlobalModels({ baseUrl: res.globalSettings.llm_base_url })
          .then((m) => setModels(m.models))
          .catch(() => {
            // ignore
          });
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal restore konfigurasi", "err");
    } finally {
      setRestoring(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
        <div className="flex items-center gap-2 font-semibold">
          <ShieldCheck className="h-5 w-5 text-emerald-700" />
          Antrean AI Global (Anti-Bentrok Multi-Nomor)
        </div>
        <p className="mt-1 text-xs text-emerald-800">
          Semua nomor WhatsApp berbagi 1 antrean AI terpusat. Setiap request generate konten follow-up AI akan diproses berurutan dengan jeda antar request agar tidak bentrok atau terkena rate-limit API.
        </p>
      </div>

      <form
        onSubmit={handleSave}
        className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Bot className="h-5 w-5 text-sky-600" />
          <h2 className="text-base font-semibold text-slate-900">
            Konfigurasi LLM & Antrean AI Global
          </h2>
        </div>

        <div>
          <label className="text-xs font-medium text-slate-700">
            API Key LLM{" "}
            {data?.has_llm_key ? `(tersimpan: ${data.llm_api_key_masked})` : "(belum diisi)"}
          </label>
          <input
            type="password"
            placeholder="Masukkan API Key baru untuk mengganti / menyimpan"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <div>
          <label className="text-xs font-medium text-slate-700">
            Custom Endpoint / Base URL (OpenAI-compatible)
          </label>
          <div className="mt-1 flex gap-2">
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.deepseek.com atau https://api.openai.com/v1"
              className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={detecting}
              onClick={() => void handleDetectModels()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-700 hover:bg-sky-100 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${detecting ? "animate-spin" : ""}`} />
              {detecting ? "Mendeteksi..." : "Detek Model"}
            </button>
          </div>
        </div>

        <div>
          <label className="text-xs font-medium text-slate-700">
            Model {models.length > 0 ? `(${models.length} model terdeteksi)` : ""}
          </label>
          {models.length > 0 ? (
            <div className="mt-1 space-y-2">
              <select
                value={models.includes(model) ? model : "__custom__"}
                onChange={(e) => {
                  if (e.target.value !== "__custom__") {
                    setModel(e.target.value);
                  }
                }}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
              >
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
                {!models.includes(model) && <option value="__custom__">Custom: {model}</option>}
              </select>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="Atau ketik nama model manual"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-700 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          ) : (
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="Contoh: deepseek-chat / gpt-4o-mini (klik Detek Model di atas)"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            />
          )}
        </div>

        <div>
          <label className="text-xs font-medium text-slate-700">
            Jeda Antar Request AI Global (ms) — Antrean saat ini: {data?.aiQueueLength ?? 0}
          </label>
          <input
            type="number"
            min={0}
            max={15000}
            step={100}
            value={cooldownMs}
            onChange={(e) => setCooldownMs(e.target.value)}
            className="mt-1 w-48 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
          />
          <p className="mt-1 text-xs text-slate-500">
            Default 1000 ms (1 detik) antar panggilan API AI dari seluruh nomor.
          </p>
        </div>

        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {saving ? "Menyimpan..." : "Simpan Pengaturan AI Global"}
        </button>
      </form>

      {/* Backup & Restore Konfigurasi */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="border-b border-slate-100 pb-3">
          <h3 className="text-base font-semibold text-slate-900">
            Backup & Restore Konfigurasi
          </h3>
          <p className="mt-0.5 text-xs text-slate-500">
            Mencadangkan & memulihkan seluruh pengaturan (API Key AI, Custom Endpoint, Model yang dipilih, dan seluruh aturan/pengaturan tiap nomor).
          </p>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <a
            href="/api/settings/backup"
            download
            className="btn-tactile inline-flex items-center gap-1.5 rounded-xl bg-zinc-900 px-4 py-2 text-sm font-semibold text-white hover:bg-zinc-800"
          >
            <Download className="h-4 w-4" />
            Download Backup (.json)
          </a>

          <label className="btn-tactile inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50">
            <Upload className="h-4 w-4 text-emerald-600" />
            {restoring ? "Memulihkan..." : "Restore dari File (.json)"}
            <input
              type="file"
              accept="application/json,.json"
              className="hidden"
              disabled={restoring}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                handleSelectRestoreFile(f);
              }}
            />
          </label>
        </div>
      </div>

      {pendingRestore &&
        createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/45 p-4 backdrop-blur-[1px]">
            <div className="w-full max-w-sm space-y-4 rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl">
              <div className="space-y-1">
                <h3 className="text-base font-bold text-zinc-900">Restore Konfigurasi?</h3>
                <p className="text-xs leading-relaxed text-zinc-600">
                  Pengaturan AI Global (API Key, Endpoint, Model) dan aturan tiap nomor akan ditimpa menggunakan file{" "}
                  <strong>{pendingRestore.fileName}</strong>.
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingRestore(null)}
                  className="btn-tactile rounded-xl border border-zinc-300 px-3.5 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={restoring}
                  onClick={() => void confirmRestore()}
                  className="btn-tactile rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {restoring ? "Memulihkan..." : "Ya, Restore"}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
