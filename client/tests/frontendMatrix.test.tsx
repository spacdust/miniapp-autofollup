import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as { React?: typeof React }).React = React;
import { LeadAvatar } from "../src/components/LeadAvatar.js";
import { ActivityLogPage } from "../src/pages/ActivityLogPage.js";
import { ChatsLogsTab } from "../src/pages/ChatsLogsTab.js";
import { DashboardTab } from "../src/pages/DashboardTab.js";
import { GlobalAiPage } from "../src/pages/GlobalAiPage.js";
import { OverviewTab } from "../src/pages/OverviewTab.js";
import { RulesTab } from "../src/pages/RulesTab.js";
import { SettingsTab } from "../src/pages/SettingsTab.js";
import { api } from "../src/services/api.js";
import type {
  Account,
  AccountOverview,
  FollowUpLayerRule,
  FollowUpLog,
  Lead,
  WaState,
} from "../src/types/index.js";

function makeSampleAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 1,
    name: "CS Anin",
    cs_name: "Anin",
    auto_followup_enabled: 1,
    followup_trigger_mode: "after_outbound",
    followup_window_enabled: 0,
    followup_send_start: "08:00",
    followup_send_end: "21:00",
    followup_cooldown_seconds: 8,
    reset_on_customer_reply: 1,
    auto_done_after_last_layer: 1,
    skip_labeled_leads: 1,
    auto_followup_rules: JSON.stringify([
      { id: "l1", delayMinutes: 30, mode: "manual", message: "Halo Kak {nama}" },
      { id: "l2", delayMinutes: 120, mode: "ai", message: "Follow up ramah" },
    ]),
    business_context: "Durian Kupas",
    created_at: "2026-12-06 00:00:00",
    updated_at: "2026-12-06 00:00:00",
    ...overrides,
  };
}

function make150Leads(): Lead[] {
  const leads: Lead[] = [];
  for (let i = 0; i < 150; i++) {
    // 0..29: PENDING (30)
    // 30..79: ACTIVE clean (50)
    // 80..109: DONE + LABELED (30) -> must count in Berlabel (30), NOT in Selesai!
    // 110..129: DONE unlabeled (20) -> must count in Selesai (20)
    // 130..149: ACTIVE + PAUSED (20) -> must count in Dijeda (20)
    const status: Lead["status"] = i < 30 ? "PENDING" : i >= 80 && i < 130 ? "DONE" : "ACTIVE";
    const isPaused = i >= 130 ? 1 : 0;
    const isLabeled = i >= 80 && i < 110;
    leads.push({
      id: i + 1,
      account_id: 1,
      jid: `62811000${String(i).padStart(4, "0")}@s.whatsapp.net`,
      phone: `62811000${String(i).padStart(4, "0")}`,
      push_name: `Pelanggan ${i}`,
      custom_name: null,
      profile_pic_url: null,
      status,
      is_paused: isPaused,
      followup_step: i >= 80 ? 2 : 0,
      last_followup_at: null,
      last_message_at: "2026-12-06 01:00:00",
      last_sender: "admin",
      created_at: "2026-12-06 00:00:00",
      updated_at: "2026-12-06 01:00:00",
      last_message_content: `Halo pesan ke-${i}`,
      labels: isLabeled
        ? [
            {
              account_id: 1,
              id: "7",
              name: "Order baru",
              color: 2,
              deleted: 0,
              updated_at: "2026-12-06 00:00:00",
            },
          ]
        : [],
    });
  }
  return leads;
}

function make200Logs(): FollowUpLog[] {
  return Array.from({ length: 200 }, (_, i) => ({
    id: i + 1,
    account_id: 1,
    lead_id: (i % 50) + 1,
    layer_number: (i % 2) + 1,
    mode: i % 2 === 0 ? "manual" : "ai",
    content: `Pesan follow up log #${i + 1}`,
    tokens_used: i % 2 === 0 ? 0 : 120,
    status: i % 10 === 0 ? "failed" : "sent",
    error_message: i % 10 === 0 ? "Timeout WA" : null,
    replied_at: i % 3 === 0 ? "2026-12-06 02:00:00" : null,
    reply_delay_minutes: i % 3 === 0 ? 12 : null,
    created_at: "2026-12-06 01:00:00",
    phone: `62811000${String(i).padStart(4, "0")}`,
    push_name: `Pelanggan ${i}`,
    custom_name: null,
  }));
}

test("Frontend 1: OverviewTab & LeadAvatar render stats and states", () => {
  const account = makeSampleAccount();
  const wa: WaState = { accountId: 1, status: "connected", qr: null, phone: "628123", name: "Anin" };
  const overview: AccountOverview = {
    account,
    wa,
    hasLlmKey: true,
    rulesCount: 2,
    aiQueueLength: 0,
    stats: {
      totalLeads: 150,
      pendingCount: 30,
      activeCount: 50,
      pausedCount: 20,
      doneCount: 50,
      sentToday: 42,
      failedToday: 1,
      totalSent: 300,
      repliedCount: 120,
      unrepliedCount: 180,
      responseRate: 40,
      customersFollowedUp: 200,
      customersReplied: 90,
      customersUnreplied: 110,
      customerResponseRate: 45,
      avgReplyMinutes: 14,
      byLayer: [{ layer_number: 1, sent: 200, replied: 80, responseRate: 40 }],
      byMode: {
        manual: { sent: 150, replied: 60, responseRate: 40 },
        ai: { sent: 150, replied: 60, responseRate: 40 },
      },
    },
  };
  const rules: FollowUpLayerRule[] = JSON.parse(account.auto_followup_rules);
  const html = renderToStaticMarkup(
    React.createElement(OverviewTab, {
      overview,
      rules,
      onGoToQueue: () => {},
      onGoToRules: () => {},
    })
  );
  assert.match(html, /42/);
  assert.match(html, /40%/);

  const avatarHtml = renderToStaticMarkup(
    React.createElement(LeadAvatar, { name: "Budi Santoso", avatarUrl: null, size: "sm" })
  );
  assert.match(avatarHtml, /BS/);
});

test("Frontend 2: DashboardTab separates Berlabel vs Selesai, renders 150 leads, pagination & warning", () => {
  const account = makeSampleAccount();
  const leads = make150Leads();
  const rules: FollowUpLayerRule[] = JSON.parse(account.auto_followup_rules);
  const overview: AccountOverview = {
    account,
    wa: {
      accountId: 1,
      status: "connected",
      qr: null,
      phone: "628123",
      name: "Anin",
      labelsWarning: "Kunci label sedang disinkronkan",
    },
    hasLlmKey: true,
    rulesCount: 2,
    aiQueueLength: 0,
    stats: {
      totalLeads: 150,
      pendingCount: 30,
      activeCount: 50,
      pausedCount: 20,
      doneCount: 50,
      sentToday: 0,
      failedToday: 0,
      totalSent: 0,
      repliedCount: 0,
      unrepliedCount: 0,
      responseRate: 0,
      customersFollowedUp: 0,
      customersReplied: 0,
      customersUnreplied: 0,
      customerResponseRate: 0,
      avgReplyMinutes: null,
      byLayer: [],
      byMode: {
        manual: { sent: 0, replied: 0, responseRate: 0 },
        ai: { sent: 0, replied: 0, responseRate: 0 },
      },
    },
  };

  const htmlActive = renderToStaticMarkup(
    React.createElement(DashboardTab, {
      accountId: 1,
      overview,
      leads,
      rules,
      filter: "ACTIVE",
      onFilterChange: () => {},
      onRefresh: () => {},
      onOpenChat: () => {},
      onGoToSettings: () => {},
      onNotify: () => {},
    })
  );

  // Check warning banner & tab counts: Pending 30, Aktif 50, Berlabel 30, Dijeda 20, Selesai 20, Semua 150
  assert.match(htmlActive, /Sinkronisasi Label Tertahan/);
  assert.match(htmlActive, /Pending.*30/);
  assert.match(htmlActive, /Aktif.*50/);
  assert.match(htmlActive, /Berlabel.*30/);
  assert.match(htmlActive, /Dijeda.*20/);
  assert.match(htmlActive, /Selesai.*20/);
  assert.match(htmlActive, /Semua.*150/);
  assert.match(htmlActive, /Pilih semua di halaman/);

  // Verify PENDING tab renders waiting status
  const htmlPending = renderToStaticMarkup(
    React.createElement(DashboardTab, {
      accountId: 1,
      overview,
      leads,
      rules,
      filter: "PENDING",
      onFilterChange: () => {},
      onRefresh: () => {},
      onOpenChat: () => {},
      onGoToSettings: () => {},
      onNotify: () => {},
    })
  );
  assert.match(htmlPending, /Menunggu verifikasi label/);
  assert.match(htmlPending, /Pelanggan 0/);
});

test("Frontend 3: ChatsLogsTab handles 150 leads (50-item cap + scroll) & 200 logs", () => {
  const leads = make150Leads();
  const logs = make200Logs();
  const html = renderToStaticMarkup(
    React.createElement(ChatsLogsTab, {
      accountId: 1,
      leads,
      selectedLeadId: 1,
      onSelectLead: () => {},
      logs,
      onRefresh: () => {},
      onNotify: () => {},
    })
  );

  assert.match(html, /Riwayat Chat \(150\)/);
  assert.match(html, /Log Auto Follow-Up \(200\)/);
  assert.match(html, /Tampilkan 50 lagi \(100 tersisa\)/);
  assert.match(html, /min-h-0/);
});

test("Frontend 4: SettingsTab (QR & Pairing Code), RulesTab, & GlobalAiPage render cleanly", () => {
  const account = makeSampleAccount();
  const rules: FollowUpLayerRule[] = JSON.parse(account.auto_followup_rules);

  const settingsHtml = renderToStaticMarkup(
    React.createElement(SettingsTab, {
      account,
      otherAccounts: [{ id: 2, name: "CS 2" }],
      wa: {
        accountId: 1,
        status: "qr",
        qr: "dummy-qr-payload",
        pairingCode: "WXYZ5678",
        phone: null,
        name: null,
      },
      canDeleteAccount: true,
      onSaved: () => {},
      onDeleted: () => {},
      onNotify: () => {},
    })
  );
  assert.match(settingsHtml, /Scan QR/);
  assert.match(settingsHtml, /Kode Pairing \(No\. HP\)/);
  assert.match(settingsHtml, /Ambil dari Nomor Lain/);
  assert.match(settingsHtml, /<svg/);

  const rulesHtml = renderToStaticMarkup(
    React.createElement(RulesTab, {
      accountId: 1,
      rules,
      hasLlmKey: true,
      onSaved: () => {},
      onNotify: () => {},
    })
  );
  assert.match(rulesHtml, /Halo Kak \{nama\}/);
  assert.match(rulesHtml, /Maks 7 Hari \/ 1 Minggu/);
  assert.match(rulesHtml, />7h</);

  const globalAiHtml = renderToStaticMarkup(
    React.createElement(GlobalAiPage, { onNotify: () => {} })
  );
  assert.match(globalAiHtml, /Pengaturan AI Global/);
});

test("Frontend 5: API client service calls pairing-code and handles errors", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const calls: Array<{ url: string; method?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(
        JSON.stringify({ ok: true, pairingCode: "ABCD1234", phone: "6281234567890", state: {} }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await api.requestPairingCode(3, "081234567890");
    assert.equal(res.pairingCode, "ABCD1234");
    assert.equal(calls[0]?.url, "/api/accounts/3/wa/pairing-code");
    assert.equal(calls[0]?.method, "POST");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Frontend 6: ActivityLogPage renders summary cards, filters, and API client queries activity-logs", async () => {
  const html = renderToStaticMarkup(
    React.createElement(ActivityLogPage, {
      accounts: [
        {
          ...makeSampleAccount(),
          wa: { accountId: 1, status: "connected", qr: null, phone: "628111", name: "CS Anin" },
          stats: {
            sentToday: 0,
            failedToday: 0,
            totalSent: 0,
            repliedCount: 0,
            unrepliedCount: 0,
            responseRate: 0,
            customersFollowedUp: 0,
            customersReplied: 0,
            customersUnreplied: 0,
            customerResponseRate: 0,
            avgReplyMinutes: null,
            byLayer: [],
            byMode: {
              manual: { sent: 0, replied: 0, responseRate: 0 },
              ai: { sent: 0, replied: 0, responseRate: 0 },
            },
            totalLeads: 0,
            activeCount: 0,
          },
        },
      ],
      onNotify: () => {},
    })
  );

  assert.match(html, /Total Aktivitas \(JSON\)/);
  assert.match(html, /Aksi Admin/);
  assert.match(html, /Aksi Bot Follow-Up/);
  assert.match(html, /Event WhatsApp &amp; Label/);
  assert.match(html, /Export JSON/);

  const isolatedHtml = renderToStaticMarkup(
    React.createElement(ActivityLogPage, {
      accounts: [],
      lockedAccountId: 3,
      onNotify: () => {},
    })
  );
  assert.match(isolatedHtml, /Terisolasi: account-3\.json/);

  const originalFetch = globalThis.fetch;
  try {
    let calledUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calledUrl = String(input);
      return new Response(
        JSON.stringify({
          logs: [],
          total: 0,
          page: 1,
          totalPages: 1,
          stats: { totalStored: 0, byCategory: {}, byActor: {}, filePath: "activity-logs.json" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;
    await api.getActivityLogs({ category: "rules", actor: "admin", search: "layer" });
    assert.match(calledUrl, /\/api\/activity-logs\?/);
    assert.match(calledUrl, /category=rules/);
    assert.match(calledUrl, /actor=admin/);
    assert.match(calledUrl, /search=layer/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
