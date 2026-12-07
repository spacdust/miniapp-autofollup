import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot, FileText, ImagePlus, Plus, Save, Sparkles, Trash2, X } from "lucide-react";
import { api } from "../services/api";
import type { FollowUpLayerRule } from "../types";

interface RulesTabProps {
  accountId: number;
  rules: FollowUpLayerRule[];
  hasLlmKey: boolean;
  onSaved: () => void;
  onNotify: (msg: string, type?: "ok" | "err") => void;
}

const DELAY_PRESETS = [
  { label: "15m", value: 15 },
  { label: "30m", value: 30 },
  { label: "1j", value: 60 },
  { label: "3j", value: 180 },
  { label: "6j", value: 360 },
  { label: "12j", value: 720 },
  { label: "1h", value: 1440 },
  { label: "2h", value: 2880 },
  { label: "3h", value: 4320 },
  { label: "7h", value: 10080 },
];

function formatDelayLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} menit`;
  if (minutes >= 1440) {
    const d = Math.floor(minutes / 1440);
    const remH = Math.floor((minutes % 1440) / 60);
    return remH > 0 ? `${d} hari ${remH} jam` : `${d} hari`;
  }
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h} jam ${m} mnt` : `${h} jam`;
}

export function RulesTab({ accountId, rules, hasLlmKey, onSaved, onNotify }: RulesTabProps) {
  const [draft, setDraft] = useState<FollowUpLayerRule[]>(rules);
  const [saving, setSaving] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [uploadingIdx, setUploadingIdx] = useState<number | null>(null);
  const [confirmDeleteIdx, setConfirmDeleteIdx] = useState<number | null>(null);
  const lastAccountIdRef = useRef<number>(accountId);
  const lastRulesJsonRef = useRef<string>(JSON.stringify(rules));

  useEffect(() => {
    const incomingJson = JSON.stringify(rules);
    if (accountId !== lastAccountIdRef.current) {
      lastAccountIdRef.current = accountId;
      lastRulesJsonRef.current = incomingJson;
      setDraft(rules);
      setPreviewText(null);
      return;
    }
    if (incomingJson !== lastRulesJsonRef.current) {
      const isDirty = JSON.stringify(draft) !== lastRulesJsonRef.current;
      lastRulesJsonRef.current = incomingJson;
      if (!isDirty) {
        setDraft(rules);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, rules]);

  const hasUnsavedChanges = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(rules),
    [draft, rules]
  );

  function addLayer() {
    const lastDelay = draft[draft.length - 1]?.delayMinutes ?? 30;
    const nextDelay = Math.min(10080, lastDelay + 60);
    setDraft([
      ...draft,
      {
        id: `layer-${Date.now()}`,
        delayMinutes: nextDelay,
        mode: "manual",
        message: "Halo Kak {nama} 😊 Apakah ada yang bisa kami bantu lagi?",
      },
    ]);
  }

  function updateLayer(index: number, patch: Partial<FollowUpLayerRule>) {
    setDraft((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item))
    );
  }

  function removeLayer(index: number) {
    setDraft((prev) => prev.filter((_, idx) => idx !== index));
  }

  function handleUploadImage(index: number, file: File | undefined) {
    if (!file) return;
    setUploadingIdx(index);
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const dataUrl = String(reader.result ?? "");
        const res = await api.uploadImage(dataUrl, file.name);
        updateLayer(index, { imageUrl: res.imageUrl });
        onNotify("Gambar berhasil dilampirkan (klik Simpan Aturan untuk menerapkan)");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Gagal upload gambar", "err");
      } finally {
        setUploadingIdx(null);
      }
    };
    reader.onerror = () => {
      setUploadingIdx(null);
      onNotify("Gagal membaca file gambar", "err");
    };
    reader.readAsDataURL(file);
  }

  async function handleSave() {
    setSaving(true);
    try {
      await api.updateAccount(accountId, { auto_followup_rules: draft });
      onNotify("Aturan auto follow-up nomor ini disimpan");
      onSaved();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal menyimpan aturan", "err");
    } finally {
      setSaving(false);
    }
  }

  async function handlePreviewAi(index: number) {
    setPreviewIdx(index);
    setPreviewText(null);
    try {
      const res = await api.previewAi(accountId, {
        layerIndex: index,
        guideline: draft[index]?.message,
      });
      setPreviewText(res.text);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal preview AI", "err");
    } finally {
      setPreviewIdx(null);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold text-zinc-900">
              Alur Follow-Up Bertahap (Maks 7 Hari / 1 Minggu)
            </h2>
            {hasUnsavedChanges && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                Belum disimpan
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">
            Berjalan otomatis tanpa mode AI CS menyala. Tiap layer bisa memakai Template Manual, AI Kontekstual, dan gambar.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={addLayer}
            className="btn-tactile inline-flex items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50"
          >
            <Plus className="h-4 w-4" />
            Tambah Layer
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className={`btn-tactile inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${
              hasUnsavedChanges
                ? "bg-emerald-600 shadow-xs hover:bg-emerald-700"
                : "bg-zinc-900 hover:bg-zinc-800"
            }`}
          >
            <Save className="h-4 w-4" />
            {saving ? "Menyimpan..." : "Simpan Aturan"}
          </button>
        </div>
      </div>

      {!hasLlmKey && draft.some((r) => r.mode === "ai") && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
          Ada layer yang menggunakan mode <strong>AI Kontekstual</strong>, tetapi API Key LLM belum diisi di menu <strong>Pengaturan AI Global</strong>. Jika belum diisi, sistem akan memakai pesan fallback aman.
        </div>
      )}

      {previewText && (
        <div className="rounded-2xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-950">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wide text-sky-700">
              Preview Hasil AI
            </span>
            <button
              type="button"
              onClick={() => setPreviewText(null)}
              className="text-xs font-medium text-sky-700 hover:underline"
            >
              Tutup
            </button>
          </div>
          <p className="whitespace-pre-wrap leading-relaxed">{previewText}</p>
        </div>
      )}

      {draft.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-300 bg-white p-10 text-center text-sm text-zinc-500">
          Belum ada layer follow-up. Klik <strong>Tambah Layer</strong> untuk membuat jadwal pertama.
        </div>
      ) : (
        <div className="relative space-y-4">
          {draft.map((rule, idx) => (
            <div key={rule.id} className="relative flex gap-3 sm:gap-4">
              {/* Timeline marker */}
              <div className="hidden flex-col items-center sm:flex">
                <div className="font-mono-num flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-xs font-bold text-white">
                  {idx + 1}
                </div>
                {idx < draft.length - 1 && (
                  <div className="my-1 w-0.5 flex-1 bg-zinc-200" />
                )}
              </div>

              <div className="flex-1 rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-100 pb-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="rounded-lg bg-zinc-900 px-2.5 py-1 text-xs font-semibold text-white sm:hidden">
                      Layer #{idx + 1}
                    </span>
                    <div className="flex items-center gap-2">
                      <label className="text-xs font-medium text-zinc-600">Delay:</label>
                      <input
                        type="number"
                        min={1}
                        max={10080}
                        value={rule.delayMinutes}
                        onChange={(e) =>
                          updateLayer(idx, {
                            delayMinutes: Math.min(10080, Math.max(1, Number(e.target.value) || 1)),
                          })
                        }
                        className="font-mono-num w-20 rounded-lg border border-zinc-300 px-2.5 py-1 text-sm font-medium focus:border-emerald-600 focus:outline-none"
                      />
                      <span className="text-xs font-medium text-zinc-500">
                        mnt ({formatDelayLabel(rule.delayMinutes)})
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      {DELAY_PRESETS.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          onClick={() => updateLayer(idx, { delayMinutes: preset.value })}
                          className={`font-mono-num rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                            rule.delayMinutes === preset.value
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200"
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <div className="flex rounded-xl border border-zinc-200 bg-zinc-100 p-0.5 text-xs font-medium">
                      <button
                        type="button"
                        onClick={() => updateLayer(idx, { mode: "manual" })}
                        className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 transition ${
                          rule.mode === "manual"
                            ? "bg-white text-zinc-900 shadow-xs"
                            : "text-zinc-600"
                        }`}
                      >
                        <FileText className="h-3.5 w-3.5" />
                        Manual
                      </button>
                      <button
                        type="button"
                        onClick={() => updateLayer(idx, { mode: "ai" })}
                        className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 transition ${
                          rule.mode === "ai"
                            ? "bg-white text-emerald-700 shadow-xs"
                            : "text-zinc-600"
                        }`}
                      >
                        <Bot className="h-3.5 w-3.5" />
                        AI Kontekstual
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => setConfirmDeleteIdx(idx)}
                      className="btn-tactile rounded-lg border border-red-200 p-1.5 text-red-600 hover:bg-red-50"
                      title="Hapus Layer"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                <div className="mt-3 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-zinc-600">
                      {rule.mode === "manual"
                        ? "Isi Pesan Template (gunakan {nama} untuk nama pelanggan)"
                        : "Arahan / Prompt Singkat untuk AI (opsional — AI membaca riwayat chat terakhir)"}
                    </label>
                    {rule.mode === "ai" && (
                      <button
                        type="button"
                        disabled={previewIdx === idx}
                        onClick={() => void handlePreviewAi(idx)}
                        className="btn-tactile inline-flex items-center gap-1 rounded-lg bg-sky-50 px-2.5 py-1 text-xs font-semibold text-sky-700 hover:bg-sky-100 disabled:opacity-50"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {previewIdx === idx ? "Generating..." : "Uji Preview AI"}
                      </button>
                    )}
                  </div>

                  <textarea
                    rows={3}
                    value={rule.message}
                    onChange={(e) => updateLayer(idx, { message: e.target.value })}
                    placeholder={
                      rule.mode === "manual"
                        ? "Contoh: Halo Kak {nama} 😊 Bagaimana, apakah masih ada yang ingin ditanyakan?"
                        : "Contoh: Tanyakan dengan ramah apakah jadi order hari ini, sesuaikan dengan pertanyaan terakhirnya."
                    }
                    className="w-full rounded-xl border border-zinc-300 p-3 text-sm leading-relaxed focus:border-emerald-600 focus:outline-none"
                  />

                  <div className="flex flex-wrap items-center gap-3">
                    <label className="btn-tactile inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100">
                      <ImagePlus className="h-3.5 w-3.5 text-emerald-600" />
                      {uploadingIdx === idx
                        ? "Mengunggah..."
                        : rule.imageUrl
                          ? "Ganti Gambar"
                          : "Lampirkan Gambar"}
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="hidden"
                        disabled={uploadingIdx === idx}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = "";
                          handleUploadImage(idx, f);
                        }}
                      />
                    </label>

                    {rule.imageUrl && (
                      <div className="flex items-center gap-2 rounded-xl border border-zinc-200 bg-zinc-50 p-1.5">
                        <img
                          src={rule.imageUrl}
                          alt={`Layer ${idx + 1}`}
                          className="h-10 w-10 rounded-lg object-cover"
                        />
                        <span className="max-w-44 truncate text-xs font-medium text-zinc-600">
                          Gambar terlampir
                        </span>
                        <button
                          type="button"
                          onClick={() => updateLayer(idx, { imageUrl: undefined })}
                          className="rounded-md p-1 text-zinc-400 hover:bg-white hover:text-red-600"
                          title="Hapus gambar"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {confirmDeleteIdx !== null &&
        createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/45 p-4 backdrop-blur-[1px]">
            <div className="w-full max-w-sm space-y-4 rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl">
              <div className="space-y-1">
                <h3 className="text-base font-bold text-zinc-900">
                  Hapus Layer #{confirmDeleteIdx + 1}?
                </h3>
                <p className="text-xs leading-relaxed text-zinc-600">
                  Layer ini akan dihapus dari daftar aturan (jangan lupa klik{" "}
                  <strong>Simpan Aturan</strong> setelahnya).
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDeleteIdx(null)}
                  className="btn-tactile rounded-xl border border-zinc-300 px-3.5 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                >
                  Batal
                </button>
                <button
                  type="button"
                  onClick={() => {
                    removeLayer(confirmDeleteIdx);
                    setConfirmDeleteIdx(null);
                  }}
                  className="btn-tactile rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700"
                >
                  Ya, Hapus
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
