import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Download,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { getSocket } from "../lib/socket";
import { api } from "../services/api";
import type { AccountListItem, ActivityLogEntry, ActivityLogResponse } from "../types";

interface Props {
  accounts: AccountListItem[];
  lockedAccountId?: number;
  onNotify: (msg: string, type?: "ok" | "err") => void;
}

const CATEGORY_LABELS: Record<string, { label: string; cls: string }> = {
  account: { label: "Akun CS", cls: "bg-blue-50 text-blue-700 border-blue-200" },
  settings: { label: "Pengaturan", cls: "bg-indigo-50 text-indigo-700 border-indigo-200" },
  rules: { label: "Aturan", cls: "bg-purple-50 text-purple-700 border-purple-200" },
  wa: { label: "WhatsApp", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  label: { label: "Label WA", cls: "bg-amber-50 text-amber-800 border-amber-200" },
  lead: { label: "Kontak", cls: "bg-cyan-50 text-cyan-700 border-cyan-200" },
  followup: { label: "Follow-Up", cls: "bg-teal-50 text-teal-700 border-teal-200" },
  ai: { label: "AI", cls: "bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200" },
  system: { label: "Sistem", cls: "bg-zinc-100 text-zinc-700 border-zinc-200" },
};

const ACTOR_LABELS: Record<string, { label: string; cls: string }> = {
  admin: { label: "Admin", cls: "bg-zinc-900 text-white" },
  bot: { label: "Bot", cls: "bg-emerald-600 text-white" },
  wa: { label: "WA", cls: "bg-sky-600 text-white" },
  system: { label: "Sistem", cls: "bg-zinc-500 text-white" },
};

function formatWibDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(ms));
}

export function ActivityLogPage({ accounts, lockedAccountId, onNotify }: Props) {
  const [data, setData] = useState<ActivityLogResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [accountId, setAccountId] = useState<string>(
    lockedAccountId !== undefined ? String(lockedAccountId) : "all"
  );
  const [category, setCategory] = useState<string>("all");
  const [actor, setActor] = useState<string>("all");
  const [page, setPage] = useState(1);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const effectiveAccountId =
    lockedAccountId !== undefined
      ? lockedAccountId
      : accountId !== "all"
        ? Number(accountId)
        : undefined;

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getActivityLogs({
        accountId: effectiveAccountId,
        category,
        actor,
        search: search.trim() || undefined,
        page,
        limit: 50,
      });
      setData(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal memuat Activity Log", "err");
    } finally {
      setLoading(false);
    }
  }, [actor, category, effectiveAccountId, onNotify, page, search]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadLogs();
    }, 150);
    return () => clearTimeout(timer);
  }, [loadLogs]);

  useEffect(() => {
    const socket = getSocket();
    const onNewActivity = (entry: ActivityLogEntry) => {
      if (page !== 1) return;
      if (effectiveAccountId !== undefined && entry.accountId !== effectiveAccountId) return;
      if (category !== "all" && entry.category !== category) return;
      if (actor !== "all" && entry.actor !== actor) return;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        const hay = `${entry.summary} ${entry.action} ${entry.phone ?? ""} ${entry.accountName ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return;
      }
      setData((prev) => {
        if (!prev) return prev;
        if (prev.logs.some((l) => l.id === entry.id)) return prev;
        return {
          ...prev,
          logs: [entry, ...prev.logs].slice(0, 50),
          total: prev.total + 1,
          stats: {
            ...prev.stats,
            totalStored: prev.stats.totalStored + 1,
            byCategory: {
              ...prev.stats.byCategory,
              [entry.category]: (prev.stats.byCategory[entry.category] ?? 0) + 1,
            },
            byActor: {
              ...prev.stats.byActor,
              [entry.actor]: (prev.stats.byActor[entry.actor] ?? 0) + 1,
            },
          },
        };
      });
    };
    socket.on("activity:new", onNewActivity);
    return () => {
      socket.off("activity:new", onNewActivity);
    };
  }, [actor, category, effectiveAccountId, page, search]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleExportJson = async () => {
    try {
      const allRes = await api.getActivityLogs({
        accountId: effectiveAccountId,
        category,
        actor,
        search: search.trim() || undefined,
        page: 1,
        limit: 200,
      });
      const blob = new Blob([JSON.stringify(allRes.logs, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `activity-logs-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify(`Export ${allRes.logs.length} log ke JSON berhasil`);
    } catch {
      onNotify("Gagal mengekspor Activity Log", "err");
    }
  };

  const handleClear = async () => {
    const msg =
      lockedAccountId !== undefined
        ? "Bersihkan riwayat Activity Log (JSON) hanya untuk akun ini?"
        : "Bersihkan seluruh riwayat Activity Log eksternal (JSON)?";
    if (!window.confirm(msg)) return;
    try {
      await api.clearActivityLogs(lockedAccountId);
      setPage(1);
      await loadLogs();
      onNotify("Activity Log dibersihkan");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal membersihkan log", "err");
    }
  };

  const stats = data?.stats;

  return (
    <div className="space-y-4">
      {/* Summary Cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs">
          <div className="text-xs font-medium text-zinc-500">Total Aktivitas (JSON)</div>
          <div className="font-mono-num mt-1 text-2xl font-bold text-zinc-900">
            {stats?.totalStored ?? 0}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-zinc-400" title={stats?.filePath}>
            File JSON eksternal terpisah dari DB
          </div>
        </div>
        <div className="rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs">
          <div className="text-xs font-medium text-zinc-500">Aksi Admin</div>
          <div className="font-mono-num mt-1 text-2xl font-bold text-zinc-900">
            {stats?.byActor?.admin ?? 0}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-400">Pengaturan, aturan, kontak</div>
        </div>
        <div className="rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs">
          <div className="text-xs font-medium text-zinc-500">Aksi Bot Follow-Up</div>
          <div className="font-mono-num mt-1 text-2xl font-bold text-emerald-700">
            {stats?.byActor?.bot ?? 0}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-400">Kirim, verifikasi, batalkan</div>
        </div>
        <div className="rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs">
          <div className="text-xs font-medium text-zinc-500">Event WhatsApp & Label</div>
          <div className="font-mono-num mt-1 text-2xl font-bold text-sky-700">
            {stats?.byActor?.wa ?? 0}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-400">Koneksi, label, LID mapping</div>
        </div>
      </div>

      {/* Filters & Actions */}
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Cari nomor HP, aksi, nama akun, atau isi perubahan..."
              className="w-full rounded-xl border border-zinc-200 bg-zinc-50/60 py-2 pr-3 pl-9 text-sm text-zinc-800 outline-none focus:border-emerald-500 focus:bg-white"
            />
          </div>

          {lockedAccountId === undefined ? (
            <select
              value={accountId}
              onChange={(e) => {
                setAccountId(e.target.value);
                setPage(1);
              }}
              className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 outline-none focus:border-emerald-500"
            >
              <option value="all">Semua Akun CS</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={String(acc.id)}>
                  {acc.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700">
              Terisolasi: account-{lockedAccountId}.json
            </span>
          )}

          <select
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setPage(1);
            }}
            className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 outline-none focus:border-emerald-500"
          >
            <option value="all">Semua Kategori</option>
            {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </select>

          <select
            value={actor}
            onChange={(e) => {
              setActor(e.target.value);
              setPage(1);
            }}
            className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 outline-none focus:border-emerald-500"
          >
            <option value="all">Semua Aktor</option>
            <option value="admin">Admin</option>
            <option value="bot">Bot</option>
            <option value="wa">WhatsApp</option>
            <option value="system">Sistem</option>
          </select>

          <button
            type="button"
            onClick={() => void loadLogs()}
            disabled={loading}
            className="btn-tactile inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>

          <button
            type="button"
            onClick={() => void handleExportJson()}
            className="btn-tactile inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
          >
            <Download className="h-3.5 w-3.5" />
            Export JSON
          </button>

          <button
            type="button"
            onClick={() => void handleClear()}
            className="btn-tactile inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 hover:bg-rose-100"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Bersihkan
          </button>
        </div>
      </div>

      {/* Activity Timeline List */}
      <div className="overflow-hidden rounded-2xl border border-zinc-200/80 bg-white shadow-xs">
        {data && data.logs.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <Activity className="h-9 w-9 text-zinc-300" />
            <p className="mt-2 text-sm font-medium text-zinc-600">
              Belum ada catatan aktivitas yang cocok dengan filter.
            </p>
            <p className="mt-0.5 text-xs text-zinc-400">
              Setiap perubahan pengaturan, label, status kontak, dan aksi bot akan tercatat di sini.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-zinc-100">
            {(data?.logs ?? []).map((entry) => {
              const catInfo = CATEGORY_LABELS[entry.category] ?? {
                label: entry.category,
                cls: "bg-zinc-100 text-zinc-700 border-zinc-200",
              };
              const actorInfo = ACTOR_LABELS[entry.actor] ?? {
                label: entry.actor,
                cls: "bg-zinc-600 text-white",
              };
              const hasDetail =
                entry.before !== undefined ||
                entry.after !== undefined ||
                entry.meta !== undefined;
              const isOpen = Boolean(expandedIds[entry.id]);

              return (
                <div key={entry.id} className="px-4 py-3 transition hover:bg-zinc-50/70">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase ${actorInfo.cls}`}
                        >
                          {actorInfo.label}
                        </span>
                        <span
                          className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${catInfo.cls}`}
                        >
                          {catInfo.label}
                        </span>
                        <span className="font-mono text-[11px] text-zinc-400">
                          {entry.action}
                        </span>
                        {entry.accountName && (
                          <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-700">
                            {entry.accountName}
                          </span>
                        )}
                        {entry.phone && (
                          <span className="font-mono text-[11px] text-zinc-500">
                            +{entry.phone}
                          </span>
                        )}
                      </div>
                      <p className="text-sm font-medium text-zinc-800">{entry.summary}</p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono-num text-[11px] text-zinc-400">
                        {formatWibDateTime(entry.timestamp)} WIB
                      </span>
                      {hasDetail && (
                        <button
                          type="button"
                          onClick={() => toggleExpand(entry.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-600 hover:bg-zinc-100"
                        >
                          {isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          Detail
                        </button>
                      )}
                    </div>
                  </div>

                  {hasDetail && isOpen && (
                    <div className="mt-2.5 grid gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50 p-3 text-xs sm:grid-cols-2">
                      {entry.before !== undefined && (
                        <div>
                          <div className="mb-1 text-[11px] font-semibold text-rose-700">
                            Sebelum
                          </div>
                          <pre className="max-h-48 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] text-zinc-700">
                            {JSON.stringify(entry.before, null, 2)}
                          </pre>
                        </div>
                      )}
                      {entry.after !== undefined && (
                        <div>
                          <div className="mb-1 text-[11px] font-semibold text-emerald-700">
                            Sesudah
                          </div>
                          <pre className="max-h-48 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] text-zinc-700">
                            {JSON.stringify(entry.after, null, 2)}
                          </pre>
                        </div>
                      )}
                      {entry.meta !== undefined && (
                        <div className="sm:col-span-2">
                          <div className="mb-1 text-[11px] font-semibold text-zinc-600">
                            Metadata
                          </div>
                          <pre className="max-h-40 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] text-zinc-700">
                            {JSON.stringify(entry.meta, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Pagination */}
        {data && data.totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-zinc-100 px-4 py-3 text-xs text-zinc-500">
            <span>
              Total {data.total} catatan • Halaman {data.page} / {data.totalPages}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
              >
                Prev
              </button>
              <button
                type="button"
                disabled={page >= data.totalPages}
                onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
                className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
