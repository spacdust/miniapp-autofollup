import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Filter,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Search,
  Send,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import { LeadAvatar } from "../components/LeadAvatar";
import { api } from "../services/api";
import type { Account, AccountOverview, FollowUpLayerRule, Lead } from "../types";

type QueueFilterType = "ALL" | "PENDING" | "ACTIVE" | "LABELED" | "PAUSED" | "DONE";

interface DashboardTabProps {
  accountId: number;
  overview: AccountOverview | null;
  leads: Lead[];
  rules: FollowUpLayerRule[];
  filter?: QueueFilterType;
  onFilterChange?: (next: QueueFilterType) => void;
  onRefresh: () => void;
  onOpenChat: (leadId: number) => void;
  onGoToSettings: () => void;
  onNotify: (msg: string, type?: "ok" | "err") => void;
}

type SortKey = "latest" | "oldest" | "next_due" | "name_asc" | "step_desc";
type DateRangeKey = "all" | "today" | "7d" | "30d";

function parseSqliteUtcMs(isoLike: string | null | undefined): number | null {
  if (!isoLike) return null;
  const normalized = isoLike.includes("T") ? isoLike : `${isoLike.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function formatDurationMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} mnt`;
  if (minutes >= 1440) {
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    return h > 0 ? `${d}h ${h}j` : `${d} hari`;
  }
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}j ${m}m` : `${h} jam`;
}

function formatWibShort(isoLike: string | null | undefined): string {
  const ms = parseSqliteUtcMs(isoLike);
  if (ms === null) return "—";
  return new Date(ms).toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getNextDueMs(
  lead: Lead,
  rules: FollowUpLayerRule[],
  account?: Account | null
): number {
  if (lead.status === "PENDING") return Number.MAX_SAFE_INTEGER;
  if (lead.status === "DONE" || lead.is_paused) return Number.MAX_SAFE_INTEGER;
  if (account?.skip_labeled_leads !== 0 && (lead.labels?.length ?? 0) > 0) {
    return Number.MAX_SAFE_INTEGER;
  }
  if (account?.followup_trigger_mode === "after_outbound" && lead.last_sender === "customer") {
    return Number.MAX_SAFE_INTEGER - 1;
  }
  if (lead.followup_step >= rules.length) return Number.MAX_SAFE_INTEGER;
  const rule = rules[lead.followup_step];
  const refIso =
    lead.followup_step === 0
      ? lead.last_message_at
      : (lead.last_followup_at ?? lead.last_message_at);
  const refMs = parseSqliteUtcMs(refIso);
  if (refMs === null) return Number.MAX_SAFE_INTEGER;
  return refMs + rule.delayMinutes * 60_000;
}

function getNextScheduleInfo(
  lead: Lead,
  rules: FollowUpLayerRule[],
  account?: Account | null
): { label: string; tone: "ready" | "waiting" | "paused" | "done" } {
  if (lead.status === "PENDING") return { label: "Menunggu verifikasi label", tone: "waiting" };
  if (lead.status === "DONE") return { label: "Selesai", tone: "done" };
  if (lead.is_paused) return { label: "Dijeda", tone: "paused" };
  if (rules.length === 0) return { label: "Belum ada aturan", tone: "waiting" };
  if (lead.followup_step >= rules.length) {
    return { label: "Semua layer terkirim", tone: "done" };
  }
  if (account && !account.auto_followup_enabled) {
    return { label: "Auto FU Nonaktif", tone: "paused" };
  }
  if (account?.skip_labeled_leads !== 0 && (lead.labels?.length ?? 0) > 0) {
    return { label: "Ada Label (Dilewati)", tone: "done" };
  }
  if (account?.followup_trigger_mode === "after_outbound" && lead.last_sender === "customer") {
    return { label: "Menunggu balasan admin", tone: "done" };
  }

  const rule = rules[lead.followup_step];
  const refIso =
    lead.followup_step === 0
      ? lead.last_message_at
      : (lead.last_followup_at ?? lead.last_message_at);
  const refMs = parseSqliteUtcMs(refIso);
  if (refMs === null) return { label: "Menunggu chat", tone: "waiting" };

  const targetMs = refMs + rule.delayMinutes * 60_000;
  const diffMin = Math.ceil((targetMs - Date.now()) / 60_000);
  if (diffMin <= 0) {
    return { label: `Siap kirim Layer ${lead.followup_step + 1}`, tone: "ready" };
  }
  return {
    label: `Layer ${lead.followup_step + 1} dlm ${formatDurationMinutes(diffMin)}`,
    tone: "waiting",
  };
}

export function DashboardTab({
  accountId,
  overview,
  leads,
  rules,
  filter: controlledFilter,
  onFilterChange,
  onRefresh,
  onOpenChat,
  onGoToSettings,
  onNotify,
}: DashboardTabProps) {
  const [search, setSearch] = useState("");
  const [internalFilter, setInternalFilter] = useState<QueueFilterType>("ACTIVE");
  const filter = controlledFilter ?? internalFilter;
  const setFilter = (next: QueueFilterType) => {
    if (onFilterChange) onFilterChange(next);
    else setInternalFilter(next);
  };
  const [sortBy, setSortBy] = useState<SortKey>("latest");
  const [stepFilter, setStepFilter] = useState<string>("all");
  const [labelFilter, setLabelFilter] = useState<string>("all");
  const [dateFilter, setDateFilter] = useState<DateRangeKey>("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [showAddForm, setShowAddForm] = useState(false);
  const [newPhone, setNewPhone] = useState("");
  const [newName, setNewName] = useState("");
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [confirmDeleteLead, setConfirmDeleteLead] = useState<Lead | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    setSelectedIds(new Set());
  }, [accountId, filter]);

  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setPage(1);
  }, [accountId, search, filter, sortBy, stepFilter, labelFilter, dateFilter, pageSize]);

  const skipLabeled = overview?.account?.skip_labeled_leads !== 0;

  const availableLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const lead of leads) {
      for (const lb of lead.labels ?? []) {
        map.set(lb.id, lb.name);
      }
    }
    return Array.from(map.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [leads]);

  const counts = useMemo(
    () => ({
      ALL: leads.length,
      PENDING: leads.filter((l) => l.status === "PENDING").length,
      ACTIVE: leads.filter(
        (l) =>
          l.status === "ACTIVE" &&
          !l.is_paused &&
          (!skipLabeled || (l.labels?.length ?? 0) === 0)
      ).length,
      LABELED: leads.filter((l) => (l.labels?.length ?? 0) > 0).length,
      PAUSED: leads.filter((l) => Boolean(l.is_paused)).length,
      DONE: leads.filter((l) => l.status === "DONE" && (l.labels?.length ?? 0) === 0).length,
    }),
    [leads, skipLabeled]
  );

  const processedLeads = useMemo(() => {
    const nowMs = Date.now();
    const wibTodayStartMs = (() => {
      const wib = new Date(nowMs + 7 * 60 * 60 * 1000);
      return Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate()) - 7 * 60 * 60 * 1000;
    })();

    const filtered = leads.filter((l) => {
      if (filter === "PENDING" && l.status !== "PENDING") return false;
      if (filter === "ACTIVE") {
        if (l.status !== "ACTIVE" || l.is_paused) return false;
        if (skipLabeled && (l.labels?.length ?? 0) > 0) return false;
      }
      if (filter === "LABELED" && (l.labels?.length ?? 0) === 0) return false;
      if (filter === "PAUSED" && !l.is_paused) return false;
      if (filter === "DONE" && (l.status !== "DONE" || (l.labels?.length ?? 0) > 0)) return false;

      if (stepFilter !== "all" && String(l.followup_step) !== stepFilter) {
        return false;
      }

      if (labelFilter !== "all") {
        const hasLabel = (l.labels ?? []).some((lb) => lb.id === labelFilter);
        if (!hasLabel) return false;
      }

      if (dateFilter !== "all") {
        const msgMs = parseSqliteUtcMs(l.last_message_at ?? l.created_at) ?? 0;
        if (dateFilter === "today" && msgMs < wibTodayStartMs) return false;
        if (dateFilter === "7d" && nowMs - msgMs > 7 * 86_400_000) return false;
        if (dateFilter === "30d" && nowMs - msgMs > 30 * 86_400_000) return false;
      }

      if (search.trim()) {
        const q = search.trim().toLowerCase();
        const name = (l.custom_name || l.push_name || "").toLowerCase();
        const msg = (l.last_message_content || "").toLowerCase();
        if (!name.includes(q) && !l.phone.toLowerCase().includes(q) && !msg.includes(q)) {
          return false;
        }
      }
      return true;
    });

    const sorted = [...filtered].sort((a, b) => {
      if (sortBy === "latest") {
        const ma = parseSqliteUtcMs(a.last_message_at ?? a.created_at) ?? 0;
        const mb = parseSqliteUtcMs(b.last_message_at ?? b.created_at) ?? 0;
        return mb - ma;
      }
      if (sortBy === "oldest") {
        const ma = parseSqliteUtcMs(a.last_message_at ?? a.created_at) ?? 0;
        const mb = parseSqliteUtcMs(b.last_message_at ?? b.created_at) ?? 0;
        return ma - mb;
      }
      if (sortBy === "next_due") {
        return (
          getNextDueMs(a, rules, overview?.account) -
          getNextDueMs(b, rules, overview?.account)
        );
      }
      if (sortBy === "name_asc") {
        const na = (a.custom_name || a.push_name || a.phone).toLowerCase();
        const nb = (b.custom_name || b.push_name || b.phone).toLowerCase();
        return na.localeCompare(nb);
      }
      if (sortBy === "step_desc") {
        return b.followup_step - a.followup_step;
      }
      return 0;
    });

    return sorted;
  }, [
    leads,
    filter,
    skipLabeled,
    stepFilter,
    labelFilter,
    dateFilter,
    search,
    sortBy,
    rules,
    overview?.account,
  ]);

  const totalPages = Math.max(1, Math.ceil(processedLeads.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedLeads = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return processedLeads.slice(start, start + pageSize);
  }, [processedLeads, safePage, pageSize]);

  const hasSecondaryFilters =
    stepFilter !== "all" || labelFilter !== "all" || dateFilter !== "all" || sortBy !== "latest";

  function resetSecondaryFilters() {
    setSortBy("latest");
    setStepFilter("all");
    setLabelFilter("all");
    setDateFilter("all");
  }

  async function handleAddLead(e: React.FormEvent) {
    e.preventDefault();
    if (!newPhone.trim()) return;
    setAdding(true);
    try {
      await api.createLead(accountId, newPhone.trim(), newName.trim() || undefined);
      setNewPhone("");
      setNewName("");
      setShowAddForm(false);
      onNotify("Kontak berhasil ditambahkan");
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal tambah kontak", "err");
    } finally {
      setAdding(false);
    }
  }

  async function runAction(id: number, fn: () => Promise<unknown>, successMsg: string) {
    setBusyId(id);
    try {
      await fn();
      onNotify(successMsg);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Aksi gagal", "err");
    } finally {
      setBusyId(null);
    }
  }

  const allPageSelected =
    paginatedLeads.length > 0 && paginatedLeads.every((l) => selectedIds.has(l.id));

  function toggleSelectLead(id: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectPage() {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        for (const l of paginatedLeads) next.delete(l.id);
      } else {
        for (const l of paginatedLeads) next.add(l.id);
      }
      return next;
    });
  }

  async function runBulkAction(
    action: "pause" | "resume" | "done" | "activate" | "reset" | "delete",
    label: string
  ) {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    if (
      action === "delete" &&
      !window.confirm(`Hapus ${ids.length} kontak terpilih beserta semua riwayat chat-nya?`)
    ) {
      return;
    }
    setBulkBusy(true);
    try {
      const res = await api.bulkLeadsAction(accountId, ids, action);
      setSelectedIds(new Set());
      onNotify(`${res.affected} kontak berhasil ${label}`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Aksi massal gagal", "err");
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {overview?.wa.labelsWarning && (
        <div className="flex flex-col gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <span className="font-semibold">Sinkronisasi Label Tertahan: </span>
            {overview.wa.labelsWarning}
          </div>
          <button
            type="button"
            onClick={onGoToSettings}
            className="btn-tactile shrink-0 rounded-lg border border-amber-300 bg-white px-3 py-1.5 font-semibold text-amber-900 hover:bg-amber-100"
          >
            Buka Koneksi WA
          </button>
        </div>
      )}

      {/* Toolbar */}
      <div className="space-y-3 rounded-2xl border border-zinc-200/80 bg-white p-4 shadow-xs">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 sm:flex-none">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-zinc-400" />
              <input
                type="text"
                placeholder="Cari nama, nomor, atau pesan..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 py-2 pr-3 pl-9 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-emerald-600 focus:bg-white focus:outline-none sm:w-64"
              />
            </div>

            <div className="flex flex-wrap rounded-xl border border-zinc-200 bg-zinc-100/80 p-1 text-xs font-medium">
              {(
                [
                  { id: "PENDING", label: "Pending" },
                  { id: "ACTIVE", label: "Aktif" },
                  { id: "LABELED", label: "Berlabel" },
                  { id: "PAUSED", label: "Dijeda" },
                  { id: "DONE", label: "Selesai" },
                  { id: "ALL", label: "Semua" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`rounded-lg px-2.5 py-1 transition ${
                    filter === tab.id
                      ? "bg-white text-zinc-900 shadow-xs"
                      : "text-zinc-600 hover:text-zinc-900"
                  }`}
                >
                  {tab.label}{" "}
                  <span className="font-mono-num ml-0.5 text-[11px] text-zinc-400">
                    {counts[tab.id]}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowAddForm((v) => !v)}
            className="btn-tactile inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
          >
            {showAddForm ? <X className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />}
            {showAddForm ? "Tutup Form" : "Tambah Kontak"}
          </button>
        </div>

        {/* Sort & Secondary Filters */}
        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 pt-3 text-xs">
          <div className="inline-flex items-center gap-1.5 text-zinc-500">
            <ArrowUpDown className="h-3.5 w-3.5" />
            <span className="font-medium">Urut:</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-medium text-zinc-800 focus:border-emerald-600 focus:outline-none"
            >
              <option value="latest">Chat Terbaru</option>
              <option value="oldest">Chat Terlama</option>
              <option value="next_due">Jadwal Follow-Up Terdekat</option>
              <option value="name_asc">Nama A–Z</option>
              <option value="step_desc">Layer Tertinggi</option>
            </select>
          </div>

          <div className="inline-flex items-center gap-1.5 text-zinc-500">
            <Filter className="h-3.5 w-3.5" />
            <select
              value={stepFilter}
              onChange={(e) => setStepFilter(e.target.value)}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-medium text-zinc-800 focus:border-emerald-600 focus:outline-none"
            >
              <option value="all">Semua Layer</option>
              {Array.from({ length: Math.max(1, rules.length) + 1 }, (_, i) => (
                <option key={i} value={String(i)}>
                  Layer {i} {i === 0 ? "(Belum kirim)" : ""}
                </option>
              ))}
            </select>
          </div>

          {availableLabels.length > 0 && (
            <select
              value={labelFilter}
              onChange={(e) => setLabelFilter(e.target.value)}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-medium text-zinc-800 focus:border-emerald-600 focus:outline-none"
            >
              <option value="all">Semua Label WA</option>
              {availableLabels.map((lb) => (
                <option key={lb.id} value={lb.id}>
                  Label: {lb.name}
                </option>
              ))}
            </select>
          )}

          <select
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value as DateRangeKey)}
            className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-medium text-zinc-800 focus:border-emerald-600 focus:outline-none"
          >
            <option value="all">Semua Waktu</option>
            <option value="today">Hari Ini</option>
            <option value="7d">7 Hari Terakhir</option>
            <option value="30d">30 Hari Terakhir</option>
          </select>

          {hasSecondaryFilters && (
            <button
              type="button"
              onClick={resetSecondaryFilters}
              className="rounded-lg px-2 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-50"
            >
              Reset Filter
            </button>
          )}
        </div>

        {showAddForm && (
          <form
            onSubmit={handleAddLead}
            className="flex flex-wrap items-end gap-3 border-t border-zinc-100 pt-3"
          >
            <div className="space-y-1">
              <label className="text-xs font-medium text-zinc-600">Nomor WhatsApp</label>
              <input
                type="text"
                required
                placeholder="08123456789"
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                className="font-mono-num w-52 rounded-xl border border-zinc-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-zinc-600">Nama (opsional)</label>
              <input
                type="text"
                placeholder="Budi"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="w-44 rounded-xl border border-zinc-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={adding || !newPhone.trim()}
              className="btn-tactile inline-flex items-center gap-1.5 rounded-xl bg-zinc-900 px-4 py-2 text-sm font-semibold text-white hover:bg-zinc-800 disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              {adding ? "Menyimpan..." : "Simpan Kontak"}
            </button>
          </form>
        )}
      </div>

      {/* Bulk Action Toolbar */}
      {selectedIds.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/90 px-4 py-2.5 text-xs shadow-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-num rounded-lg bg-emerald-600 px-2.5 py-1 font-bold text-white">
              {selectedIds.size} dipilih
            </span>
            {allPageSelected && processedLeads.length > selectedIds.size && processedLeads.length <= 500 && (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set(processedLeads.map((l) => l.id)))}
                className="font-semibold text-emerald-800 underline hover:text-emerald-950"
              >
                Pilih semua {processedLeads.length} kontak di filter ini
              </button>
            )}
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-zinc-600 hover:text-zinc-900"
            >
              Batal
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("pause", "dijeda")}
              className="btn-tactile rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
            >
              Jeda
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("resume", "dilanjutkan")}
              className="btn-tactile rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
            >
              Lanjutkan
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("activate", "diaktifkan")}
              className="btn-tactile rounded-lg border border-emerald-300 bg-white px-2.5 py-1.5 font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
            >
              Aktifkan
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("done", "ditandai selesai")}
              className="btn-tactile rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
            >
              Tandai Selesai
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("reset", "direset ke Layer 1")}
              className="btn-tactile rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
            >
              Reset Layer
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("delete", "dihapus")}
              className="btn-tactile rounded-lg border border-red-200 bg-white px-2.5 py-1.5 font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50"
            >
              Hapus
            </button>
          </div>
        </div>
      )}

      {/* Data Table / List */}
      <div className="overflow-hidden rounded-2xl border border-zinc-200/80 bg-white shadow-xs">
        {paginatedLeads.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-zinc-100 text-zinc-500">
              <UserPlus className="h-5 w-5" />
            </div>
            <h3 className="mt-3 text-sm font-semibold text-zinc-900">
              Tidak ada kontak yang sesuai
            </h3>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-zinc-500">
              Setiap chat masuk atau keluar di WhatsApp nomor ini otomatis tercatat di sini. Coba ubah filter atau tambahkan kontak manual.
            </p>
            {overview?.wa.status !== "connected" && (
              <button
                type="button"
                onClick={onGoToSettings}
                className="btn-tactile mt-4 inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
              >
                Hubungkan WhatsApp Sekarang
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-zinc-200/80 bg-zinc-50/80 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                    <th className="w-10 px-3 py-3 text-center">
                      <input
                        type="checkbox"
                        checked={allPageSelected}
                        onChange={toggleSelectPage}
                        aria-label="Pilih semua di halaman"
                        className="h-4 w-4 cursor-pointer rounded border-zinc-300 accent-emerald-600"
                      />
                    </th>
                    <th className="px-4 py-3">Kontak</th>
                    <th className="px-4 py-3">Pesan Terakhir</th>
                    <th className="px-4 py-3">Status & Jadwal</th>
                    <th className="px-4 py-3">Label WA</th>
                    <th className="px-4 py-3 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 text-sm">
                  {paginatedLeads.map((lead) => {
                    const displayName = lead.custom_name || lead.push_name || "Tanpa Nama";
                    const isBusy = busyId === lead.id;
                    const sched = getNextScheduleInfo(lead, rules, overview?.account);
                    const isLabeledSkipped = skipLabeled && (lead.labels?.length ?? 0) > 0;

                    return (
                      <tr
                        key={lead.id}
                        className={`transition ${
                          selectedIds.has(lead.id) ? "bg-emerald-50/50" : "hover:bg-zinc-50/80"
                        }`}
                      >
                        <td className="px-3 py-3 text-center align-middle">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(lead.id)}
                            onChange={() => toggleSelectLead(lead.id)}
                            aria-label={`Pilih ${displayName}`}
                            className="h-4 w-4 cursor-pointer rounded border-zinc-300 accent-emerald-600"
                          />
                        </td>
                        <td className="px-4 py-3 align-middle">
                          <div className="flex items-center gap-2.5">
                            <LeadAvatar
                              name={displayName}
                              avatarUrl={lead.profile_pic_url}
                              size="sm"
                            />
                            <div className="min-w-0">
                              <div className="max-w-44 truncate font-semibold text-zinc-900">
                                {displayName}
                              </div>
                              <div className="font-mono-num text-[11px] text-zinc-500">
                                +{lead.phone}
                              </div>
                            </div>
                          </div>
                        </td>

                        <td className="max-w-72 px-4 py-3 align-middle">
                          <div className="truncate text-xs text-zinc-700">
                            {lead.last_message_content ? (
                              <>
                                <span className="font-semibold text-zinc-500">
                                  {lead.last_sender === "customer"
                                    ? "Pelanggan"
                                    : lead.last_sender === "bot"
                                      ? "Follow-Up"
                                      : "Admin"}
                                  :{" "}
                                </span>
                                {lead.last_message_content}
                              </>
                            ) : (
                              <span className="text-zinc-400">Belum ada pesan</span>
                            )}
                          </div>
                          <div className="font-mono-num mt-0.5 text-[10px] text-zinc-400">
                            {formatWibShort(lead.last_message_at ?? lead.created_at)}
                          </div>
                        </td>

                        <td className="px-4 py-3 align-middle whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                sched.tone === "ready"
                                  ? "bg-emerald-100 text-emerald-800"
                                  : sched.tone === "paused"
                                    ? "bg-amber-50 text-amber-700"
                                    : sched.tone === "done"
                                      ? "bg-zinc-100 text-zinc-600"
                                      : "bg-sky-50 text-sky-700"
                              }`}
                            >
                              <Clock className="h-3 w-3" />
                              {sched.label}
                            </span>
                            {rules.length > 0 && (
                              <span className="font-mono-num text-[11px] text-zinc-400">
                                ({Math.min(lead.followup_step, rules.length)}/{rules.length})
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3 align-middle">
                          {lead.labels && lead.labels.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {lead.labels.map((lb) => (
                                <span
                                  key={lb.id}
                                  className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700"
                                >
                                  {lb.name}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-xs text-zinc-300">—</span>
                          )}
                        </td>

                        <td className="px-4 py-3 text-right align-middle whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => onOpenChat(lead.id)}
                              className="btn-tactile inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                            >
                              <MessageSquare className="h-3.5 w-3.5" />
                              Chat
                            </button>
                            {!isLabeledSkipped && (
                              <>
                                {lead.status === "ACTIVE" && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() =>
                                        void runAction(
                                          lead.id,
                                          () => api.followUpNow(accountId, lead.id),
                                          "Follow-up terkirim sekarang"
                                        )
                                      }
                                      className="btn-tactile inline-flex h-8 items-center gap-1 rounded-lg bg-emerald-600 px-2.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                                    >
                                      <Send className="h-3.5 w-3.5" />
                                      Kirim
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() =>
                                        void runAction(
                                          lead.id,
                                          () =>
                                            api.updateLead(accountId, lead.id, {
                                              is_paused: !lead.is_paused,
                                            }),
                                          lead.is_paused
                                            ? "Follow-up dilanjutkan"
                                            : "Follow-up dijeda"
                                        )
                                      }
                                      className="btn-tactile inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                                    >
                                      {lead.is_paused ? (
                                        <>
                                          <Play className="h-3.5 w-3.5 text-emerald-600" /> Lanjut
                                        </>
                                      ) : (
                                        <>
                                          <Pause className="h-3.5 w-3.5 text-amber-600" /> Jeda
                                        </>
                                      )}
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void runAction(
                                      lead.id,
                                      () =>
                                        api.updateLead(accountId, lead.id, {
                                          status: lead.status === "DONE" ? "ACTIVE" : "DONE",
                                        }),
                                      lead.status === "DONE"
                                        ? "Kontak diaktifkan kembali"
                                        : "Ditandai selesai"
                                    )
                                  }
                                  className="btn-tactile inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                                >
                                  {lead.status === "DONE" ? "Aktifkan" : "Selesai"}
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void runAction(
                                      lead.id,
                                      () => api.updateLead(accountId, lead.id, { resetFollowUp: true }),
                                      "Step follow-up direset ke Layer 1"
                                    )
                                  }
                                  className="btn-tactile inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-white px-2 text-xs text-zinc-500 hover:bg-zinc-50 disabled:opacity-50"
                                  title="Reset ke Layer 1"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteLead(lead)}
                              className="btn-tactile inline-flex h-8 items-center rounded-lg border border-red-200 bg-white px-2 text-xs text-red-600 hover:bg-red-50 disabled:opacity-50"
                              title="Hapus Kontak"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List */}
            <div className="divide-y divide-zinc-100 lg:hidden">
              <div className="flex items-center justify-between bg-zinc-50/80 px-4 py-2 text-xs text-zinc-600">
                <label className="inline-flex cursor-pointer items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={allPageSelected}
                    onChange={toggleSelectPage}
                    className="h-4 w-4 rounded border-zinc-300 accent-emerald-600"
                  />
                  Pilih semua di halaman ({paginatedLeads.length})
                </label>
              </div>
              {paginatedLeads.map((lead) => {
                const displayName = lead.custom_name || lead.push_name || "Tanpa Nama";
                const isBusy = busyId === lead.id;
                const sched = getNextScheduleInfo(lead, rules, overview?.account);
                const isLabeledSkipped = skipLabeled && (lead.labels?.length ?? 0) > 0;

                return (
                  <div
                    key={lead.id}
                    className={`space-y-3 p-4 ${selectedIds.has(lead.id) ? "bg-emerald-50/50" : ""}`}
                  >
                    <div className="flex items-start gap-3">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(lead.id)}
                        onChange={() => toggleSelectLead(lead.id)}
                        aria-label={`Pilih ${displayName}`}
                        className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-300 accent-emerald-600"
                      />
                      <LeadAvatar name={displayName} avatarUrl={lead.profile_pic_url} />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-zinc-900">{displayName}</span>
                          <span className="font-mono-num text-xs text-zinc-500">+{lead.phone}</span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              sched.tone === "ready"
                                ? "bg-emerald-100 text-emerald-800"
                                : sched.tone === "paused"
                                  ? "bg-amber-50 text-amber-700"
                                  : sched.tone === "done"
                                    ? "bg-zinc-100 text-zinc-600"
                                    : "bg-sky-50 text-sky-700"
                            }`}
                          >
                            <Clock className="h-3 w-3" />
                            {sched.label}
                          </span>
                          {lead.labels?.map((lb) => (
                            <span
                              key={lb.id}
                              className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700"
                            >
                              {lb.name}
                            </span>
                          ))}
                        </div>
                        <p className="truncate text-xs text-zinc-600">
                          {lead.last_message_content || "Belum ada pesan"}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onOpenChat(lead.id)}
                        className="btn-tactile inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700"
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        Chat
                      </button>
                      {!isLabeledSkipped && (
                        <>
                          {lead.status === "ACTIVE" && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() =>
                                  void runAction(
                                    lead.id,
                                    () => api.followUpNow(accountId, lead.id),
                                    "Follow-up terkirim sekarang"
                                  )
                                }
                                className="btn-tactile inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-emerald-600 px-2.5 text-xs font-semibold text-white"
                              >
                                <Send className="h-3.5 w-3.5" />
                                Kirim
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() =>
                                  void runAction(
                                    lead.id,
                                    () =>
                                      api.updateLead(accountId, lead.id, {
                                        is_paused: !lead.is_paused,
                                      }),
                                    lead.is_paused ? "Follow-up dilanjutkan" : "Follow-up dijeda"
                                  )
                                }
                                className="btn-tactile inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700"
                              >
                                {lead.is_paused ? "Lanjut" : "Jeda"}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void runAction(
                                lead.id,
                                () =>
                                  api.updateLead(accountId, lead.id, {
                                    status: lead.status === "DONE" ? "ACTIVE" : "DONE",
                                  }),
                                lead.status === "DONE" ? "Aktifkan" : "Ditandai selesai"
                              )
                            }
                            className="btn-tactile inline-flex min-h-[34px] items-center rounded-lg border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700"
                          >
                            {lead.status === "DONE" ? "Aktifkan" : "Selesai"}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteLead(lead)}
                        className="btn-tactile inline-flex min-h-[34px] items-center rounded-lg border border-red-200 bg-white px-2 text-xs text-red-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Pagination Footer */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-200/80 bg-zinc-50/70 px-4 py-3 text-xs text-zinc-600">
              <div className="flex items-center gap-2">
                <span className="font-mono-num">
                  {(safePage - 1) * pageSize + 1}–
                  {Math.min(safePage * pageSize, processedLeads.length)} dari{" "}
                  {processedLeads.length} kontak
                </span>
                <select
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                  className="rounded-lg border border-zinc-200 bg-white px-2 py-1 text-xs font-medium text-zinc-700"
                >
                  <option value={25}>25 / hal</option>
                  <option value={50}>50 / hal</option>
                  <option value={100}>100 / hal</option>
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  Prev
                </button>
                <span className="font-mono-num px-2 font-medium text-zinc-700">
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                >
                  Next
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {confirmDeleteLead &&
        createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/45 p-4 backdrop-blur-[1px]">
            <div className="w-full max-w-sm space-y-4 rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl">
              <div className="space-y-1">
                <h3 className="text-base font-bold text-zinc-900">Hapus Kontak?</h3>
                <p className="text-xs leading-relaxed text-zinc-600">
                  Kontak{" "}
                  <strong>
                    {confirmDeleteLead.custom_name ||
                      confirmDeleteLead.push_name ||
                      `+${confirmDeleteLead.phone}`}
                  </strong>{" "}
                  beserta seluruh riwayat chat dan log follow-up-nya akan dihapus permanen.
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDeleteLead(null)}
                  className="btn-tactile rounded-xl border border-zinc-300 px-3.5 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={busyId === confirmDeleteLead.id}
                  onClick={() => {
                    const target = confirmDeleteLead;
                    setConfirmDeleteLead(null);
                    void runAction(
                      target.id,
                      () => api.deleteLead(accountId, target.id),
                      "Kontak dihapus"
                    );
                  }}
                  className="btn-tactile rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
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
