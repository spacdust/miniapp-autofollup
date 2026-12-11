import fs from "node:fs";
import path from "node:path";
import type { Server as SocketIOServer } from "socket.io";
import { env } from "../config/env.js";
import {
  accountRepo,
  followUpLogRepo,
  labelRepo,
  leadRepo,
  messageRepo,
  type Account,
  type Lead,
} from "../database/repositories.js";
import { generateFollowUpMessage } from "../llm/followUpAi.js";
import { recordActivity } from "../utils/activityLog.js";
import { logger } from "../utils/logger.js";
import {
  getWaConnectedAt,
  getWaState,
  isAccountLabelsReady,
  resolveLeadChatKeys,
  sendWhatsAppImage,
  sendWhatsAppText,
  syncLatestLabelsIncremental,
} from "./client.js";
import { enqueueFollowUp } from "./sendQueue.js";

export interface FollowUpLayerRule {
  id: string;
  delayMinutes: number;
  mode: "manual" | "ai";
  message: string;
  imageUrl?: string;
}

export function parseSqliteUtcMs(isoLike: string | null | undefined): number | null {
  if (!isoLike) return null;
  const normalized = isoLike.includes("T") ? isoLike : `${isoLike.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

export function parseFollowUpRules(raw: string | undefined): FollowUpLayerRule[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item, idx) => {
        const obj = item as Partial<FollowUpLayerRule>;
        const delay = Math.min(10080, Math.max(1, Number(obj.delayMinutes ?? 30) || 30));
        const mode: "manual" | "ai" = obj.mode === "ai" ? "ai" : "manual";
        const message = String(obj.message ?? "").trim();
        const imageUrl = typeof obj.imageUrl === "string" ? obj.imageUrl.trim() : "";
        return {
          id: String(obj.id ?? `layer-${idx + 1}`),
          delayMinutes: delay,
          mode,
          message,
          ...(imageUrl ? { imageUrl } : {}),
        };
      })
      .filter((r) => r.mode === "ai" || r.message.length > 0 || Boolean(r.imageUrl));
  } catch {
    return [];
  }
}

function isWithinWibWindow(account: Account): boolean {
  if (!account.followup_window_enabled) return true;

  const parseMinutes = (hhmm: string, fallback: number): number => {
    const [h, m] = hhmm.split(":").map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return fallback;
    return h * 60 + m;
  };

  const startMin = parseMinutes(account.followup_send_start || "08:00", 8 * 60);
  const endMin = parseMinutes(account.followup_send_end || "21:00", 21 * 60);

  const wibDate = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const nowMin = wibDate.getUTCHours() * 60 + wibDate.getUTCMinutes();

  if (startMin <= endMin) {
    return nowMin >= startMin && nowMin <= endMin;
  }
  return nowMin >= startMin || nowMin <= endMin;
}

export async function sendFollowUpToLead(
  lead: Lead,
  step: number,
  rule: FollowUpLayerRule,
  io: SocketIOServer
): Promise<void> {
  const customerName = lead.custom_name?.trim() || lead.push_name?.trim() || "Kak";
  let text = "";
  let tokensUsed = 0;

  if (rule.mode === "ai") {
    try {
      // Routed automatically through Global AI Queue
      const generated = await generateFollowUpMessage(lead, step, rule.message);
      text = generated.text;
      tokensUsed = generated.tokensUsed;
    } catch (aiErr) {
      logger.warn(
        { aiErr, accountId: lead.account_id, leadId: lead.id, layer: step + 1 },
        "AI follow-up failed, using safe fallback"
      );
      text = `Halo Kak ${customerName} 😊 Ada yang masih ingin ditanyakan atau mau lanjut dibantu proses?`;
    }
  } else {
    text = rule.message.replace(/\{nama\}/gi, customerName).trim();
  }

  if (!text && !rule.imageUrl) return;

  let imageBuffer: Buffer | null = null;
  if (rule.imageUrl) {
    try {
      if (rule.imageUrl.startsWith("/api/uploads/")) {
        const filePath = path.join(
          env.rootDir,
          "data",
          "uploads",
          path.basename(rule.imageUrl)
        );
        if (fs.existsSync(filePath)) {
          imageBuffer = fs.readFileSync(filePath);
        }
      } else if (/^https?:\/\//i.test(rule.imageUrl)) {
        const res = await fetch(rule.imageUrl);
        if (res.ok) {
          imageBuffer = Buffer.from(await res.arrayBuffer());
        }
      }
    } catch (imgErr) {
      logger.warn({ imgErr, imageUrl: rule.imageUrl }, "Failed to load follow-up image");
    }
  }

  if (!text && !imageBuffer) return;

  try {
    const waMessageId = imageBuffer
      ? await sendWhatsAppImage(lead.account_id, lead.jid, imageBuffer, text || undefined)
      : await sendWhatsAppText(lead.account_id, lead.jid, text);

    const displayContent = imageBuffer
      ? text
        ? `📷 ${text}`
        : "📷 Gambar follow-up"
      : text;

    const savedMsg = messageRepo.create({
      accountId: lead.account_id,
      leadId: lead.id,
      waMessageId,
      senderType: "bot",
      messageType: imageBuffer ? "image" : "text",
      content: displayContent,
      tokensUsed,
    });
    const acc = accountRepo.findById(lead.account_id);
    const totalRules = acc ? parseFollowUpRules(acc.auto_followup_rules).length : 0;
    const autoDone = acc ? acc.auto_done_after_last_layer !== 0 : true;
    const markDone = autoDone && totalRules > 0 && step + 1 >= totalRules;

    const updatedLead = leadRepo.markFollowUpSent(lead.id, step + 1, markDone) ?? lead;
    const log = followUpLogRepo.create({
      accountId: lead.account_id,
      leadId: lead.id,
      layerNumber: step + 1,
      mode: rule.mode,
      content: displayContent,
      tokensUsed,
      status: "sent",
    });

    io.emit("chat:message", {
      accountId: lead.account_id,
      leadId: lead.id,
      message: savedMsg,
    });
    io.emit("lead:updated", { accountId: lead.account_id, lead: updatedLead });
    io.emit("followup:log", { accountId: lead.account_id, log });
    recordActivity({
      category: "followup",
      action: "followup.sent",
      actor: "bot",
      accountId: lead.account_id,
      accountName: acc?.name,
      leadId: lead.id,
      phone: lead.phone,
      summary: `Bot mengirim follow-up layer ${step + 1} (${rule.mode}) ke ${lead.phone}`,
      after: { status: updatedLead.status, step: updatedLead.followup_step, mode: rule.mode },
    });

    logger.info(
      {
        accountId: lead.account_id,
        leadId: lead.id,
        phone: lead.phone,
        layer: step + 1,
        mode: rule.mode,
      },
      "Auto follow-up sent"
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "Gagal kirim WA";
    const log = followUpLogRepo.create({
      accountId: lead.account_id,
      leadId: lead.id,
      layerNumber: step + 1,
      mode: rule.mode,
      content: text,
      tokensUsed,
      status: "failed",
      errorMessage: errMsg,
    });
    io.emit("followup:log", { accountId: lead.account_id, log });
    recordActivity({
      category: "followup",
      action: "followup.failed",
      actor: "bot",
      accountId: lead.account_id,
      leadId: lead.id,
      phone: lead.phone,
      summary: `Gagal mengirim follow-up layer ${step + 1} ke ${lead.phone}: ${errMsg}`,
      meta: { error: errMsg, layer: step + 1 },
    });
    logger.warn(
      { err, accountId: lead.account_id, leadId: lead.id, layer: step + 1 },
      "Failed to send auto follow-up"
    );
  }
}

const STARTUP_SETTLE_MS = 5_000;
const PENDING_HOLD_MS = 10_000;
let isTickRunning = false;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
const inFlightLeadIds = new Set<number>();

export async function verifyPendingLeadsForAccount(
  account: Account,
  io: SocketIOServer
): Promise<boolean> {
  if (getWaState(account.id).status !== "connected") return false;
  const connectedAt = getWaConnectedAt(account.id);
  if (!connectedAt || Date.now() - connectedAt < STARTUP_SETTLE_MS) {
    return false;
  }

  const skipLabeled = account.skip_labeled_leads !== 0;
  const pendingLeads = leadRepo.listPendingByAccount(account.id);

  // Always ensure live labels are synced after connect (and periodically incremental-sync for DONE/ACTIVE leads)
  if (!isAccountLabelsReady(account.id) || pendingLeads.length > 0) {
    const synced = await syncLatestLabelsIncremental(account.id, true);
    if (!synced) return false;
  } else {
    await syncLatestLabelsIncremental(account.id, false);
  }

  if (skipLabeled) {
    for (const labeledLead of leadRepo.listActiveLabeledLeads(account.id)) {
      const lbls = labelRepo.getForLead(labeledLead.id);
      const doneLead = leadRepo.setStatus(labeledLead.id, "DONE") ?? labeledLead;
      io.emit("lead:updated", {
        accountId: account.id,
        lead: { ...doneLead, labels: lbls },
      });
      recordActivity({
        category: "label",
        action: "lead.active_to_done_labeled",
        actor: "bot",
        accountId: account.id,
        accountName: account.name,
        leadId: labeledLead.id,
        phone: labeledLead.phone,
        summary: `Kontak ${labeledLead.phone} dipindah ACTIVE → DONE (terdeteksi label WA)`,
        before: { status: "ACTIVE" },
        after: { status: "DONE", labels: lbls.map((l) => l.name) },
      });
    }
  }

  const nowMs = Date.now();
  for (const lead of pendingLeads) {
    const chatKeys = await resolveLeadChatKeys(account.id, lead.jid, lead.phone);
    labelRepo.syncLabelsForLead(account.id, lead.id, chatKeys);
    const hasLabel =
      labelRepo.getForLead(lead.id).length > 0 ||
      labelRepo.hasChatLabel(account.id, chatKeys);

    if (skipLabeled && hasLabel) {
      const lbls = labelRepo.getForLead(lead.id);
      const updated = leadRepo.setStatus(lead.id, "DONE") ?? lead;
      io.emit("lead:updated", {
        accountId: account.id,
        lead: { ...updated, labels: lbls },
      });
      recordActivity({
        category: "label",
        action: "lead.pending_to_done_labeled",
        actor: "bot",
        accountId: account.id,
        accountName: account.name,
        leadId: lead.id,
        phone: lead.phone,
        summary: `Kontak ${lead.phone} dipindah PENDING → DONE (terdeteksi label WA)`,
        before: { status: "PENDING" },
        after: { status: "DONE", labels: lbls.map((l) => l.name) },
      });
      continue;
    }

    // Maximize Pending gate: hold newly arrived/reset leads for at least 10s
    // so late-arriving labels from the main phone are caught before entering Aktif
    const updatedAtMs = parseSqliteUtcMs(lead.updated_at) ?? 0;
    if (nowMs - updatedAtMs < PENDING_HOLD_MS) {
      continue;
    }

    const updated = leadRepo.setStatus(lead.id, "ACTIVE") ?? lead;
    io.emit("lead:updated", {
      accountId: account.id,
      lead: { ...updated, labels: labelRepo.getForLead(lead.id) },
    });
    recordActivity({
      category: "lead",
      action: "lead.pending_to_active",
      actor: "bot",
      accountId: account.id,
      accountName: account.name,
      leadId: lead.id,
      phone: lead.phone,
      summary: `Kontak ${lead.phone} lolos verifikasi Pending → Aktif`,
      before: { status: "PENDING" },
      after: { status: "ACTIVE" },
    });
  }

  return true;
}

async function processAccountTick(account: Account, io: SocketIOServer): Promise<void> {
  if (getWaState(account.id).status !== "connected") return;

  const verified = await verifyPendingLeadsForAccount(account, io);
  if (!verified) return;

  if (!account.auto_followup_enabled) return;
  if (!isWithinWibWindow(account)) return;

  const rules = parseFollowUpRules(account.auto_followup_rules);
  if (rules.length === 0) return;

  const triggerMode =
    account.followup_trigger_mode === "after_any" ? "after_any" : "after_outbound";
  const skipLabeled = account.skip_labeled_leads !== 0;
  if (skipLabeled && !isAccountLabelsReady(account.id)) {
    return;
  }
  const candidates = leadRepo.listFollowUpCandidates(account.id, triggerMode, skipLabeled);
  if (skipLabeled) {
    for (const labeledLead of leadRepo.listActiveLabeledLeads(account.id)) {
      const lbls = labelRepo.getForLead(labeledLead.id);
      const doneLead = leadRepo.setStatus(labeledLead.id, "DONE") ?? labeledLead;
      io.emit("lead:updated", {
        accountId: account.id,
        lead: { ...doneLead, labels: lbls },
      });
      recordActivity({
        category: "label",
        action: "lead.active_to_done_labeled",
        actor: "bot",
        accountId: account.id,
        accountName: account.name,
        leadId: labeledLead.id,
        phone: labeledLead.phone,
        summary: `Kontak ${labeledLead.phone} dipindah ACTIVE → DONE (terdeteksi label WA)`,
        before: { status: "ACTIVE" },
        after: { status: "DONE", labels: lbls.map((l) => l.name) },
      });
    }
  }

  const nowMs = Date.now();

  for (const lead of candidates) {
    const step = lead.followup_step ?? 0;
    if (step < 0 || step >= rules.length) continue;

    const rule = rules[step];
    const refIso =
      step === 0 ? lead.last_message_at : (lead.last_followup_at ?? lead.last_message_at);
    const refMs = parseSqliteUtcMs(refIso);
    if (refMs === null) continue;

    if (nowMs - refMs < rule.delayMinutes * 60_000) continue;
    if (inFlightLeadIds.has(lead.id)) continue;

    inFlightLeadIds.add(lead.id);
    void enqueueFollowUp(account.id, async () => {
      try {
        const freshAcc = accountRepo.findById(account.id);
        if (!freshAcc || !freshAcc.auto_followup_enabled) return;
        if (getWaState(account.id).status !== "connected") return;

        const freshLead = leadRepo.findById(lead.id);
        if (!freshLead || freshLead.is_paused || freshLead.status !== "ACTIVE") return;
        if ((freshLead.followup_step ?? 0) !== step) return;
        if (triggerMode === "after_outbound" && freshLead.last_sender === "customer") return;
        if (freshAcc.skip_labeled_leads !== 0) {
          // Final live label verification right before sending follow-up
          const labelsVerified = await syncLatestLabelsIncremental(freshAcc.id, true);
          if (!labelsVerified) return;
          const chatKeys = await resolveLeadChatKeys(freshAcc.id, freshLead.jid, freshLead.phone);
          labelRepo.syncLabelsForLead(freshAcc.id, freshLead.id, chatKeys);
          const hasLabel =
            labelRepo.getForLead(freshLead.id).length > 0 ||
            labelRepo.hasChatLabel(freshAcc.id, chatKeys);
          if (hasLabel) {
            const lbls = labelRepo.getForLead(freshLead.id);
            const doneLead = leadRepo.setStatus(freshLead.id, "DONE") ?? freshLead;
            io.emit("lead:updated", {
              accountId: freshAcc.id,
              lead: { ...doneLead, labels: lbls },
            });
            recordActivity({
              category: "followup",
              action: "followup.aborted_labeled",
              actor: "bot",
              accountId: freshAcc.id,
              accountName: freshAcc.name,
              leadId: freshLead.id,
              phone: freshLead.phone,
              summary: `Follow-up ke ${freshLead.phone} dibatalkan pra-kirim: terdeteksi label WA → DONE`,
              before: { status: "ACTIVE" },
              after: { status: "DONE", labels: lbls.map((l) => l.name) },
            });
            return;
          }
        }

        await sendFollowUpToLead(freshLead, step, rule, io);
      } finally {
        inFlightLeadIds.delete(lead.id);
      }
    });
  }
}

export async function runFollowUpTick(io: SocketIOServer): Promise<void> {
  if (isTickRunning) return;
  isTickRunning = true;
  try {
    const accounts = accountRepo.listAll();
    for (const acc of accounts) {
      await processAccountTick(acc, io);
    }
  } finally {
    isTickRunning = false;
  }
}

export function startFollowUpScheduler(io: SocketIOServer): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
  }
  schedulerTimer = setInterval(() => {
    void runFollowUpTick(io);
  }, 5_000);
  logger.info("Multi-account auto follow-up scheduler started (5s interval)");
}
