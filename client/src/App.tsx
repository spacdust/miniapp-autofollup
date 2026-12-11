import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BarChart3,
  Bot,
  Check,
  ExternalLink,
  ListChecks,
  Menu,
  MessageSquareText,
  Pencil,
  Plus,
  QrCode,
  Settings,
  Smartphone,
  Users,
  X,
  Zap,
} from "lucide-react";
import { getSocket } from "./lib/socket";
import { ActivityLogPage } from "./pages/ActivityLogPage";
import { ChatsLogsTab } from "./pages/ChatsLogsTab";
import { DashboardTab } from "./pages/DashboardTab";
import { GlobalAiPage } from "./pages/GlobalAiPage";
import { OverviewTab } from "./pages/OverviewTab";
import { RulesTab } from "./pages/RulesTab";
import { SettingsTab } from "./pages/SettingsTab";
import { api } from "./services/api";
import type {
  AccountListItem,
  AccountOverview,
  FollowUpLayerRule,
  FollowUpLog,
  Lead,
  WaState,
} from "./types";

type SubTabId = "overview" | "queue" | "chats" | "rules" | "activity" | "settings";

function parseHashRoute():
  | { mode: "account"; accountId: number }
  | { mode: "global-ai" }
  | { mode: "activity-logs" }
  | null {
  const h = window.location.hash.replace(/^#\/?/, "");
  if (h === "global-ai") return { mode: "global-ai" };
  if (h === "activity-logs") return { mode: "activity-logs" };
  const match = /^account\/(\d+)$/.exec(h);
  if (match) return { mode: "account", accountId: Number(match[1]) };
  return null;
}

export function App() {
  const [accounts, setAccounts] = useState<AccountListItem[]>([]);
  const [route, setRoute] = useState<
    { mode: "account"; accountId: number } | { mode: "global-ai" } | { mode: "activity-logs" }
  >(() => parseHashRoute() ?? { mode: "account", accountId: 1 });
  const [subTab, setSubTab] = useState<SubTabId>("overview");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [overview, setOverview] = useState<AccountOverview | null>(null);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [logs, setLogs] = useState<FollowUpLog[]>([]);
  const [queueFilter, setQueueFilter] = useState<
    "ALL" | "PENDING" | "ACTIVE" | "LABELED" | "PAUSED" | "DONE"
  >("ACTIVE");
  const [selectedLeadId, setSelectedLeadId] = useState<number | null>(null);
  const activeLoadSeqRef = useRef(0);
  const [toast, setToast] = useState<{ msg: string; type: "ok" | "err" } | null>(null);
  const [toggling, setToggling] = useState(false);

  const [showAddModal, setShowAddModal] = useState(false);
  const [newAccName, setNewAccName] = useState("");
  const [copyFromId, setCopyFromId] = useState<string>("");
  const [creatingAcc, setCreatingAcc] = useState(false);

  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [savingRename, setSavingRename] = useState(false);

  const notify = useCallback((msg: string, type: "ok" | "err" = "ok") => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  }, []);

  const navigateToAccount = useCallback(
    (id: number) => {
      window.location.hash = `#/account/${id}`;
      if (route.mode !== "account" || route.accountId !== id) {
        activeLoadSeqRef.current += 1;
        setOverview(null);
        setLeads([]);
        setLogs([]);
        setSelectedLeadId(null);
      }
      setRoute({ mode: "account", accountId: id });
      setMobileMenuOpen(false);
    },
    [route]
  );

  const navigateToGlobalAi = useCallback(() => {
    window.location.hash = "#/global-ai";
    setRoute({ mode: "global-ai" });
    setMobileMenuOpen(false);
  }, []);

  const navigateToActivityLogs = useCallback(() => {
    window.location.hash = "#/activity-logs";
    setRoute({ mode: "activity-logs" });
    setMobileMenuOpen(false);
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHashRoute();
      if (parsed) setRoute(parsed);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const loadAccounts = useCallback(async () => {
    try {
      const res = await api.getAccounts();
      setAccounts(res.accounts);
      if (
        route.mode === "account" &&
        res.accounts.length > 0 &&
        !res.accounts.some((a) => a.id === route.accountId)
      ) {
        navigateToAccount(res.accounts[0].id);
      }
    } catch {
      // ignore
    }
  }, [navigateToAccount, route]);

  const activeAccountId = route.mode === "account" ? route.accountId : null;

  const loadActiveAccountData = useCallback(async () => {
    if (activeAccountId === null) return;
    const seq = ++activeLoadSeqRef.current;
    const [ovRes, ldRes, lgRes] = await Promise.allSettled([
      api.getOverview(activeAccountId),
      api.getLeads(activeAccountId),
      api.getLogs(activeAccountId, 200),
    ]);
    if (seq !== activeLoadSeqRef.current) return;
    if (ovRes.status === "fulfilled") setOverview(ovRes.value);
    if (ldRes.status === "fulfilled") setLeads(ldRes.value.leads);
    if (lgRes.status === "fulfilled") setLogs(lgRes.value.logs);
  }, [activeAccountId]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    void loadActiveAccountData();
  }, [loadActiveAccountData]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void loadAccounts();
        void loadActiveAccountData();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [loadAccounts, loadActiveAccountData]);

  useEffect(() => {
    const socket = getSocket();

    const onWaStatus = (data: {
      accountId: number;
      status: WaState["status"];
      phone: string | null;
      name: string | null;
      labelsWarning?: string | null;
      pairingCode?: string | null;
    }) => {
      setAccounts((prev) =>
        prev.map((a) =>
          a.id === data.accountId
            ? {
                ...a,
                wa: {
                  ...a.wa,
                  status: data.status,
                  phone: data.phone,
                  name: data.name,
                  labelsWarning: data.labelsWarning ?? null,
                  pairingCode: data.pairingCode ?? null,
                  qr: data.status === "qr" ? a.wa.qr : null,
                },
              }
            : a
        )
      );
      if (route.mode === "account" && route.accountId === data.accountId) {
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                wa: {
                  ...prev.wa,
                  status: data.status,
                  phone: data.phone,
                  name: data.name,
                  labelsWarning: data.labelsWarning ?? null,
                  pairingCode: data.pairingCode ?? null,
                  qr: data.status === "qr" ? prev.wa.qr : null,
                },
              }
            : prev
        );
      }
    };

    const onWaQr = (data: { accountId: number; qr: string }) => {
      setAccounts((prev) =>
        prev.map((a) =>
          a.id === data.accountId
            ? { ...a, wa: { ...a.wa, status: "qr", qr: data.qr } }
            : a
        )
      );
      if (route.mode === "account" && route.accountId === data.accountId) {
        setOverview((prev) =>
          prev ? { ...prev, wa: { ...prev.wa, status: "qr", qr: data.qr } } : prev
        );
      }
    };

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = (refreshActive: boolean) => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void loadAccounts();
        if (refreshActive) {
          void loadActiveAccountData();
        }
      }, 250);
    };

    const onLeadChanged = (data: { accountId: number }) => {
      const isCurrent = route.mode === "account" && route.accountId === data.accountId;
      scheduleRefresh(isCurrent);
    };

    const onLog = (data: { accountId: number }) => {
      const isCurrent = route.mode === "account" && route.accountId === data.accountId;
      scheduleRefresh(isCurrent);
    };

    const onAccountChanged = () => {
      scheduleRefresh(true);
    };

    socket.on("wa:status", onWaStatus);
    socket.on("wa:qr", onWaQr);
    socket.on("lead:updated", onLeadChanged);
    socket.on("lead:deleted", onLeadChanged);
    socket.on("followup:log", onLog);
    socket.on("account:updated", onAccountChanged);
    socket.on("account:deleted", onAccountChanged);
    socket.on("labels:updated", onLeadChanged);

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      socket.off("wa:status", onWaStatus);
      socket.off("wa:qr", onWaQr);
      socket.off("lead:updated", onLeadChanged);
      socket.off("lead:deleted", onLeadChanged);
      socket.off("followup:log", onLog);
      socket.off("account:updated", onAccountChanged);
      socket.off("account:deleted", onAccountChanged);
      socket.off("labels:updated", onLeadChanged);
    };
  }, [loadAccounts, loadActiveAccountData, route]);

  const activeAccount = overview?.account ?? null;

  const rules = useMemo<FollowUpLayerRule[]>(() => {
    if (!activeAccount?.auto_followup_rules) return [];
    try {
      const parsed = JSON.parse(activeAccount.auto_followup_rules);
      return Array.isArray(parsed) ? (parsed as FollowUpLayerRule[]) : [];
    } catch {
      return [];
    }
  }, [activeAccount?.auto_followup_rules]);

  const connectedCount = useMemo(
    () => accounts.filter((a) => a.wa.status === "connected").length,
    [accounts]
  );

  async function toggleAutoFollowUp() {
    if (!activeAccount) return;
    setToggling(true);
    try {
      const next = !Boolean(activeAccount.auto_followup_enabled);
      await api.updateAccount(activeAccount.id, { auto_followup_enabled: next });
      notify(
        next
          ? `Auto Follow-Up "${activeAccount.name}" diaktifkan`
          : `Auto Follow-Up "${activeAccount.name}" dimatikan`
      );
      await Promise.all([loadAccounts(), loadActiveAccountData()]);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Gagal ubah status", "err");
    } finally {
      setToggling(false);
    }
  }

  async function handleCreateAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!newAccName.trim()) return;
    setCreatingAcc(true);
    try {
      const res = await api.createAccount(
        newAccName.trim(),
        copyFromId ? Number(copyFromId) : undefined
      );
      setNewAccName("");
      setCopyFromId("");
      setShowAddModal(false);
      notify(`Nomor "${res.account.name}" ditambahkan`);
      await loadAccounts();
      navigateToAccount(res.account.id);
      setSubTab("settings");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Gagal tambah nomor", "err");
    } finally {
      setCreatingAcc(false);
    }
  }

  function startRename(accountId: number, currentName: string) {
    setRenamingId(accountId);
    setRenameValue(currentName);
  }

  async function saveRename(accountId: number) {
    const trimmed = renameValue.trim();
    if (!trimmed) return;
    setSavingRename(true);
    try {
      await api.updateAccount(accountId, { name: trimmed });
      setRenamingId(null);
      notify(`Nama nomor diubah menjadi "${trimmed}"`);
      await Promise.all([loadAccounts(), loadActiveAccountData()]);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Gagal ubah nama nomor", "err");
    } finally {
      setSavingRename(false);
    }
  }

  const sidebarContent = (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-zinc-200/80 px-4 py-4">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-xs">
            <Zap className="h-4.5 w-4.5" />
          </div>
          <div>
            <div className="text-sm font-bold tracking-tight text-zinc-900">AutoFollowUp</div>
            <div className="font-mono-num text-[11px] text-zinc-500">
              {connectedCount}/{accounts.length} WA terhubung
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 md:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3">
        <div className="mb-2 flex items-center justify-between px-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Nomor WhatsApp
          </span>
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="btn-tactile inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
          >
            <Plus className="h-3.5 w-3.5" />
            Tambah
          </button>
        </div>

        <div className="space-y-1">
          {accounts.map((acc) => {
            const isSelected = route.mode === "account" && route.accountId === acc.id;
            return (
              <div
                key={acc.id}
                className={`group flex items-center justify-between rounded-xl px-2.5 py-2.5 transition ${
                  isSelected
                    ? "bg-emerald-50/90 text-zinc-900 ring-1 ring-emerald-200/90"
                    : "text-zinc-700 hover:bg-zinc-100/80"
                }`}
              >
                <button
                  type="button"
                  onClick={() => navigateToAccount(acc.id)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <span
                    className={`h-2.5 w-2.5 shrink-0 rounded-full ring-2 ring-white ${
                      acc.wa.status === "connected"
                        ? "bg-emerald-500"
                        : acc.wa.status === "qr"
                          ? "bg-amber-500"
                          : "bg-zinc-300"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-zinc-900">
                        {acc.name}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                      <span className="font-mono-num truncate">
                        {acc.wa.phone ? `+${acc.wa.phone}` : "Belum terhubung"}
                      </span>
                      <span>·</span>
                      <span
                        className={
                          acc.auto_followup_enabled
                            ? "font-semibold text-emerald-700"
                            : "text-zinc-400"
                        }
                      >
                        {acc.auto_followup_enabled ? "Aktif" : "Mati"}
                      </span>
                    </div>
                  </div>
                </button>

                <div className="flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                  <button
                    type="button"
                    onClick={() => {
                      navigateToAccount(acc.id);
                      startRename(acc.id, acc.name);
                    }}
                    title="Ubah nama nomor"
                    className="rounded-md p-1 text-zinc-400 hover:bg-white hover:text-zinc-700"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <a
                    href={`#/account/${acc.id}`}
                    target="_blank"
                    rel="noreferrer"
                    title="Buka di tab baru"
                    className="rounded-md p-1 text-zinc-400 hover:bg-white hover:text-zinc-700"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="border-t border-zinc-200/80 p-3">
        <button
          type="button"
          onClick={navigateToGlobalAi}
          className={`btn-tactile flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium transition ${
            route.mode === "global-ai"
              ? "bg-zinc-900 text-white shadow-xs"
              : "text-zinc-700 hover:bg-zinc-100"
          }`}
        >
          <span className="flex items-center gap-2">
            <Bot className="h-4 w-4" />
            Pengaturan AI Global
          </span>
          {overview && (
            <span
              className={`font-mono-num rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                route.mode === "global-ai"
                  ? "bg-white/15 text-white"
                  : "bg-zinc-100 text-zinc-600"
              }`}
            >
              Q:{overview.aiQueueLength}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={navigateToActivityLogs}
          className={`btn-tactile mt-1 flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium transition ${
            route.mode === "activity-logs"
              ? "bg-zinc-900 text-white shadow-xs"
              : "text-zinc-700 hover:bg-zinc-100"
          }`}
        >
          <span className="flex items-center gap-2">
            <Activity className="h-4 w-4" />
            Activity Log
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              route.mode === "activity-logs"
                ? "bg-white/15 text-white"
                : "bg-emerald-50 text-emerald-700"
            }`}
          >
            JSON
          </span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-[100dvh] flex-col bg-[#F6F7F9] md:flex-row">
      {/* Mobile topbar */}
      <div className="flex items-center justify-between border-b border-zinc-200 bg-white px-4 py-3 md:hidden">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-600 text-white">
            <Zap className="h-4 w-4" />
          </div>
          <span className="text-sm font-bold text-zinc-900">
            {route.mode === "global-ai"
              ? "Pengaturan AI Global"
              : route.mode === "activity-logs"
                ? "Activity Log"
                : activeAccount?.name || "AutoFollowUp"}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700"
        >
          <Menu className="h-4 w-4" />
          Daftar Nomor ({accounts.length})
        </button>
      </div>

      {/* Desktop sticky sidebar */}
      <aside className="hidden w-72 shrink-0 border-r border-zinc-200/80 bg-white md:sticky md:top-0 md:block md:h-[100dvh]">
        {sidebarContent}
      </aside>

      {/* Mobile drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            className="fixed inset-0 bg-zinc-900/40 backdrop-blur-[1px]"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 h-full w-72 bg-white shadow-xl">{sidebarContent}</aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        {route.mode === "global-ai" ? (
          <>
            <header className="border-b border-zinc-200/80 bg-white px-6 py-4">
              <h2 className="text-lg font-bold tracking-tight text-zinc-900">
                Pengaturan AI Global & Antrean Terpusat
              </h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                Satu konfigurasi API Key & antrean AI untuk seluruh nomor WhatsApp agar tidak bentrok.
              </p>
            </header>
            <main className="mx-auto w-full max-w-5xl flex-1 p-5 sm:p-6">
              <div key="global-ai" className="animate-tab-enter">
                <GlobalAiPage onNotify={notify} />
              </div>
            </main>
          </>
        ) : route.mode === "activity-logs" ? (
          <>
            <header className="border-b border-zinc-200/80 bg-white px-6 py-4">
              <h2 className="text-lg font-bold tracking-tight text-zinc-900">
                Activity Log & Audit Perubahan
              </h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                Rekaman lengkap setiap perubahan aturan, pengaturan, label WA, status kontak, dan aksi bot (disimpan ke file JSON eksternal).
              </p>
            </header>
            <main className="mx-auto w-full max-w-6xl flex-1 p-5 sm:p-6">
              <div key="activity-logs" className="animate-tab-enter">
                <ActivityLogPage accounts={accounts} onNotify={notify} />
              </div>
            </main>
          </>
        ) : activeAccount && overview ? (
          <>
            <header className="sticky top-0 z-10 border-b border-zinc-200/80 bg-white/95 backdrop-blur-sm">
              <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-3.5 sm:px-6">
                <div className="flex items-center gap-3">
                  <div
                    className={`flex h-10 w-10 items-center justify-center rounded-xl border ${
                      overview.wa.status === "connected"
                        ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                        : "border-zinc-200 bg-zinc-50 text-zinc-500"
                    }`}
                  >
                    <Smartphone className="h-5 w-5" />
                  </div>
                  <div>
                    {renamingId === activeAccount.id ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void saveRename(activeAccount.id);
                        }}
                        className="flex items-center gap-1.5"
                      >
                        <input
                          type="text"
                          autoFocus
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          placeholder="Nama nomor..."
                          className="w-48 rounded-lg border border-emerald-500 px-2.5 py-1 text-sm font-semibold text-zinc-900 focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={savingRename || !renameValue.trim()}
                          className="btn-tactile rounded-lg bg-emerald-600 p-1.5 text-white hover:bg-emerald-700 disabled:opacity-50"
                          title="Simpan nama"
                        >
                          <Check className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenamingId(null)}
                          className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-100"
                          title="Batal"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </form>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <h2 className="text-base font-bold tracking-tight text-zinc-900">
                          {activeAccount.name}
                        </h2>
                        <button
                          type="button"
                          onClick={() => startRename(activeAccount.id, activeAccount.name)}
                          title="Beri / ubah nama nomor ini"
                          className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                      <span className="font-mono-num">
                        {overview.wa.status === "connected"
                          ? `+${overview.wa.phone || ""}`
                          : overview.wa.status === "qr"
                            ? "Menunggu Scan QR"
                            : "WA Terputus"}
                      </span>
                      {overview.wa.status !== "connected" && (
                        <button
                          type="button"
                          onClick={() => setSubTab("settings")}
                          className="inline-flex items-center gap-1 font-medium text-emerald-700 hover:underline"
                        >
                          <QrCode className="h-3 w-3" />
                          Scan QR
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Master Follow-Up Switch */}
                <button
                  type="button"
                  disabled={toggling}
                  onClick={() => void toggleAutoFollowUp()}
                  className={`btn-tactile inline-flex items-center gap-2.5 rounded-full border px-3.5 py-1.5 text-xs font-semibold ${
                    activeAccount.auto_followup_enabled
                      ? "border-emerald-600 bg-emerald-600 text-white shadow-xs hover:bg-emerald-700"
                      : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50"
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      activeAccount.auto_followup_enabled ? "bg-white" : "bg-zinc-400"
                    }`}
                  />
                  Auto Follow-Up: {activeAccount.auto_followup_enabled ? "AKTIF" : "NONAKTIF"}
                </button>
              </div>

              <div className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-5 sm:px-6">
                {(
                  [
                    { id: "overview", label: "Dashboard", icon: BarChart3 },
                    { id: "queue", label: `Antrean & Kontak (${leads.length})`, icon: Users },
                    { id: "chats", label: "Chat & Log", icon: MessageSquareText },
                    { id: "rules", label: `Aturan (${rules.length})`, icon: ListChecks },
                    { id: "activity", label: "Activity Log", icon: Activity },
                    { id: "settings", label: "Koneksi WA & Pengaturan", icon: Settings },
                  ] as const
                ).map((item) => {
                  const Icon = item.icon;
                  const active = subTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSubTab(item.id)}
                      className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium whitespace-nowrap transition ${
                        active
                          ? "border-emerald-600 text-emerald-700"
                          : "border-transparent text-zinc-500 hover:text-zinc-900"
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </header>

            <main className="mx-auto w-full max-w-6xl flex-1 p-5 sm:p-6">
              <div key={`${activeAccount.id}-${subTab}`} className="animate-tab-enter">
                {subTab === "overview" && (
                <OverviewTab
                  overview={overview}
                  rules={rules}
                  onGoToQueue={() => setSubTab("queue")}
                  onGoToRules={() => setSubTab("rules")}
                />
              )}
              {subTab === "queue" && (
                <DashboardTab
                  accountId={activeAccount.id}
                  overview={overview}
                  leads={leads}
                  rules={rules}
                  filter={queueFilter}
                  onFilterChange={setQueueFilter}
                  onRefresh={() => {
                    void loadAccounts();
                    void loadActiveAccountData();
                  }}
                  onOpenChat={(id) => {
                    setSelectedLeadId(id);
                    setSubTab("chats");
                  }}
                  onGoToSettings={() => setSubTab("settings")}
                  onNotify={notify}
                />
              )}
              {subTab === "rules" && (
                <RulesTab
                  accountId={activeAccount.id}
                  rules={rules}
                  hasLlmKey={overview.hasLlmKey}
                  onSaved={() => {
                    void loadAccounts();
                    void loadActiveAccountData();
                  }}
                  onNotify={notify}
                />
              )}
              {subTab === "chats" && (
                <ChatsLogsTab
                  accountId={activeAccount.id}
                  leads={leads}
                  selectedLeadId={selectedLeadId}
                  onSelectLead={setSelectedLeadId}
                  logs={logs}
                  onRefresh={() => {
                    void loadAccounts();
                    void loadActiveAccountData();
                  }}
                  onNotify={notify}
                />
              )}
              {subTab === "activity" && (
                <ActivityLogPage
                  accounts={accounts}
                  lockedAccountId={activeAccount.id}
                  onNotify={notify}
                />
              )}
              {subTab === "settings" && (
                <SettingsTab
                  account={activeAccount}
                  otherAccounts={accounts
                    .filter((a) => a.id !== activeAccount.id)
                    .map((a) => ({ id: a.id, name: a.name }))}
                  wa={overview.wa}
                  canDeleteAccount={accounts.length > 1}
                  onSaved={() => {
                    void loadAccounts();
                    void loadActiveAccountData();
                  }}
                  onDeleted={() => {
                    void loadAccounts();
                    setSubTab("overview");
                  }}
                  onNotify={notify}
                />
              )}
              </div>
            </main>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-8">
            <div className="w-full max-w-md space-y-3 rounded-2xl border border-zinc-200 bg-white p-6">
              <div className="h-5 w-40 animate-pulse rounded bg-zinc-200" />
              <div className="h-4 w-64 animate-pulse rounded bg-zinc-100" />
              <div className="h-24 w-full animate-pulse rounded-xl bg-zinc-100" />
            </div>
          </div>
        )}
      </div>

      {/* Add Account Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/40 p-4 backdrop-blur-[1px]">
          <form
            onSubmit={handleCreateAccount}
            className="w-full max-w-md space-y-4 rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-zinc-900">Tambah Nomor WhatsApp Baru</h3>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-700">Nama / Label Nomor</label>
              <input
                type="text"
                required
                autoFocus
                placeholder="Contoh: CS Utama / Admin Promo 2"
                value={newAccName}
                onChange={(e) => setNewAccName(e.target.value)}
                className="w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-700">
                Salin Aturan Follow-Up dari Nomor Lain (opsional)
              </label>
              <select
                value={copyFromId}
                onChange={(e) => setCopyFromId(e.target.value)}
                className="w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
              >
                <option value="">Gunakan aturan default</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    Salin dari: {a.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="btn-tactile rounded-lg border border-zinc-300 px-3.5 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={creatingAcc || !newAccName.trim()}
                className="btn-tactile rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {creatingAcc ? "Menambahkan..." : "Buat Halaman Nomor"}
              </button>
            </div>
          </form>
        </div>
      )}

      {toast && (
        <div
          className={`fixed right-4 bottom-4 z-50 rounded-xl px-4 py-2.5 text-sm font-medium text-white shadow-lg ${
            toast.type === "err" ? "bg-red-600" : "bg-zinc-900"
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}

export default App;
