import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import type { Server as SocketIOServer } from "socket.io";
import { env } from "../config/env.js";
import {
  accountRepo,
  followUpLogRepo,
  labelRepo,
  leadRepo,
  messageRepo,
  settingsRepo,
} from "../database/repositories.js";
import { getGlobalAiQueueLength } from "../llm/aiQueue.js";
import {
  fetchAvailableModels,
  generateFollowUpMessage,
  hasLlmConfigured,
} from "../llm/followUpAi.js";
import {
  clearActivityLogs,
  queryActivityLogs,
  recordActivity,
  setActivityIo,
} from "../utils/activityLog.js";
import { normalizePhoneToJid } from "../utils/phone.js";
import {
  destroyAccountRuntime,
  disconnectWhatsApp,
  getAllWaStates,
  getWaState,
  requestWhatsAppPairingCode,
  resetWhatsAppSession,
  sendWhatsAppText,
  startWhatsAppForAccount,
  syncAccountWaLabels,
} from "../whatsapp/client.js";
import {
  parseFollowUpRules,
  runFollowUpTick,
  sendFollowUpToLead,
} from "../whatsapp/followUpScheduler.js";

function maskApiKey(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function createApiRouter(io: SocketIOServer): Router {
  const router = Router();
  setActivityIo(io);

  router.get("/health", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      accounts: accountRepo.listAll().length,
      aiQueueLength: getGlobalAiQueueLength(),
    });
  });

  // --- Image Upload (Base64 JSON) ---
  router.post("/uploads/image", (req: Request, res: Response) => {
    const { dataUrl, fileName } = (req.body ?? {}) as {
      dataUrl?: string;
      fileName?: string;
    };
    if (!dataUrl || typeof dataUrl !== "string") {
      res.status(400).json({ error: "Data gambar tidak ditemukan" });
      return;
    }

    const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
    if (!match) {
      res.status(400).json({ error: "Format gambar harus PNG, JPG, WEBP, atau GIF" });
      return;
    }

    const ext = match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
    const buffer = Buffer.from(match[2], "base64");
    if (buffer.length > 8 * 1024 * 1024) {
      res.status(400).json({ error: "Ukuran gambar maksimal 8 MB" });
      return;
    }

    const safeBase = (fileName ?? "followup")
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 32) || "followup";
    const storedName = `${Date.now()}-${safeBase}.${ext}`;
    const uploadsDir = path.join(env.rootDir, "data", "uploads");
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, storedName), buffer);

    recordActivity({
      category: "system",
      action: "upload.image",
      actor: "admin",
      summary: `Upload gambar follow-up: ${storedName} (${Math.round(buffer.length / 1024)} KB)`,
      after: { imageUrl: `/api/uploads/${storedName}`, sizeBytes: buffer.length },
    });

    res.json({ imageUrl: `/api/uploads/${storedName}` });
  });

  // --- Global AI Settings ---
  router.get("/settings/global", (_req: Request, res: Response) => {
    const all = settingsRepo.getAll();
    res.json({
      llm_base_url: all.llm_base_url ?? "https://api.deepseek.com",
      llm_model: all.llm_model ?? "deepseek-chat",
      ai_queue_cooldown_ms: all.ai_queue_cooldown_ms ?? "1000",
      llm_api_key_masked: maskApiKey(all.llm_api_key ?? ""),
      has_llm_key: Boolean((all.llm_api_key ?? "").trim()),
      aiQueueLength: getGlobalAiQueueLength(),
    });
  });

  router.put("/settings/global", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      llm_api_key?: string;
      llm_base_url?: string;
      llm_model?: string;
      ai_queue_cooldown_ms?: number | string;
    };
    const updates: Record<string, string> = {};
    if (typeof body.llm_api_key === "string" && !body.llm_api_key.includes("••••")) {
      updates.llm_api_key = body.llm_api_key.trim();
    }
    if (typeof body.llm_base_url === "string" && body.llm_base_url.trim()) {
      updates.llm_base_url = body.llm_base_url.trim();
    }
    if (typeof body.llm_model === "string" && body.llm_model.trim()) {
      updates.llm_model = body.llm_model.trim();
    }
    if (body.ai_queue_cooldown_ms !== undefined) {
      const ms = Math.min(60_000, Math.max(0, Number(body.ai_queue_cooldown_ms) || 0));
      updates.ai_queue_cooldown_ms = String(ms);
    }
    if (Object.keys(updates).length > 0) {
      const prev = settingsRepo.getAll();
      settingsRepo.setMany(updates);
      const maskedBefore: Record<string, string> = {};
      const maskedAfter: Record<string, string> = {};
      for (const k of Object.keys(updates)) {
        maskedBefore[k] = k === "llm_api_key" ? maskApiKey(prev[k] ?? "") : (prev[k] ?? "");
        maskedAfter[k] = k === "llm_api_key" ? maskApiKey(updates[k]) : updates[k];
      }
      recordActivity({
        category: "ai",
        action: "settings.global_update",
        actor: "admin",
        summary: `Pengaturan AI Global diperbarui (${Object.keys(updates).join(", ")})`,
        before: maskedBefore,
        after: maskedAfter,
      });
    }
    io.emit("global:updated", {});
    const all = settingsRepo.getAll();
    res.json({
      llm_base_url: all.llm_base_url ?? "https://api.deepseek.com",
      llm_model: all.llm_model ?? "deepseek-chat",
      ai_queue_cooldown_ms: all.ai_queue_cooldown_ms ?? "1000",
      llm_api_key_masked: maskApiKey(all.llm_api_key ?? ""),
      has_llm_key: Boolean((all.llm_api_key ?? "").trim()),
      aiQueueLength: getGlobalAiQueueLength(),
    });
  });

  router.post("/settings/global/models", async (req: Request, res: Response) => {
    const { apiKey, baseUrl } = (req.body ?? {}) as {
      apiKey?: string;
      baseUrl?: string;
    };
    try {
      const models = await fetchAvailableModels({ apiKey, baseUrl });
      res.json({ models });
    } catch (err) {
      res.status(400).json({
        error:
          err instanceof Error
            ? err.message
            : "Gagal mendeteksi model dari endpoint tersebut",
      });
    }
  });

  // --- Config Backup & Restore ---
  router.get("/settings/backup", (_req: Request, res: Response) => {
    const all = settingsRepo.getAll();
    const accounts = accountRepo.listAll().map((acc) => ({
      id: acc.id,
      name: acc.name,
      cs_name: acc.cs_name,
      auto_followup_enabled: Boolean(acc.auto_followup_enabled),
      followup_trigger_mode: acc.followup_trigger_mode,
      followup_window_enabled: Boolean(acc.followup_window_enabled),
      followup_send_start: acc.followup_send_start,
      followup_send_end: acc.followup_send_end,
      followup_cooldown_seconds: acc.followup_cooldown_seconds,
      reset_on_customer_reply: Boolean(acc.reset_on_customer_reply),
      auto_done_after_last_layer: Boolean(acc.auto_done_after_last_layer),
      skip_labeled_leads: Boolean(acc.skip_labeled_leads),
      auto_followup_rules: parseFollowUpRules(acc.auto_followup_rules),
      business_context: acc.business_context,
    }));

    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      globalSettings: {
        llm_api_key: all.llm_api_key ?? "",
        llm_base_url: all.llm_base_url ?? "https://api.deepseek.com",
        llm_model: all.llm_model ?? "deepseek-chat",
        ai_queue_cooldown_ms: all.ai_queue_cooldown_ms ?? "1000",
      },
      accounts,
    };

    const dateTag = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="autofollup-config-${dateTag}.json"`
    );
    res.send(JSON.stringify(payload, null, 2));
  });

  router.post("/settings/restore", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      version?: number;
      globalSettings?: Record<string, unknown>;
      accounts?: Array<Record<string, unknown>>;
    };

    if (!body || typeof body !== "object" || (!body.globalSettings && !body.accounts)) {
      res.status(400).json({ error: "Format file backup konfigurasi tidak valid" });
      return;
    }

    if (body.globalSettings && typeof body.globalSettings === "object") {
      const gs = body.globalSettings;
      const updates: Record<string, string> = {};
      if (typeof gs.llm_api_key === "string") updates.llm_api_key = gs.llm_api_key.trim();
      if (typeof gs.llm_base_url === "string") updates.llm_base_url = gs.llm_base_url.trim();
      if (typeof gs.llm_model === "string") updates.llm_model = gs.llm_model.trim();
      if (gs.ai_queue_cooldown_ms !== undefined) {
        const ms = Math.min(15000, Math.max(0, Number(gs.ai_queue_cooldown_ms) || 0));
        updates.ai_queue_cooldown_ms = String(ms);
      }
      if (Object.keys(updates).length > 0) {
        settingsRepo.setMany(updates);
      }
    }

    let restoredAccounts = 0;
    if (Array.isArray(body.accounts)) {
      const existingList = accountRepo.listAll();
      for (const item of body.accounts) {
        if (!item || typeof item !== "object") continue;
        const idNum = Number(item.id);
        const nameStr = typeof item.name === "string" ? item.name.trim() : "";
        let target =
          (Number.isFinite(idNum) ? accountRepo.findById(idNum) : undefined) ??
          (nameStr
            ? existingList.find((a) => a.name.toLowerCase() === nameStr.toLowerCase())
            : undefined);

        if (!target) {
          target = accountRepo.create(nameStr || "Nomor Baru");
          void startWhatsAppForAccount(target.id, io);
        }

        const rulesRaw = item.auto_followup_rules;
        const serializedRules =
          rulesRaw !== undefined
            ? JSON.stringify(
                parseFollowUpRules(
                  typeof rulesRaw === "string" ? rulesRaw : JSON.stringify(rulesRaw)
                )
              )
            : undefined;

        accountRepo.update(target.id, {
          ...(nameStr ? { name: nameStr } : {}),
          ...(typeof item.cs_name === "string" ? { cs_name: item.cs_name } : {}),
          ...(item.auto_followup_enabled !== undefined
            ? { auto_followup_enabled: Boolean(item.auto_followup_enabled) }
            : {}),
          ...(item.followup_trigger_mode === "after_outbound" ||
          item.followup_trigger_mode === "after_any"
            ? { followup_trigger_mode: item.followup_trigger_mode }
            : {}),
          ...(item.followup_window_enabled !== undefined
            ? { followup_window_enabled: Boolean(item.followup_window_enabled) }
            : {}),
          ...(typeof item.followup_send_start === "string"
            ? { followup_send_start: item.followup_send_start }
            : {}),
          ...(typeof item.followup_send_end === "string"
            ? { followup_send_end: item.followup_send_end }
            : {}),
          ...(item.followup_cooldown_seconds !== undefined
            ? { followup_cooldown_seconds: Number(item.followup_cooldown_seconds) }
            : {}),
          ...(item.reset_on_customer_reply !== undefined
            ? { reset_on_customer_reply: Boolean(item.reset_on_customer_reply) }
            : {}),
          ...(item.auto_done_after_last_layer !== undefined
            ? { auto_done_after_last_layer: Boolean(item.auto_done_after_last_layer) }
            : {}),
          ...(item.skip_labeled_leads !== undefined
            ? { skip_labeled_leads: Boolean(item.skip_labeled_leads) }
            : {}),
          ...(serializedRules !== undefined ? { auto_followup_rules: serializedRules } : {}),
          ...(typeof item.business_context === "string"
            ? { business_context: item.business_context }
            : {}),
        });
        restoredAccounts += 1;
      }
    }

    io.emit("global:updated", {});
    io.emit("account:updated", {});

    recordActivity({
      category: "settings",
      action: "settings.restore",
      actor: "admin",
      summary: `Restore backup konfigurasi selesai (${restoredAccounts} akun dipulihkan)`,
      after: { restoredAccounts },
    });

    const all = settingsRepo.getAll();
    res.json({
      ok: true,
      restoredAccounts,
      globalSettings: {
        llm_base_url: all.llm_base_url ?? "https://api.deepseek.com",
        llm_model: all.llm_model ?? "deepseek-chat",
        ai_queue_cooldown_ms: all.ai_queue_cooldown_ms ?? "1000",
        llm_api_key_masked: maskApiKey(all.llm_api_key ?? ""),
        has_llm_key: Boolean((all.llm_api_key ?? "").trim()),
        aiQueueLength: getGlobalAiQueueLength(),
      },
    });
  });

  // --- Accounts ---
  router.get("/accounts", (_req: Request, res: Response) => {
    const accounts = accountRepo.listAll();
    const waStates = getAllWaStates();
    const items = accounts.map((acc) => {
      const stats = followUpLogRepo.getStatsByAccount(acc.id);
      const leads = leadRepo.listByAccount(acc.id);
      return {
        ...acc,
        wa: waStates[acc.id] ?? getWaState(acc.id),
        stats: {
          ...stats,
          totalLeads: leads.length,
          activeCount: leads.filter((l) => l.status === "ACTIVE" && !l.is_paused).length,
        },
      };
    });
    res.json({ accounts: items });
  });

  router.post("/accounts", async (req: Request, res: Response) => {
    const { name, copyFromAccountId } = (req.body ?? {}) as {
      name?: string;
      copyFromAccountId?: number;
    };
    const account = accountRepo.create(name ?? "Nomor Baru", copyFromAccountId);
    void startWhatsAppForAccount(account.id, io);
    io.emit("account:updated", { account });
    recordActivity({
      category: "account",
      action: "account.create",
      actor: "admin",
      accountId: account.id,
      accountName: account.name,
      summary: `Nomor CS baru ditambahkan: ${account.name}`,
      after: { name: account.name, copyFromAccountId: copyFromAccountId ?? null },
    });
    res.status(201).json({ account, wa: getWaState(account.id) });
  });

  router.post("/accounts/:accountId/copy-from", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const { sourceAccountId } = (req.body ?? {}) as { sourceAccountId?: number };
    const target = accountRepo.findById(accountId);
    const source = accountRepo.findById(Number(sourceAccountId));

    if (!target || !source) {
      res.status(404).json({ error: "Nomor sumber atau tujuan tidak ditemukan" });
      return;
    }
    if (target.id === source.id) {
      res.status(400).json({ error: "Tidak bisa menyalin dari nomor yang sama" });
      return;
    }

    const updated = accountRepo.update(target.id, {
      cs_name: source.cs_name,
      followup_trigger_mode: source.followup_trigger_mode,
      followup_window_enabled: Boolean(source.followup_window_enabled),
      followup_send_start: source.followup_send_start,
      followup_send_end: source.followup_send_end,
      followup_cooldown_seconds: source.followup_cooldown_seconds,
      reset_on_customer_reply: Boolean(source.reset_on_customer_reply),
      auto_done_after_last_layer: Boolean(source.auto_done_after_last_layer),
      skip_labeled_leads: Boolean(source.skip_labeled_leads),
      auto_followup_rules: source.auto_followup_rules,
      business_context: source.business_context,
    });

    io.emit("account:updated", { account: updated });
    recordActivity({
      category: "settings",
      action: "account.copy_from",
      actor: "admin",
      accountId: target.id,
      accountName: target.name,
      summary: `Pengaturan & aturan disalin dari "${source.name}" ke "${target.name}"`,
      meta: { sourceAccountId: source.id, sourceAccountName: source.name },
    });
    res.json({ account: updated });
  });

  router.put("/accounts/:accountId", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const existing = accountRepo.findById(accountId);
    if (!existing) {
      res.status(404).json({ error: "Akun tidak ditemukan" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    let serializedRules: string | undefined;
    if (body.auto_followup_rules !== undefined) {
      const raw =
        typeof body.auto_followup_rules === "string"
          ? body.auto_followup_rules
          : JSON.stringify(body.auto_followup_rules);
      serializedRules = JSON.stringify(parseFollowUpRules(raw));
    }

    const updated = accountRepo.update(accountId, {
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(typeof body.cs_name === "string" ? { cs_name: body.cs_name } : {}),
      ...(body.auto_followup_enabled !== undefined
        ? { auto_followup_enabled: Boolean(body.auto_followup_enabled) }
        : {}),
      ...(body.followup_trigger_mode === "after_outbound" ||
      body.followup_trigger_mode === "after_any"
        ? { followup_trigger_mode: body.followup_trigger_mode }
        : {}),
      ...(body.followup_window_enabled !== undefined
        ? { followup_window_enabled: Boolean(body.followup_window_enabled) }
        : {}),
      ...(typeof body.followup_send_start === "string"
        ? { followup_send_start: body.followup_send_start }
        : {}),
      ...(typeof body.followup_send_end === "string"
        ? { followup_send_end: body.followup_send_end }
        : {}),
      ...(body.followup_cooldown_seconds !== undefined
        ? { followup_cooldown_seconds: Number(body.followup_cooldown_seconds) }
        : {}),
      ...(body.reset_on_customer_reply !== undefined
        ? { reset_on_customer_reply: Boolean(body.reset_on_customer_reply) }
        : {}),
      ...(body.auto_done_after_last_layer !== undefined
        ? { auto_done_after_last_layer: Boolean(body.auto_done_after_last_layer) }
        : {}),
      ...(body.skip_labeled_leads !== undefined
        ? { skip_labeled_leads: Boolean(body.skip_labeled_leads) }
        : {}),
      ...(serializedRules !== undefined ? { auto_followup_rules: serializedRules } : {}),
      ...(typeof body.business_context === "string"
        ? { business_context: body.business_context }
        : {}),
    });

    io.emit("account:updated", { account: updated });
    if (updated) {
      const changedBefore: Record<string, unknown> = {};
      const changedAfter: Record<string, unknown> = {};
      const trackKeys = [
        "name",
        "cs_name",
        "auto_followup_enabled",
        "followup_trigger_mode",
        "followup_window_enabled",
        "followup_send_start",
        "followup_send_end",
        "followup_cooldown_seconds",
        "reset_on_customer_reply",
        "auto_done_after_last_layer",
        "skip_labeled_leads",
        "auto_followup_rules",
        "business_context",
      ] as const;
      for (const k of trackKeys) {
        if (existing[k] !== updated[k]) {
          changedBefore[k] = existing[k];
          changedAfter[k] = updated[k];
        }
      }
      const changedList = Object.keys(changedAfter);
      if (changedList.length > 0) {
        const onlyRules = changedList.length === 1 && changedList[0] === "auto_followup_rules";
        recordActivity({
          category: onlyRules ? "rules" : "settings",
          action: onlyRules ? "rules.update" : "account.update",
          actor: "admin",
          accountId: updated.id,
          accountName: updated.name,
          summary: onlyRules
            ? `Aturan follow-up "${updated.name}" diperbarui (${parseFollowUpRules(updated.auto_followup_rules).length} layer)`
            : `Pengaturan "${updated.name}" diubah (${changedList.join(", ")})`,
          before: changedBefore,
          after: changedAfter,
        });
      }
    }
    if (updated?.auto_followup_enabled) {
      void runFollowUpTick(io);
    }
    res.json({ account: updated });
  });

  router.delete("/accounts/:accountId", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const all = accountRepo.listAll();
    if (all.length <= 1) {
      res.status(400).json({ error: "Minimal harus ada 1 nomor di aplikasi" });
      return;
    }
    const targetAcc = accountRepo.findById(accountId);
    if (!targetAcc) {
      res.status(404).json({ error: "Akun tidak ditemukan" });
      return;
    }

    await destroyAccountRuntime(accountId);
    accountRepo.deleteById(accountId);
    io.emit("account:deleted", { accountId });
    recordActivity({
      category: "account",
      action: "account.delete",
      actor: "admin",
      accountId,
      accountName: targetAcc.name,
      summary: `Nomor CS "${targetAcc.name}" dihapus`,
      before: { id: targetAcc.id, name: targetAcc.name },
    });
    res.json({ ok: true });
  });

  // --- Per-Account WhatsApp ---
  router.post("/accounts/:accountId/wa/connect", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const acc = accountRepo.findById(accountId);
    if (!acc) {
      res.status(404).json({ error: "Akun tidak ditemukan" });
      return;
    }
    await startWhatsAppForAccount(accountId, io);
    recordActivity({
      category: "wa",
      action: "wa.connect_request",
      actor: "admin",
      accountId,
      accountName: acc.name,
      summary: `Koneksi WhatsApp diminta untuk "${acc.name}"`,
    });
    res.json(getWaState(accountId));
  });

  router.post("/accounts/:accountId/wa/disconnect", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const acc = accountRepo.findById(accountId);
    await disconnectWhatsApp(accountId);
    recordActivity({
      category: "wa",
      action: "wa.disconnect",
      actor: "admin",
      accountId,
      accountName: acc?.name,
      summary: `WhatsApp "${acc?.name ?? accountId}" diputuskan oleh admin`,
    });
    res.json(getWaState(accountId));
  });

  router.post("/accounts/:accountId/wa/reset", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const acc = accountRepo.findById(accountId);
    if (!acc) {
      res.status(404).json({ error: "Akun tidak ditemukan" });
      return;
    }
    await resetWhatsAppSession(accountId, io);
    recordActivity({
      category: "wa",
      action: "wa.reset_session",
      actor: "admin",
      accountId,
      accountName: acc.name,
      summary: `Sesi WhatsApp "${acc.name}" di-reset untuk scan ulang`,
    });
    res.json(getWaState(accountId));
  });

  router.post("/accounts/:accountId/wa/pairing-code", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const acc = accountRepo.findById(accountId);
    const { phone } = (req.body ?? {}) as { phone?: string };
    try {
      const result = await requestWhatsAppPairingCode(accountId, String(phone ?? ""), io);
      recordActivity({
        category: "wa",
        action: "wa.pairing_code",
        actor: "admin",
        accountId,
        accountName: acc?.name,
        phone: result.phone,
        summary: `Pairing code WA diminta untuk "${acc?.name ?? accountId}" (${result.phone})`,
      });
      res.json({ ok: true, ...result, state: getWaState(accountId) });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Gagal membuat kode pairing WhatsApp",
      });
    }
  });

  router.post("/accounts/:accountId/wa/sync-labels", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const acc = accountRepo.findById(accountId);
    try {
      await syncAccountWaLabels(accountId);
      const labels = labelRepo.listActiveByAccount(accountId);
      recordActivity({
        category: "label",
        action: "wa.sync_labels",
        actor: "admin",
        accountId,
        accountName: acc?.name,
        summary: `Sinkronisasi label WA manual selesai untuk "${acc?.name ?? accountId}" (${labels.length} label aktif)`,
        after: { labelCount: labels.length },
      });
      res.json({
        ok: true,
        labels,
      });
    } catch (err) {
      recordActivity({
        category: "label",
        action: "wa.sync_labels_failed",
        actor: "admin",
        accountId,
        accountName: acc?.name,
        summary: `Sinkronisasi label WA manual gagal pada "${acc?.name ?? accountId}": ${err instanceof Error ? err.message : String(err)}`,
      });
      res.status(400).json({
        error: err instanceof Error ? err.message : "Gagal sinkronisasi label WA",
      });
    }
  });

  // --- Per-Account Overview ---
  router.get("/accounts/:accountId/overview", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const account = accountRepo.findById(accountId);
    if (!account) {
      res.status(404).json({ error: "Akun tidak ditemukan" });
      return;
    }

    const leads = leadRepo.listByAccount(accountId);
    const rules = parseFollowUpRules(account.auto_followup_rules);
    const logStats = followUpLogRepo.getStatsByAccount(accountId);

    res.json({
      account,
      wa: getWaState(accountId),
      hasLlmKey: hasLlmConfigured(),
      rulesCount: rules.length,
      aiQueueLength: getGlobalAiQueueLength(),
      stats: {
        totalLeads: leads.length,
        pendingCount: leads.filter((l) => l.status === "PENDING").length,
        activeCount: leads.filter((l) => l.status === "ACTIVE" && !l.is_paused).length,
        pausedCount: leads.filter((l) => Boolean(l.is_paused)).length,
        doneCount: leads.filter((l) => l.status === "DONE").length,
        ...logStats,
      },
    });
  });

  // --- Per-Account Leads ---
  router.get("/accounts/:accountId/leads", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const search = typeof req.query.search === "string" ? req.query.search : undefined;
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const leads = leadRepo.listByAccount(accountId, { search, status });
    res.json({ leads });
  });

  router.get("/accounts/:accountId/labels", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    res.json({ labels: labelRepo.listActiveByAccount(accountId) });
  });

  router.post("/accounts/:accountId/leads", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    if (!accountRepo.findById(accountId)) {
      res.status(404).json({ error: "Akun tidak ditemukan" });
      return;
    }
    const { phone, name } = (req.body ?? {}) as { phone?: string; name?: string };
    const clean = (phone ?? "").replace(/\D/g, "");
    if (clean.length < 8) {
      res.status(400).json({ error: "Nomor WhatsApp tidak valid" });
      return;
    }

    const jid = normalizePhoneToJid(clean);
    const normalizedPhone = jid.split("@")[0] ?? clean;
    const lead = leadRepo.upsertByJid({
      accountId,
      jid,
      phone: normalizedPhone,
      pushName: name?.trim() || null,
    });
    if (name?.trim()) {
      leadRepo.setCustomName(lead.id, name.trim());
    }
    const fresh = leadRepo.findById(lead.id) ?? lead;
    const acc = accountRepo.findById(accountId);
    io.emit("lead:updated", { accountId, lead: fresh });
    recordActivity({
      category: "lead",
      action: "lead.create",
      actor: "admin",
      accountId,
      accountName: acc?.name,
      leadId: fresh.id,
      phone: fresh.phone,
      summary: `Kontak manual ditambahkan: ${fresh.custom_name || fresh.push_name || fresh.phone} (${fresh.phone})`,
      after: { status: fresh.status, phone: fresh.phone, name: fresh.custom_name || fresh.push_name },
    });
    res.status(201).json({ lead: fresh });
  });

  router.patch("/accounts/:accountId/leads/:leadId", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const leadId = Number(req.params.leadId);
    const existing = leadRepo.findById(leadId);
    if (!existing || existing.account_id !== accountId) {
      res.status(404).json({ error: "Kontak tidak ditemukan" });
      return;
    }

    const body = (req.body ?? {}) as {
      custom_name?: string | null;
      is_paused?: boolean;
      status?: "ACTIVE" | "DONE";
      resetFollowUp?: boolean;
    };

    if (body.resetFollowUp) leadRepo.resetFollowUp(leadId);
    if (typeof body.is_paused === "boolean") leadRepo.setPaused(leadId, body.is_paused);
    if (body.status === "ACTIVE" || body.status === "DONE") {
      leadRepo.setStatus(leadId, body.status);
    }
    if (body.custom_name !== undefined) leadRepo.setCustomName(leadId, body.custom_name);

    const updated = leadRepo.findById(leadId)!;
    const acc = accountRepo.findById(accountId);
    io.emit("lead:updated", { accountId, lead: updated });
    recordActivity({
      category: "lead",
      action: "lead.update",
      actor: "admin",
      accountId,
      accountName: acc?.name,
      leadId: updated.id,
      phone: updated.phone,
      summary: `Kontak ${updated.phone} diubah (${Object.keys(body).join(", ")})`,
      before: {
        status: existing.status,
        is_paused: existing.is_paused,
        followup_step: existing.followup_step,
        custom_name: existing.custom_name,
      },
      after: {
        status: updated.status,
        is_paused: updated.is_paused,
        followup_step: updated.followup_step,
        custom_name: updated.custom_name,
      },
    });
    res.json({ lead: updated });
  });

  router.delete("/accounts/:accountId/leads/:leadId", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const leadId = Number(req.params.leadId);
    const existing = leadRepo.findById(leadId);
    if (existing && existing.account_id === accountId) {
      leadRepo.deleteById(leadId);
      io.emit("lead:deleted", { accountId, leadId });
      const acc = accountRepo.findById(accountId);
      recordActivity({
        category: "lead",
        action: "lead.delete",
        actor: "admin",
        accountId,
        accountName: acc?.name,
        leadId,
        phone: existing.phone,
        summary: `Kontak ${existing.phone} dihapus dari "${acc?.name ?? accountId}"`,
        before: { status: existing.status, phone: existing.phone },
      });
    }
    res.json({ ok: true });
  });

  router.post("/accounts/:accountId/leads/bulk", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    if (!accountRepo.findById(accountId)) {
      res.status(404).json({ error: "Akun tidak ditemukan" });
      return;
    }
    const { leadIds, action } = (req.body ?? {}) as {
      leadIds?: unknown[];
      action?: string;
    };
    const allowedActions = new Set(["pause", "resume", "done", "activate", "reset", "delete"]);
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      res.status(400).json({ error: "Pilih minimal 1 kontak terlebih dahulu" });
      return;
    }
    if (leadIds.length > 500) {
      res.status(400).json({ error: "Maksimal 500 kontak per aksi massal" });
      return;
    }
    if (!action || !allowedActions.has(action)) {
      res.status(400).json({ error: "Aksi massal tidak valid" });
      return;
    }

    const affected = leadRepo.bulkAction(
      accountId,
      leadIds.map(Number),
      action as "pause" | "resume" | "done" | "activate" | "reset" | "delete"
    );
    const acc = accountRepo.findById(accountId);
    io.emit("account:updated", { accountId });
    recordActivity({
      category: "lead",
      action: `lead.bulk_${action}`,
      actor: "admin",
      accountId,
      accountName: acc?.name,
      summary: `Aksi massal "${action}" pada ${affected} kontak di "${acc?.name ?? accountId}"`,
      meta: { action, requestedCount: leadIds.length, affected },
    });
    res.json({ ok: true, affected });
  });

  // --- Per-Account Messages ---
  router.get("/accounts/:accountId/leads/:leadId/messages", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const leadId = Number(req.params.leadId);
    const lead = leadRepo.findById(leadId);
    if (!lead || lead.account_id !== accountId) {
      res.status(404).json({ error: "Kontak tidak ditemukan" });
      return;
    }
    const messages = messageRepo.listByLeadId(leadId, 100);
    res.json({ lead, messages });
  });

  router.post("/accounts/:accountId/leads/:leadId/messages", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const leadId = Number(req.params.leadId);
    const lead = leadRepo.findById(leadId);
    if (!lead || lead.account_id !== accountId) {
      res.status(404).json({ error: "Kontak tidak ditemukan" });
      return;
    }

    const { content } = (req.body ?? {}) as { content?: string };
    const text = (content ?? "").trim();
    if (!text) {
      res.status(400).json({ error: "Pesan tidak boleh kosong" });
      return;
    }

    try {
      const waMessageId = await sendWhatsAppText(accountId, lead.jid, text);
      const savedMsg = messageRepo.create({
        accountId,
        leadId,
        waMessageId,
        senderType: "admin",
        messageType: "text",
        content: text,
      });
      const updatedLead = leadRepo.findById(leadId) ?? lead;
      const acc = accountRepo.findById(accountId);
      io.emit("chat:message", { accountId, leadId, message: savedMsg });
      io.emit("lead:updated", { accountId, lead: updatedLead });
      recordActivity({
        category: "lead",
        action: "lead.send_manual_message",
        actor: "admin",
        accountId,
        accountName: acc?.name,
        leadId,
        phone: updatedLead.phone,
        summary: `Admin mengirim pesan manual ke ${updatedLead.phone}`,
        after: { preview: text.slice(0, 120) },
      });
      res.json({ message: savedMsg, lead: updatedLead });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Gagal mengirim pesan WhatsApp",
      });
    }
  });

  router.post("/accounts/:accountId/leads/:leadId/followup-now", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const leadId = Number(req.params.leadId);
    const account = accountRepo.findById(accountId);
    const lead = leadRepo.findById(leadId);
    if (!account || !lead || lead.account_id !== accountId) {
      res.status(404).json({ error: "Kontak atau akun tidak ditemukan" });
      return;
    }
    if (getWaState(accountId).status !== "connected") {
      res.status(400).json({ error: "WhatsApp nomor ini belum terhubung" });
      return;
    }

    const rules = parseFollowUpRules(account.auto_followup_rules);
    if (rules.length === 0) {
      res.status(400).json({ error: "Belum ada aturan follow-up pada nomor ini" });
      return;
    }

    const step = Math.min(lead.followup_step ?? 0, rules.length - 1);
    const rule = rules[step];
    await sendFollowUpToLead(lead, step, rule, io);
    recordActivity({
      category: "followup",
      action: "followup.manual_trigger",
      actor: "admin",
      accountId,
      accountName: account.name,
      leadId,
      phone: lead.phone,
      summary: `Follow-up manual layer ${step + 1} dipicu untuk ${lead.phone}`,
    });
    res.json({ ok: true, lead: leadRepo.findById(leadId) });
  });

  // --- Per-Account Logs & AI Preview ---
  router.get("/accounts/:accountId/logs", (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const limit = Math.min(500, Math.max(10, Number(req.query.limit ?? 200) || 200));
    res.json({
      logs: followUpLogRepo.listByAccount(accountId, limit),
      stats: followUpLogRepo.getStatsByAccount(accountId),
    });
  });

  router.post("/accounts/:accountId/followup/preview-ai", async (req: Request, res: Response) => {
    const accountId = Number(req.params.accountId);
    const { leadId, layerIndex, guideline } = (req.body ?? {}) as {
      leadId?: number;
      layerIndex?: number;
      guideline?: string;
    };

    const lead = leadId
      ? leadRepo.findById(leadId)
      : leadRepo.listByAccount(accountId)[0];
    if (!lead || lead.account_id !== accountId) {
      res.status(400).json({ error: "Belum ada data kontak/chat di nomor ini untuk dipreview" });
      return;
    }

    try {
      const result = await generateFollowUpMessage(lead, layerIndex ?? 0, guideline);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Gagal generate preview AI",
      });
    }
  });

  // --- External JSON Activity Logs ---
  router.get("/activity-logs", (req: Request, res: Response) => {
    const accountIdRaw = req.query.accountId ? Number(req.query.accountId) : undefined;
    const result = queryActivityLogs({
      accountId:
        accountIdRaw !== undefined && !Number.isNaN(accountIdRaw) ? accountIdRaw : undefined,
      category: typeof req.query.category === "string" ? req.query.category : undefined,
      actor: typeof req.query.actor === "string" ? req.query.actor : undefined,
      search: typeof req.query.search === "string" ? req.query.search : undefined,
      dateFrom: typeof req.query.dateFrom === "string" ? req.query.dateFrom : undefined,
      dateTo: typeof req.query.dateTo === "string" ? req.query.dateTo : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
    });
    res.json(result);
  });

  router.delete("/activity-logs", async (req: Request, res: Response) => {
    const accountIdRaw = req.query.accountId ? Number(req.query.accountId) : undefined;
    const accountId =
      accountIdRaw !== undefined && !Number.isNaN(accountIdRaw) ? accountIdRaw : undefined;
    const acc = accountId !== undefined ? accountRepo.findById(accountId) : undefined;
    await clearActivityLogs(accountId, acc?.name);
    res.json({ ok: true });
  });

  return router;
}
