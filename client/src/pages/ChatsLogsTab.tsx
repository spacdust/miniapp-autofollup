import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  History,
  MessageSquare,
  Search,
  Send,
  XCircle,
} from "lucide-react";
import { LeadAvatar } from "../components/LeadAvatar";
import { getSocket } from "../lib/socket";
import { api } from "../services/api";
import type { FollowUpLog, Lead, Message } from "../types";

interface ChatsLogsTabProps {
  accountId: number;
  leads: Lead[];
  selectedLeadId: number | null;
  onSelectLead: (id: number) => void;
  logs: FollowUpLog[];
  onRefresh: () => void;
  onNotify: (msg: string, type?: "ok" | "err") => void;
}

function formatWib(isoLike: string): string {
  const normalized = isoLike.includes("T") ? isoLike : `${isoLike.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) return isoLike;
  return new Date(ms).toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ChatsLogsTab({
  accountId,
  leads,
  selectedLeadId,
  onSelectLead,
  logs,
  onRefresh,
  onNotify,
}: ChatsLogsTabProps) {
  const [subTab, setSubTab] = useState<"chats" | "logs">("chats");
  const [chatSearch, setChatSearch] = useState("");
  const [visibleLeadCount, setVisibleLeadCount] = useState(50);
  const [logFilter, setLogFilter] = useState<"all" | "sent" | "failed">("all");
  const [logSearch, setLogSearch] = useState("");
  const [logPage, setLogPage] = useState(1);
  const LOGS_PER_PAGE = 25;
  const [messages, setMessages] = useState<Message[]>([]);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [draftMsg, setDraftMsg] = useState("");
  const [sending, setSending] = useState(false);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const shouldScrollOnNextMsgRef = useRef(true);

  const filteredLeads = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    if (!q) return leads;
    return leads.filter((l) => {
      const name = (l.custom_name || l.push_name || "").toLowerCase();
      return name.includes(q) || l.phone.toLowerCase().includes(q);
    });
  }, [leads, chatSearch]);

  useEffect(() => {
    setVisibleLeadCount(50);
  }, [accountId, chatSearch]);

  const visibleLeads = useMemo(
    () => filteredLeads.slice(0, visibleLeadCount),
    [filteredLeads, visibleLeadCount]
  );

  const activeLead = leads.find((l) => l.id === selectedLeadId) ?? filteredLeads[0] ?? null;
  const activeLeadId = activeLead?.id ?? null;

  useEffect(() => {
    if (!activeLeadId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    shouldScrollOnNextMsgRef.current = true;
    setLoadingMsgs(true);
    api
      .getMessages(accountId, activeLeadId)
      .then((res) => {
        if (!cancelled) setMessages(res.messages);
      })
      .catch(() => {
        if (!cancelled) setMessages([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingMsgs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, activeLeadId]);

  useEffect(() => {
    if (!activeLeadId) return;
    const socket = getSocket();
    const onChatMessage = (data: { accountId: number; leadId: number; message: Message }) => {
      if (data.accountId !== accountId || data.leadId !== activeLeadId) return;
      const el = messagesContainerRef.current;
      const isNearBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight < 120 : true;
      shouldScrollOnNextMsgRef.current = isNearBottom;
      setMessages((prev) =>
        prev.some((m) => m.id === data.message.id) ? prev : [...prev, data.message]
      );
    };
    socket.on("chat:message", onChatMessage);
    return () => {
      socket.off("chat:message", onChatMessage);
    };
  }, [accountId, activeLeadId]);

  useEffect(() => {
    if (loadingMsgs || !shouldScrollOnNextMsgRef.current) return;
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    shouldScrollOnNextMsgRef.current = false;
  }, [messages.length, loadingMsgs, activeLeadId]);

  async function handleSendManual(e: React.FormEvent) {
    e.preventDefault();
    if (!activeLead || !draftMsg.trim()) return;
    setSending(true);
    try {
      const res = await api.sendMessage(accountId, activeLead.id, draftMsg.trim());
      shouldScrollOnNextMsgRef.current = true;
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]
      );
      setDraftMsg("");
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Gagal kirim pesan", "err");
    } finally {
      setSending(false);
    }
  }

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter((l) => {
      if (logFilter !== "all" && l.status !== logFilter) return false;
      if (!q) return true;
      const name = (l.custom_name || l.push_name || l.phone || "").toLowerCase();
      return (
        name.includes(q) ||
        l.content.toLowerCase().includes(q) ||
        (l.error_message ?? "").toLowerCase().includes(q)
      );
    });
  }, [logs, logFilter, logSearch]);

  useEffect(() => {
    setLogPage(1);
  }, [accountId, logFilter, logSearch]);

  const totalLogPages = Math.max(1, Math.ceil(filteredLogs.length / LOGS_PER_PAGE));
  const safeLogPage = Math.min(logPage, totalLogPages);
  const paginatedLogs = useMemo(() => {
    const start = (safeLogPage - 1) * LOGS_PER_PAGE;
    return filteredLogs.slice(start, start + LOGS_PER_PAGE);
  }, [filteredLogs, safeLogPage]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSubTab("chats")}
            className={`btn-tactile inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold ${
              subTab === "chats"
                ? "bg-zinc-900 text-white shadow-xs"
                : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
            }`}
          >
            <MessageSquare className="h-4 w-4" />
            Riwayat Chat ({leads.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab("logs")}
            className={`btn-tactile inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold ${
              subTab === "logs"
                ? "bg-zinc-900 text-white shadow-xs"
                : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
            }`}
          >
            <History className="h-4 w-4" />
            Log Auto Follow-Up ({logs.length})
          </button>
        </div>

        {subTab === "logs" && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-zinc-400" />
              <input
                type="text"
                placeholder="Cari nama, nomor, isi log..."
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                className="w-52 rounded-xl border border-zinc-200 bg-white py-1.5 pr-3 pl-8 text-xs focus:border-emerald-600 focus:outline-none"
              />
            </div>
            <div className="flex rounded-xl border border-zinc-200 bg-white p-1 text-xs font-medium">
              {(["all", "sent", "failed"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setLogFilter(f)}
                  className={`rounded-lg px-2.5 py-1 ${
                    logFilter === f ? "bg-zinc-900 text-white" : "text-zinc-600 hover:text-zinc-900"
                  }`}
                >
                  {f === "all" ? "Semua" : f === "sent" ? "Terkirim" : "Gagal"}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {subTab === "chats" ? (
        <div className="grid h-[740px] grid-cols-1 overflow-hidden rounded-2xl border border-zinc-200/80 bg-white shadow-xs md:h-[600px] md:grid-cols-3">
          {/* Contact list */}
          <div className="flex min-h-0 max-h-[260px] flex-col overflow-hidden border-b border-zinc-200/80 md:max-h-none md:border-r md:border-b-0">
            <div className="border-b border-zinc-100 p-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-zinc-400" />
                <input
                  type="text"
                  placeholder="Cari chat..."
                  value={chatSearch}
                  onChange={(e) => setChatSearch(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pr-2.5 pl-8 text-xs focus:border-emerald-600 focus:bg-white focus:outline-none"
                />
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {filteredLeads.length === 0 ? (
                <div className="p-6 text-center text-xs text-zinc-500">Belum ada kontak</div>
              ) : (
                <>
                  {visibleLeads.map((lead) => {
                    const isSelected = activeLead?.id === lead.id;
                    return (
                      <button
                        key={lead.id}
                        type="button"
                        onClick={() => onSelectLead(lead.id)}
                        className={`w-full border-b border-zinc-100 p-3 text-left transition ${
                          isSelected ? "bg-emerald-50/90" : "hover:bg-zinc-50"
                        }`}
                      >
                        <div className="flex items-start gap-2.5">
                          <LeadAvatar
                            name={lead.custom_name || lead.push_name || lead.phone}
                            avatarUrl={lead.profile_pic_url}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-sm font-semibold text-zinc-900">
                                {lead.custom_name || lead.push_name || lead.phone}
                              </span>
                              <span className="font-mono-num shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600">
                                L{lead.followup_step}
                              </span>
                            </div>
                            <div className="font-mono-num text-[11px] text-zinc-500">+{lead.phone}</div>
                            <p className="mt-1 truncate text-xs text-zinc-600">
                              {lead.last_message_content || "—"}
                            </p>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                  {filteredLeads.length > visibleLeadCount && (
                    <div className="p-2.5 text-center">
                      <button
                        type="button"
                        onClick={() => setVisibleLeadCount((c) => c + 50)}
                        className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                      >
                        Tampilkan 50 lagi ({filteredLeads.length - visibleLeadCount} tersisa)
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Chat messages */}
          <div className="flex min-h-0 flex-col md:col-span-2">
            {!activeLead ? (
              <div className="flex flex-1 items-center justify-center text-sm text-zinc-500">
                Pilih kontak untuk melihat riwayat chat
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between border-b border-zinc-200/80 px-4 py-3">
                  <div className="flex items-center gap-2.5">
                    <LeadAvatar
                      name={activeLead.custom_name || activeLead.push_name || "Tanpa Nama"}
                      avatarUrl={activeLead.profile_pic_url}
                      size="sm"
                    />
                    <div>
                      <div className="font-semibold text-zinc-900">
                        {activeLead.custom_name || activeLead.push_name || "Tanpa Nama"}
                      </div>
                      <div className="font-mono-num text-xs text-zinc-500">+{activeLead.phone}</div>
                    </div>
                  </div>
                  <span className="font-mono-num rounded-full bg-zinc-100 px-2.5 py-0.5 text-xs font-medium text-zinc-700">
                    Layer terkirim: {activeLead.followup_step}
                  </span>
                </div>

                <div
                  ref={messagesContainerRef}
                  className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-[#F3F4F6] p-4 pb-6"
                >
                  {loadingMsgs ? (
                    <div className="space-y-2">
                      <div className="h-12 w-56 animate-pulse rounded-xl bg-white/70" />
                      <div className="ml-auto h-12 w-56 animate-pulse rounded-xl bg-emerald-100/70" />
                    </div>
                  ) : messages.length === 0 ? (
                    <div className="py-10 text-center text-xs text-zinc-500">Belum ada pesan</div>
                  ) : (
                    messages.map((m) => {
                      const isOutgoing = m.sender_type !== "customer";
                      return (
                        <div
                          key={m.id}
                          className={`flex ${isOutgoing ? "justify-end" : "justify-start"}`}
                        >
                          <div
                            className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm shadow-xs ${
                              m.sender_type === "bot"
                                ? "bg-zinc-900 text-white"
                                : m.sender_type === "admin"
                                  ? "bg-emerald-600 text-white"
                                  : "border border-zinc-200/80 bg-white text-zinc-800"
                            }`}
                          >
                            <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide opacity-75">
                              {m.sender_type === "bot"
                                ? "Auto Follow-Up"
                                : m.sender_type === "admin"
                                  ? "Admin"
                                  : "Pelanggan"}
                            </div>
                            <p className="whitespace-pre-wrap break-words leading-relaxed">{m.content}</p>
                            <div className="font-mono-num mt-1 text-right text-[10px] opacity-70">
                              {formatWib(m.created_at)}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>

                <form
                  onSubmit={handleSendManual}
                  className="flex items-center gap-3 border-t border-zinc-200/80 bg-white px-4 py-3.5"
                >
                  <input
                    type="text"
                    placeholder="Ketik balasan manual ke WhatsApp..."
                    value={draftMsg}
                    onChange={(e) => setDraftMsg(e.target.value)}
                    className="min-w-0 flex-1 rounded-xl border border-zinc-300 px-3.5 py-2.5 text-sm focus:border-emerald-600 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={sending || !draftMsg.trim()}
                    className="btn-tactile inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <Send className="h-4 w-4" />
                    Kirim
                  </button>
                </form>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-zinc-200/80 bg-white shadow-xs">
          {filteredLogs.length === 0 ? (
            <div className="p-10 text-center text-sm text-zinc-500">
              Belum ada log pengiriman auto follow-up untuk filter ini.
            </div>
          ) : (
            <>
              <div className="max-h-[600px] divide-y divide-zinc-100 overflow-y-auto">
                {paginatedLogs.map((log) => (
                  <div
                    key={log.id}
                    className="flex flex-col gap-1.5 p-4 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {log.status === "sent" ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                        ) : (
                          <XCircle className="h-4 w-4 shrink-0 text-red-600" />
                        )}
                        <span className="font-semibold text-zinc-900">
                          {log.custom_name || log.push_name || log.phone || `Lead #${log.lead_id}`}
                        </span>
                        <span className="font-mono-num rounded-md bg-zinc-100 px-2 py-0.5 text-xs font-medium text-zinc-700">
                          Layer #{log.layer_number}
                        </span>
                        <span className="inline-flex items-center gap-1 rounded-md bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700">
                          {log.mode === "ai" ? (
                            <>
                              <Bot className="h-3 w-3" /> AI
                            </>
                          ) : (
                            <>
                              <FileText className="h-3 w-3" /> Manual
                            </>
                          )}
                        </span>
                        {log.status === "sent" &&
                          (log.replied_at ? (
                            <span className="font-mono-num rounded-md bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700">
                              Dijawab
                              {log.reply_delay_minutes !== null
                                ? ` (${log.reply_delay_minutes} mnt)`
                                : ""}
                            </span>
                          ) : (
                            <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-xs text-zinc-500">
                              Belum dijawab
                            </span>
                          ))}
                      </div>
                      <p className="break-words text-sm text-zinc-700">{log.content}</p>
                      {log.error_message && (
                        <p className="break-words text-xs text-red-600">Error: {log.error_message}</p>
                      )}
                    </div>
                    <div className="font-mono-num shrink-0 text-xs text-zinc-400">
                      {formatWib(log.created_at)}
                    </div>
                  </div>
                ))}
              </div>
              {totalLogPages > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50/70 px-4 py-2.5 text-xs text-zinc-600">
                  <span className="font-mono-num">
                    Menampilkan {(safeLogPage - 1) * LOGS_PER_PAGE + 1}–
                    {Math.min(safeLogPage * LOGS_PER_PAGE, filteredLogs.length)} dari{" "}
                    {filteredLogs.length} log
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={safeLogPage <= 1}
                      onClick={() => setLogPage((p) => Math.max(1, p - 1))}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      Prev
                    </button>
                    <span className="font-mono-num px-2 font-semibold text-zinc-800">
                      {safeLogPage} / {totalLogPages}
                    </span>
                    <button
                      type="button"
                      disabled={safeLogPage >= totalLogPages}
                      onClick={() => setLogPage((p) => Math.min(totalLogPages, p + 1))}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                    >
                      Next
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
