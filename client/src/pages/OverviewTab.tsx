import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  FileText,
  MessageSquare,
  Send,
  Users,
} from "lucide-react";
import type { AccountOverview, FollowUpLayerRule } from "../types";

interface OverviewTabProps {
  overview: AccountOverview | null;
  rules: FollowUpLayerRule[];
  onGoToQueue: () => void;
  onGoToRules: () => void;
}

export function OverviewTab({
  overview,
  rules,
  onGoToQueue,
  onGoToRules,
}: OverviewTabProps) {
  const stats = overview?.stats;

  return (
    <div className="space-y-6">
      {/* Section 1: Evaluasi Per Customer */}
      <section className="rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 pb-4">
          <div>
            <h2 className="text-base font-bold text-zinc-900">
              Evaluasi Per Customer
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Dihitung per kontak unik yang pernah menerima pesan follow-up dari nomor ini.
            </p>
          </div>
          <div className="font-mono-num rounded-full bg-emerald-50 px-3.5 py-1.5 text-xs font-semibold text-emerald-700">
            Customer Response Rate: {stats?.customerResponseRate ?? 0}%
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 p-4">
            <div className="flex items-center justify-between text-xs font-medium text-zinc-500">
              <span>Customer Difollow-Up</span>
              <Users className="h-4 w-4 text-zinc-400" />
            </div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-zinc-900">
              {stats?.customersFollowedUp ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              Dari total {stats?.totalLeads ?? 0} kontak
            </div>
          </div>

          <div className="rounded-xl border border-emerald-200/70 bg-emerald-50/50 p-4">
            <div className="flex items-center justify-between text-xs font-medium text-emerald-800">
              <span>Customer Membalas</span>
              <MessageSquare className="h-4 w-4 text-emerald-600" />
            </div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-emerald-700">
              {stats?.customersReplied ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-emerald-700/80">
              {stats?.customerResponseRate ?? 0}% merespons follow-up
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 p-4">
            <div className="flex items-center justify-between text-xs font-medium text-zinc-500">
              <span>Tidak Membalas</span>
              <Clock className="h-4 w-4 text-zinc-400" />
            </div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-zinc-700">
              {stats?.customersUnreplied ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              Belum ada balasan masuk
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 p-4">
            <div className="flex items-center justify-between text-xs font-medium text-zinc-500">
              <span>Antrean Aktif / Selesai</span>
              <CheckCircle2 className="h-4 w-4 text-zinc-400" />
            </div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-zinc-900">
              {stats?.activeCount ?? 0}{" "}
              <span className="text-sm font-medium text-zinc-400">
                / {stats?.doneCount ?? 0}
              </span>
            </div>
            <button
              type="button"
              onClick={onGoToQueue}
              className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline"
            >
              Lihat Antrean <ArrowRight className="h-3 w-3" />
            </button>
          </div>
        </div>
      </section>

      {/* Section 2: Evaluasi Per Pesan Follow-Up */}
      <section className="rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 pb-4">
          <div>
            <h2 className="text-base font-bold text-zinc-900">
              Aktivitas & Kecepatan Balas (Per Pesan)
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Statistik total pesan follow-up yang terkirim dari seluruh layer.
            </p>
          </div>
          <div className="font-mono-num rounded-full bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-700">
            Message Response Rate: {stats?.responseRate ?? 0}%
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 p-4">
            <div className="flex items-center justify-between text-xs font-medium text-zinc-500">
              <span>Terkirim Hari Ini</span>
              <Send className="h-4 w-4 text-zinc-400" />
            </div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-zinc-900">
              {stats?.sentToday ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              Total terkirim: {stats?.totalSent ?? 0}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 p-4">
            <div className="text-xs font-medium text-zinc-500">Pesan Dijawab</div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-emerald-700">
              {stats?.repliedCount ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              Dari {stats?.totalSent ?? 0} pesan terkirim
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 p-4">
            <div className="text-xs font-medium text-zinc-500">Pesan Tidak Dijawab</div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-zinc-700">
              {stats?.unrepliedCount ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              Gagal kirim hari ini: {stats?.failedToday ?? 0}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 p-4">
            <div className="text-xs font-medium text-zinc-500">Rata-rata Waktu Balas</div>
            <div className="font-mono-num mt-2 text-2xl font-bold text-zinc-900">
              {stats?.avgReplyMinutes !== null && stats?.avgReplyMinutes !== undefined
                ? stats.avgReplyMinutes >= 60
                  ? `${(stats.avgReplyMinutes / 60).toFixed(1)} jam`
                  : `${stats.avgReplyMinutes} mnt`
                : "—"}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              Sejak pesan follow-up terkirim
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Breakdown Per Layer & Manual vs AI */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between border-b border-zinc-100 pb-3">
            <div>
              <h3 className="text-sm font-bold text-zinc-900">Efektivitas Per Layer</h3>
              <p className="text-xs text-zinc-500">
                Layer mana yang paling sering memicu balasan customer.
              </p>
            </div>
            <button
              type="button"
              onClick={onGoToRules}
              className="text-xs font-semibold text-emerald-700 hover:underline"
            >
              Atur ({rules.length} Layer)
            </button>
          </div>

          {!stats?.byLayer || stats.byLayer.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-500">
              Belum ada data pengiriman follow-up per layer.
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              {stats.byLayer.map((item) => (
                <div key={item.layerNumber} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-zinc-800">
                      Layer #{item.layerNumber}
                    </span>
                    <span className="font-mono-num text-zinc-600">
                      {item.replied}/{item.sent} dijawab ({item.responseRate}%)
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-100">
                    <div
                      className="h-full rounded-full bg-emerald-600 transition-all"
                      style={{ width: `${item.responseRate}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs">
          <div className="border-b border-zinc-100 pb-3">
            <h3 className="text-sm font-bold text-zinc-900">Perbandingan Template Manual vs AI</h3>
            <p className="text-xs text-zinc-500">
              Mengukur gaya pesan mana yang lebih banyak direspons customer.
            </p>
          </div>

          <div className="mt-4 space-y-4">
            <div className="rounded-xl border border-zinc-100 bg-zinc-50/70 p-3.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-800">
                  <FileText className="h-3.5 w-3.5 text-zinc-600" />
                  Template Manual
                </span>
                <span className="font-mono-num text-xs font-bold text-zinc-900">
                  {stats?.byMode?.manual?.replied ?? 0}/{stats?.byMode?.manual?.sent ?? 0} (
                  {stats?.byMode?.manual?.responseRate ?? 0}%)
                </span>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-zinc-200/70">
                <div
                  className="h-full rounded-full bg-zinc-800 transition-all"
                  style={{ width: `${stats?.byMode?.manual?.responseRate ?? 0}%` }}
                />
              </div>
            </div>

            <div className="rounded-xl border border-zinc-100 bg-zinc-50/70 p-3.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-800">
                  <Bot className="h-3.5 w-3.5 text-emerald-600" />
                  AI Kontekstual
                </span>
                <span className="font-mono-num text-xs font-bold text-emerald-700">
                  {stats?.byMode?.ai?.replied ?? 0}/{stats?.byMode?.ai?.sent ?? 0} (
                  {stats?.byMode?.ai?.responseRate ?? 0}%)
                </span>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-zinc-200/70">
                <div
                  className="h-full rounded-full bg-emerald-600 transition-all"
                  style={{ width: `${stats?.byMode?.ai?.responseRate ?? 0}%` }}
                />
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
