import { DEFAULT_FOLLOWUP_RULES, getDb } from "./db.js";

export type LeadStatus = "PENDING" | "ACTIVE" | "DONE";
export type SenderType = "customer" | "admin" | "bot";

export interface Account {
  id: number;
  name: string;
  cs_name: string;
  auto_followup_enabled: number;
  followup_trigger_mode: "after_outbound" | "after_any";
  followup_window_enabled: number;
  followup_send_start: string;
  followup_send_end: string;
  followup_cooldown_seconds: number;
  reset_on_customer_reply: number;
  auto_done_after_last_layer: number;
  skip_labeled_leads: number;
  auto_followup_rules: string;
  business_context: string;
  created_at: string;
  updated_at: string;
}

export interface WaLabel {
  account_id: number;
  id: string;
  name: string;
  color: number;
  deleted: number;
  updated_at: string;
}

export interface Lead {
  id: number;
  account_id: number;
  jid: string;
  phone: string;
  push_name: string | null;
  custom_name: string | null;
  profile_pic_url: string | null;
  status: LeadStatus;
  is_paused: number;
  followup_step: number;
  last_followup_at: string | null;
  last_message_at: string | null;
  last_sender: SenderType | null;
  created_at: string;
  updated_at: string;
  last_message_content?: string | null;
  labels?: WaLabel[];
}

export interface Message {
  id: number;
  account_id: number;
  lead_id: number;
  wa_message_id: string | null;
  sender_type: SenderType;
  message_type: string;
  content: string;
  tokens_used: number;
  created_at: string;
}

export interface FollowUpLog {
  id: number;
  account_id: number;
  lead_id: number;
  layer_number: number;
  mode: "manual" | "ai";
  content: string;
  tokens_used: number;
  status: "sent" | "failed";
  error_message: string | null;
  replied_at: string | null;
  reply_delay_minutes: number | null;
  created_at: string;
  phone?: string;
  push_name?: string | null;
  custom_name?: string | null;
}

export const settingsRepo = {
  get(key: string): string | undefined {
    const row = getDb()
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value;
  },

  getAll(): Record<string, string> {
    const rows = getDb()
      .prepare("SELECT key, value FROM settings")
      .all() as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = row.value;
    }
    return out;
  },

  setMany(entries: Record<string, string>): void {
    const db = getDb();
    const stmt = db.prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    );
    db.exec("BEGIN");
    try {
      for (const [k, v] of Object.entries(entries)) {
        stmt.run(k, v);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  },
};

export const accountRepo = {
  listAll(): Account[] {
    return getDb()
      .prepare("SELECT * FROM accounts ORDER BY id ASC")
      .all() as unknown as Account[];
  },

  findById(id: number): Account | undefined {
    return getDb()
      .prepare("SELECT * FROM accounts WHERE id = ?")
      .get(id) as unknown as Account | undefined;
  },

  create(name: string, copyFromAccountId?: number): Account {
    const db = getDb();
    const source = copyFromAccountId ? this.findById(copyFromAccountId) : undefined;
    const res = db
      .prepare(
        `INSERT INTO accounts (
           name,
           cs_name,
           followup_trigger_mode,
           followup_window_enabled,
           followup_send_start,
           followup_send_end,
           followup_cooldown_seconds,
           reset_on_customer_reply,
           auto_done_after_last_layer,
           skip_labeled_leads,
           auto_followup_rules,
           business_context
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        name.trim() || "Nomor Baru",
        source?.cs_name ?? "",
        source?.followup_trigger_mode ?? "after_outbound",
        source?.followup_window_enabled ?? 0,
        source?.followup_send_start ?? "08:00",
        source?.followup_send_end ?? "21:00",
        source?.followup_cooldown_seconds ?? 8,
        source?.reset_on_customer_reply ?? 1,
        source?.auto_done_after_last_layer ?? 1,
        source?.skip_labeled_leads ?? 1,
        source?.auto_followup_rules ?? DEFAULT_FOLLOWUP_RULES,
        source?.business_context ?? ""
      );
    return this.findById(Number(res.lastInsertRowid))!;
  },

  update(
    id: number,
    patch: Partial<{
      name: string;
      cs_name: string;
      auto_followup_enabled: boolean;
      followup_trigger_mode: "after_outbound" | "after_any";
      followup_window_enabled: boolean;
      followup_send_start: string;
      followup_send_end: string;
      followup_cooldown_seconds: number;
      reset_on_customer_reply: boolean;
      auto_done_after_last_layer: boolean;
      skip_labeled_leads: boolean;
      auto_followup_rules: string;
      business_context: string;
    }>
  ): Account | undefined {
    const current = this.findById(id);
    if (!current) return undefined;

    getDb()
      .prepare(
        `UPDATE accounts
         SET name = ?,
             cs_name = ?,
             auto_followup_enabled = ?,
             followup_trigger_mode = ?,
             followup_window_enabled = ?,
             followup_send_start = ?,
             followup_send_end = ?,
             followup_cooldown_seconds = ?,
             reset_on_customer_reply = ?,
             auto_done_after_last_layer = ?,
             skip_labeled_leads = ?,
             auto_followup_rules = ?,
             business_context = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? patch.name.trim() || current.name : current.name,
        patch.cs_name !== undefined ? patch.cs_name.trim() : current.cs_name,
        patch.auto_followup_enabled !== undefined
          ? patch.auto_followup_enabled
            ? 1
            : 0
          : current.auto_followup_enabled,
        patch.followup_trigger_mode ?? current.followup_trigger_mode,
        patch.followup_window_enabled !== undefined
          ? patch.followup_window_enabled
            ? 1
            : 0
          : current.followup_window_enabled,
        patch.followup_send_start ?? current.followup_send_start,
        patch.followup_send_end ?? current.followup_send_end,
        patch.followup_cooldown_seconds !== undefined
          ? Math.min(120, Math.max(0, Math.round(patch.followup_cooldown_seconds)))
          : current.followup_cooldown_seconds,
        patch.reset_on_customer_reply !== undefined
          ? patch.reset_on_customer_reply
            ? 1
            : 0
          : current.reset_on_customer_reply,
        patch.auto_done_after_last_layer !== undefined
          ? patch.auto_done_after_last_layer
            ? 1
            : 0
          : current.auto_done_after_last_layer,
        patch.skip_labeled_leads !== undefined
          ? patch.skip_labeled_leads
            ? 1
            : 0
          : current.skip_labeled_leads,
        patch.auto_followup_rules ?? current.auto_followup_rules,
        patch.business_context ?? current.business_context,
        id
      );

    return this.findById(id);
  },

  deleteById(id: number): void {
    getDb().prepare("DELETE FROM accounts WHERE id = ?").run(id);
  },
};

export const leadRepo = {
  findById(id: number): Lead | undefined {
    return getDb()
      .prepare("SELECT * FROM leads WHERE id = ?")
      .get(id) as unknown as Lead | undefined;
  },

  findByAccountAndJid(accountId: number, jid: string): Lead | undefined {
    return getDb()
      .prepare("SELECT * FROM leads WHERE account_id = ? AND jid = ?")
      .get(accountId, jid) as unknown as Lead | undefined;
  },

  findByAccountAndPhone(accountId: number, phone: string): Lead | undefined {
    const clean = phone.replace(/\D/g, "");
    if (!clean) return undefined;
    return getDb()
      .prepare(
        "SELECT * FROM leads WHERE account_id = ? AND phone = ? ORDER BY id DESC LIMIT 1"
      )
      .get(accountId, clean) as unknown as Lead | undefined;
  },

  findByAccountAndAnyKey(accountId: number, keys: string[]): Lead | undefined {
    const cleanKeys = Array.from(new Set(keys.map((k) => k.trim()).filter(Boolean)));
    if (cleanKeys.length === 0) return undefined;
    const placeholders = cleanKeys.map(() => "?").join(",");
    return getDb()
      .prepare(
        `SELECT * FROM leads
         WHERE account_id = ? AND (jid IN (${placeholders}) OR phone IN (${placeholders}))
         ORDER BY id DESC LIMIT 1`
      )
      .get(accountId, ...cleanKeys, ...cleanKeys) as unknown as Lead | undefined;
  },

  upsertByJid(input: {
    accountId: number;
    jid: string;
    phone: string;
    pushName?: string | null;
    initialStatus?: LeadStatus;
  }): Lead {
    const db = getDb();
    const cleanPhone = input.phone.replace(/\D/g, "");
    const existing =
      this.findByAccountAndJid(input.accountId, input.jid) ??
      (cleanPhone.length >= 9 ? this.findByAccountAndPhone(input.accountId, cleanPhone) : undefined);
    if (existing) {
      const nextPush = input.pushName?.trim() || existing.push_name;
      const nextPhone = cleanPhone || existing.phone;
      db.prepare(
        `UPDATE leads
         SET push_name = ?, phone = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(nextPush, nextPhone, existing.id);
      return this.findById(existing.id)!;
    }

    const result = db
      .prepare(
        `INSERT INTO leads (account_id, jid, phone, push_name, status)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        input.accountId,
        input.jid,
        input.phone,
        input.pushName?.trim() || null,
        input.initialStatus ?? "PENDING"
      );
    return this.findById(Number(result.lastInsertRowid))!;
  },

  listPendingByAccount(accountId: number): Lead[] {
    return getDb()
      .prepare(
        `SELECT * FROM leads WHERE account_id = ? AND status = 'PENDING' ORDER BY id ASC`
      )
      .all(accountId) as unknown as Lead[];
  },

  markActiveLeadsPendingForAccount(accountId: number): number {
    const res = getDb()
      .prepare(
        `UPDATE leads
         SET status = 'PENDING', updated_at = datetime('now')
         WHERE account_id = ? AND status = 'ACTIVE'`
      )
      .run(accountId);
    return Number(res.changes ?? 0);
  },

  listByAccount(accountId: number, params?: { search?: string; status?: string }): Lead[] {
    const conditions: string[] = ["l.account_id = ?"];
    const args: Array<string | number> = [accountId];

    if (params?.status === "PENDING" || params?.status === "ACTIVE" || params?.status === "DONE") {
      conditions.push("l.status = ?");
      args.push(params.status);
    } else if (params?.status === "PAUSED") {
      conditions.push("l.is_paused = 1");
    }

    if (params?.search?.trim()) {
      const q = `%${params.search.trim()}%`;
      conditions.push("(l.phone LIKE ? OR l.push_name LIKE ? OR l.custom_name LIKE ?)");
      args.push(q, q, q);
    }

    const leads = getDb()
      .prepare(
        `SELECT l.*,
                (
                  SELECT m.content
                  FROM messages m
                  WHERE m.lead_id = l.id
                  ORDER BY m.id DESC
                  LIMIT 1
                ) AS last_message_content
         FROM leads l
         WHERE ${conditions.join(" AND ")}
         ORDER BY COALESCE(l.last_message_at, l.created_at) DESC`
      )
      .all(...args) as unknown as Lead[];
    return attachLabelsToLeads(leads);
  },

  listFollowUpCandidates(
    accountId: number,
    triggerMode: "after_outbound" | "after_any",
    skipLabeled = true
  ): Lead[] {
    const senderFilter =
      triggerMode === "after_outbound"
        ? "AND l.last_sender IN ('admin', 'bot')"
        : "AND l.last_sender IS NOT NULL";

    const labelFilter = skipLabeled
      ? `AND NOT EXISTS (
           SELECT 1 FROM lead_labels ll
           LEFT JOIN wa_labels wl ON wl.account_id = ll.account_id AND wl.id = ll.label_id
           WHERE ll.lead_id = l.id AND (wl.deleted IS NULL OR wl.deleted = 0)
         )
         AND NOT EXISTS (
           SELECT 1 FROM wa_chat_labels wcl
           LEFT JOIN wa_labels wl2 ON wl2.account_id = wcl.account_id AND wl2.id = wcl.label_id
           WHERE wcl.account_id = l.account_id
             AND wcl.chat_key IN (l.jid, l.phone)
             AND (wl2.deleted IS NULL OR wl2.deleted = 0)
         )`
      : "";

    return getDb()
      .prepare(
        `SELECT l.*
         FROM leads l
         WHERE l.account_id = ?
           AND l.is_paused = 0
           AND l.status = 'ACTIVE'
           AND l.last_message_at IS NOT NULL
           AND l.last_message_at >= datetime('now', '-14 days')
           ${senderFilter}
           ${labelFilter}`
      )
      .all(accountId) as unknown as Lead[];
  },

  listActiveLabeledLeads(accountId: number): Lead[] {
    return getDb()
      .prepare(
        `SELECT l.*
         FROM leads l
         WHERE l.account_id = ?
           AND l.status = 'ACTIVE'
           AND (
             EXISTS (
               SELECT 1 FROM lead_labels ll
               LEFT JOIN wa_labels wl ON wl.account_id = ll.account_id AND wl.id = ll.label_id
               WHERE ll.lead_id = l.id AND (wl.deleted IS NULL OR wl.deleted = 0)
             )
             OR EXISTS (
               SELECT 1 FROM wa_chat_labels wcl
               LEFT JOIN wa_labels wl2 ON wl2.account_id = wcl.account_id AND wl2.id = wcl.label_id
               WHERE wcl.account_id = l.account_id
                 AND wcl.chat_key IN (l.jid, l.phone)
                 AND (wl2.deleted IS NULL OR wl2.deleted = 0)
             )
           )`
      )
      .all(accountId) as unknown as Lead[];
  },

  markFollowUpSent(id: number, nextStep: number, markDone = false): Lead | undefined {
    getDb()
      .prepare(
        `UPDATE leads
         SET followup_step = ?,
             status = CASE WHEN ? = 1 THEN 'DONE' ELSE status END,
             last_followup_at = datetime('now'),
             last_message_at = datetime('now'),
             last_sender = 'bot',
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(nextStep, markDone ? 1 : 0, id);
    return this.findById(id);
  },

  setPaused(id: number, paused: boolean): Lead | undefined {
    getDb()
      .prepare(`UPDATE leads SET is_paused = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(paused ? 1 : 0, id);
    return this.findById(id);
  },

  setStatus(id: number, status: LeadStatus): Lead | undefined {
    getDb()
      .prepare(`UPDATE leads SET status = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(status, id);
    return this.findById(id);
  },

  setCustomName(id: number, customName: string | null): Lead | undefined {
    getDb()
      .prepare(`UPDATE leads SET custom_name = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(customName?.trim() || null, id);
    return this.findById(id);
  },

  setProfilePic(id: number, profilePicUrl: string | null): Lead | undefined {
    getDb()
      .prepare(`UPDATE leads SET profile_pic_url = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(profilePicUrl?.trim() || null, id);
    return this.findById(id);
  },

  resetFollowUp(id: number): Lead | undefined {
    getDb()
      .prepare(
        `UPDATE leads
         SET followup_step = 0,
             last_followup_at = NULL,
             status = 'ACTIVE',
             is_paused = 0,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(id);
    return this.findById(id);
  },

  deleteById(id: number): void {
    getDb().prepare("DELETE FROM leads WHERE id = ?").run(id);
  },

  bulkAction(
    accountId: number,
    leadIds: number[],
    action: "pause" | "resume" | "done" | "activate" | "reset" | "delete"
  ): number {
    const cleanIds = Array.from(
      new Set(leadIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))
    );
    if (cleanIds.length === 0) return 0;

    const db = getDb();
    const placeholders = cleanIds.map(() => "?").join(",");
    let sql = "";
    switch (action) {
      case "pause":
        sql = `UPDATE leads SET is_paused = 1, updated_at = datetime('now') WHERE account_id = ? AND id IN (${placeholders})`;
        break;
      case "resume":
        sql = `UPDATE leads SET is_paused = 0, updated_at = datetime('now') WHERE account_id = ? AND id IN (${placeholders})`;
        break;
      case "done":
        sql = `UPDATE leads SET status = 'DONE', updated_at = datetime('now') WHERE account_id = ? AND id IN (${placeholders})`;
        break;
      case "activate":
        sql = `UPDATE leads SET status = 'ACTIVE', is_paused = 0, updated_at = datetime('now') WHERE account_id = ? AND id IN (${placeholders})`;
        break;
      case "reset":
        sql = `UPDATE leads SET followup_step = 0, last_followup_at = NULL, status = 'ACTIVE', is_paused = 0, updated_at = datetime('now') WHERE account_id = ? AND id IN (${placeholders})`;
        break;
      case "delete":
        sql = `DELETE FROM leads WHERE account_id = ? AND id IN (${placeholders})`;
        break;
    }

    db.exec("BEGIN");
    try {
      const res = db.prepare(sql).run(accountId, ...cleanIds);
      db.exec("COMMIT");
      return Number(res.changes ?? 0);
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  },
};

export const messageRepo = {
  existsByAccountAndWaId(accountId: number, waMessageId: string): boolean {
    const row = getDb()
      .prepare("SELECT 1 FROM messages WHERE account_id = ? AND wa_message_id = ? LIMIT 1")
      .get(accountId, waMessageId);
    return Boolean(row);
  },

  create(input: {
    accountId: number;
    leadId: number;
    waMessageId?: string | null;
    senderType: SenderType;
    messageType?: string;
    content: string;
    tokensUsed?: number;
  }): Message {
    const db = getDb();
    const res = db
      .prepare(
        `INSERT INTO messages (account_id, lead_id, wa_message_id, sender_type, message_type, content, tokens_used)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.accountId,
        input.leadId,
        input.waMessageId ?? null,
        input.senderType,
        input.messageType ?? "text",
        input.content,
        input.tokensUsed ?? 0
      );

    if (input.senderType === "customer") {
      // Mark latest unreplied follow-up for this lead as replied
      db.prepare(
        `UPDATE followup_logs
         SET replied_at = datetime('now'),
             reply_delay_minutes = ROUND((julianday('now') - julianday(created_at)) * 1440.0, 1)
         WHERE id = (
           SELECT id FROM followup_logs
           WHERE lead_id = ? AND status = 'sent' AND replied_at IS NULL
           ORDER BY id DESC
           LIMIT 1
         )`
      ).run(input.leadId);

      const acc = accountRepo.findById(input.accountId);
      const shouldReset = acc ? acc.reset_on_customer_reply !== 0 : true;
      if (shouldReset) {
        db.prepare(
          `UPDATE leads
           SET last_message_at = datetime('now'),
               last_sender = 'customer',
               followup_step = 0,
               last_followup_at = NULL,
               status = 'PENDING',
               updated_at = datetime('now')
           WHERE id = ?`
        ).run(input.leadId);
      } else {
        db.prepare(
          `UPDATE leads
           SET last_message_at = datetime('now'),
               last_sender = 'customer',
               updated_at = datetime('now')
           WHERE id = ?`
        ).run(input.leadId);
      }
    } else if (input.senderType === "admin") {
      // Admin reply updates last_message_at & last_sender without resetting follow-up layer
      db.prepare(
        `UPDATE leads
         SET last_message_at = datetime('now'),
             last_sender = 'admin',
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(input.leadId);
    }

    return db
      .prepare("SELECT * FROM messages WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as unknown as Message;
  },

  listByLeadId(leadId: number, limit = 80): Message[] {
    const rows = getDb()
      .prepare(`SELECT * FROM messages WHERE lead_id = ? ORDER BY id DESC LIMIT ?`)
      .all(leadId, limit) as unknown as Message[];
    return rows.reverse();
  },
};

export const followUpLogRepo = {
  create(input: {
    accountId: number;
    leadId: number;
    layerNumber: number;
    mode: "manual" | "ai";
    content: string;
    tokensUsed?: number;
    status?: "sent" | "failed";
    errorMessage?: string | null;
  }): FollowUpLog {
    const db = getDb();
    const res = db
      .prepare(
        `INSERT INTO followup_logs (account_id, lead_id, layer_number, mode, content, tokens_used, status, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.accountId,
        input.leadId,
        input.layerNumber,
        input.mode,
        input.content,
        input.tokensUsed ?? 0,
        input.status ?? "sent",
        input.errorMessage ?? null
      );

    return db
      .prepare("SELECT * FROM followup_logs WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as unknown as FollowUpLog;
  },

  listByAccount(accountId: number, limit = 60): FollowUpLog[] {
    return getDb()
      .prepare(
        `SELECT fl.*, l.phone, l.push_name, l.custom_name
         FROM followup_logs fl
         JOIN leads l ON l.id = fl.lead_id
         WHERE fl.account_id = ?
         ORDER BY fl.id DESC
         LIMIT ?`
      )
      .all(accountId, limit) as unknown as FollowUpLog[];
  },

  getStatsByAccount(accountId: number): {
    sentToday: number;
    failedToday: number;
    totalSent: number;
    repliedCount: number;
    unrepliedCount: number;
    responseRate: number;
    customersFollowedUp: number;
    customersReplied: number;
    customersUnreplied: number;
    customerResponseRate: number;
    avgReplyMinutes: number | null;
    byLayer: Array<{
      layerNumber: number;
      sent: number;
      replied: number;
      responseRate: number;
    }>;
    byMode: {
      manual: { sent: number; replied: number; responseRate: number };
      ai: { sent: number; replied: number; responseRate: number };
    };
  } {
    const db = getDb();
    const sentToday = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM followup_logs
           WHERE account_id = ? AND status = 'sent'
             AND date(created_at, '+7 hours') = date('now', '+7 hours')`
        )
        .get(accountId) as { c: number }
    ).c;

    const failedToday = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM followup_logs
           WHERE account_id = ? AND status = 'failed'
             AND date(created_at, '+7 hours') = date('now', '+7 hours')`
        )
        .get(accountId) as { c: number }
    ).c;

    const agg = db
      .prepare(
        `SELECT
           COUNT(*) AS totalSent,
           SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS repliedCount,
           AVG(CASE WHEN replied_at IS NOT NULL THEN reply_delay_minutes ELSE NULL END) AS avgReplyMinutes
         FROM followup_logs
         WHERE account_id = ? AND status = 'sent'`
      )
      .get(accountId) as {
      totalSent: number;
      repliedCount: number | null;
      avgReplyMinutes: number | null;
    };

    const totalSent = agg.totalSent ?? 0;
    const repliedCount = agg.repliedCount ?? 0;
    const unrepliedCount = Math.max(0, totalSent - repliedCount);
    const responseRate = totalSent > 0 ? Math.round((repliedCount / totalSent) * 100) : 0;

    const custAgg = db
      .prepare(
        `SELECT
           COUNT(DISTINCT lead_id) AS customersFollowedUp,
           COUNT(DISTINCT CASE WHEN replied_at IS NOT NULL THEN lead_id ELSE NULL END) AS customersReplied
         FROM followup_logs
         WHERE account_id = ? AND status = 'sent'`
      )
      .get(accountId) as {
      customersFollowedUp: number | null;
      customersReplied: number | null;
    };

    const customersFollowedUp = custAgg.customersFollowedUp ?? 0;
    const customersReplied = custAgg.customersReplied ?? 0;
    const customersUnreplied = Math.max(0, customersFollowedUp - customersReplied);
    const customerResponseRate =
      customersFollowedUp > 0
        ? Math.round((customersReplied / customersFollowedUp) * 100)
        : 0;
    const avgReplyMinutes =
      agg.avgReplyMinutes !== null && Number.isFinite(agg.avgReplyMinutes)
        ? Math.round(agg.avgReplyMinutes * 10) / 10
        : null;

    const layerRows = db
      .prepare(
        `SELECT
           layer_number AS layerNumber,
           COUNT(*) AS sent,
           SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied
         FROM followup_logs
         WHERE account_id = ? AND status = 'sent'
         GROUP BY layer_number
         ORDER BY layer_number ASC`
      )
      .all(accountId) as Array<{ layerNumber: number; sent: number; replied: number | null }>;

    const byLayer = layerRows.map((r) => {
      const rep = r.replied ?? 0;
      return {
        layerNumber: r.layerNumber,
        sent: r.sent,
        replied: rep,
        responseRate: r.sent > 0 ? Math.round((rep / r.sent) * 100) : 0,
      };
    });

    const modeRows = db
      .prepare(
        `SELECT
           mode,
           COUNT(*) AS sent,
           SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied
         FROM followup_logs
         WHERE account_id = ? AND status = 'sent'
         GROUP BY mode`
      )
      .all(accountId) as Array<{ mode: "manual" | "ai"; sent: number; replied: number | null }>;

    const makeModeStat = (m: "manual" | "ai") => {
      const row = modeRows.find((r) => r.mode === m);
      const sent = row?.sent ?? 0;
      const replied = row?.replied ?? 0;
      return {
        sent,
        replied,
        responseRate: sent > 0 ? Math.round((replied / sent) * 100) : 0,
      };
    };

    return {
      sentToday,
      failedToday,
      totalSent,
      repliedCount,
      unrepliedCount,
      responseRate,
      customersFollowedUp,
      customersReplied,
      customersUnreplied,
      customerResponseRate,
      avgReplyMinutes,
      byLayer,
      byMode: {
        manual: makeModeStat("manual"),
        ai: makeModeStat("ai"),
      },
    };
  },
};

export const labelRepo = {
  listActiveByAccount(accountId: number): WaLabel[] {
    return getDb()
      .prepare(
        `SELECT * FROM wa_labels
         WHERE account_id = ? AND deleted = 0
         ORDER BY name COLLATE NOCASE ASC`
      )
      .all(accountId) as unknown as WaLabel[];
  },

  upsert(input: {
    accountId: number;
    id: string;
    name: string;
    color: number;
    deleted?: boolean;
  }): WaLabel {
    getDb()
      .prepare(
        `INSERT INTO wa_labels (account_id, id, name, color, deleted, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(account_id, id) DO UPDATE SET
           name = excluded.name,
           color = excluded.color,
           deleted = excluded.deleted,
           updated_at = datetime('now')`
      )
      .run(
        input.accountId,
        input.id,
        input.name,
        input.color ?? 0,
        input.deleted ? 1 : 0
      );

    return getDb()
      .prepare(`SELECT * FROM wa_labels WHERE account_id = ? AND id = ?`)
      .get(input.accountId, input.id) as unknown as WaLabel;
  },

  getForLead(leadId: number): WaLabel[] {
    return getDb()
      .prepare(
        `SELECT ll.account_id,
                ll.label_id AS id,
                COALESCE(w.name, 'Label #' || ll.label_id) AS name,
                COALESCE(w.color, 0) AS color,
                0 AS deleted,
                COALESCE(w.updated_at, datetime('now')) AS updated_at
         FROM lead_labels ll
         LEFT JOIN wa_labels w ON w.account_id = ll.account_id AND w.id = ll.label_id
         WHERE ll.lead_id = ? AND (w.deleted IS NULL OR w.deleted = 0)
         ORDER BY name COLLATE NOCASE ASC`
      )
      .all(leadId) as unknown as WaLabel[];
  },

  attachToLead(accountId: number, leadId: number, labelId: string): void {
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO lead_labels (account_id, lead_id, label_id) VALUES (?, ?, ?)`
      )
      .run(accountId, leadId, labelId);
  },

  detachFromLead(leadId: number, labelId: string): void {
    getDb()
      .prepare(`DELETE FROM lead_labels WHERE lead_id = ? AND label_id = ?`)
      .run(leadId, labelId);
  },

  clearAccountAssociations(accountId: number): void {
    const db = getDb();
    db.prepare(`DELETE FROM wa_chat_labels WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM lead_labels WHERE account_id = ?`).run(accountId);
  },

  setChatLabel(accountId: number, chatKeys: string[], labelId: string, attach: boolean): void {
    const db = getDb();
    const keys = Array.from(new Set(chatKeys.map((k) => k.trim()).filter(Boolean)));
    if (keys.length === 0) return;

    if (attach) {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO wa_chat_labels (account_id, chat_key, label_id) VALUES (?, ?, ?)`
      );
      for (const k of keys) {
        stmt.run(accountId, k, labelId);
      }
    } else {
      const placeholders = keys.map(() => "?").join(",");
      db.prepare(
        `DELETE FROM wa_chat_labels WHERE account_id = ? AND label_id = ? AND chat_key IN (${placeholders})`
      ).run(accountId, labelId, ...keys);
    }
  },

  syncLabelsForLead(accountId: number, leadId: number, chatKeys: string[]): void {
    const db = getDb();
    const keys = Array.from(new Set(chatKeys.map((k) => k.trim()).filter(Boolean)));
    if (keys.length === 0) return;

    const placeholders = keys.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT DISTINCT label_id FROM wa_chat_labels
         WHERE account_id = ? AND chat_key IN (${placeholders})`
      )
      .all(accountId, ...keys) as Array<{ label_id: string }>;

    if (rows.length === 0) return;
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO lead_labels (account_id, lead_id, label_id) VALUES (?, ?, ?)`
    );
    for (const row of rows) {
      stmt.run(accountId, leadId, row.label_id);
    }
  },

  hasChatLabel(accountId: number, chatKeys: string[]): boolean {
    const keys = Array.from(new Set(chatKeys.map((k) => k.trim()).filter(Boolean)));
    if (keys.length === 0) return false;
    const placeholders = keys.map(() => "?").join(",");
    const row = getDb()
      .prepare(
        `SELECT 1 FROM wa_chat_labels wcl
         LEFT JOIN wa_labels wl ON wl.account_id = wcl.account_id AND wl.id = wcl.label_id
         WHERE wcl.account_id = ?
           AND wcl.chat_key IN (${placeholders})
           AND (wl.deleted IS NULL OR wl.deleted = 0)
         LIMIT 1`
      )
      .get(accountId, ...keys);
    return Boolean(row);
  },
};

function attachLabelsToLeads(leads: Lead[]): Lead[] {
  if (leads.length === 0) return leads;
  const ids = leads.map((l) => l.id);
  const placeholders = ids.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT ll.lead_id,
              ll.account_id,
              ll.label_id AS id,
              COALESCE(w.name, 'Label #' || ll.label_id) AS name,
              COALESCE(w.color, 0) AS color,
              0 AS deleted,
              COALESCE(w.updated_at, datetime('now')) AS updated_at
       FROM lead_labels ll
       LEFT JOIN wa_labels w ON w.account_id = ll.account_id AND w.id = ll.label_id
       WHERE ll.lead_id IN (${placeholders}) AND (w.deleted IS NULL OR w.deleted = 0)
       ORDER BY name COLLATE NOCASE ASC`
    )
    .all(...ids) as unknown as Array<WaLabel & { lead_id: number }>;

  const map = new Map<number, WaLabel[]>();
  for (const row of rows) {
    const { lead_id, ...label } = row;
    const list = map.get(lead_id) ?? [];
    list.push(label);
    map.set(lead_id, list);
  }

  return leads.map((l) => ({ ...l, labels: map.get(l.id) ?? [] }));
}
