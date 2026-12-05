import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

let dbInstance: DatabaseSync | null = null;

export const DEFAULT_FOLLOWUP_RULES = JSON.stringify([
  {
    id: "layer-1",
    delayMinutes: 30,
    mode: "manual",
    message: "Halo Kak {nama} 😊 Bagaimana, apakah masih ada yang ingin ditanyakan?",
  },
  {
    id: "layer-2",
    delayMinutes: 180,
    mode: "ai",
    message: "Ingatkan dengan ramah soal chat terakhir dan tanyakan apakah mau dibantu proses sekarang.",
  },
]);

export function getDbPath(): string {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  return path.join(env.rootDir, "data", "autofollup.db");
}

export function getDb(): DatabaseSync {
  if (!dbInstance) {
    throw new Error("Database has not been initialized. Call initDb() first.");
  }
  return dbInstance;
}

export function initDb(): DatabaseSync {
  const dbPath = getDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  // If an earlier single-account schema exists without account_id, reset cleanly
  const leadTableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='leads'")
    .get();
  if (leadTableExists) {
    const cols = db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "account_id")) {
      db.exec(`
        DROP TABLE IF EXISTS followup_logs;
        DROP TABLE IF EXISTS messages;
        DROP TABLE IF EXISTS leads;
      `);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      cs_name TEXT NOT NULL DEFAULT '',
      auto_followup_enabled INTEGER NOT NULL DEFAULT 0,
      followup_trigger_mode TEXT NOT NULL DEFAULT 'after_outbound',
      followup_window_enabled INTEGER NOT NULL DEFAULT 0,
      followup_send_start TEXT NOT NULL DEFAULT '08:00',
      followup_send_end TEXT NOT NULL DEFAULT '21:00',
      followup_cooldown_seconds INTEGER NOT NULL DEFAULT 8,
      reset_on_customer_reply INTEGER NOT NULL DEFAULT 1,
      auto_done_after_last_layer INTEGER NOT NULL DEFAULT 1,
      skip_labeled_leads INTEGER NOT NULL DEFAULT 1,
      auto_followup_rules TEXT NOT NULL DEFAULT '[]',
      business_context TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      jid TEXT NOT NULL,
      phone TEXT NOT NULL,
      push_name TEXT,
      custom_name TEXT,
      profile_pic_url TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      is_paused INTEGER NOT NULL DEFAULT 0,
      followup_step INTEGER NOT NULL DEFAULT 0,
      last_followup_at TEXT,
      last_message_at TEXT,
      last_sender TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(account_id, jid)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      wa_message_id TEXT,
      sender_type TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      content TEXT NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(account_id, wa_message_id)
    );

    CREATE TABLE IF NOT EXISTS followup_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      layer_number INTEGER NOT NULL,
      mode TEXT NOT NULL,
      content TEXT NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'sent',
      error_message TEXT,
      replied_at TEXT,
      reply_delay_minutes REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS wa_labels (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      color INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (account_id, id)
    );

    CREATE TABLE IF NOT EXISTS lead_labels (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL,
      PRIMARY KEY (lead_id, label_id)
    );

    CREATE TABLE IF NOT EXISTS wa_chat_labels (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat_key TEXT NOT NULL,
      label_id TEXT NOT NULL,
      PRIMARY KEY (account_id, chat_key, label_id)
    );

    CREATE INDEX IF NOT EXISTS idx_leads_account_last_msg ON leads(account_id, last_message_at);
    CREATE INDEX IF NOT EXISTS idx_messages_lead_id ON messages(lead_id);
    CREATE INDEX IF NOT EXISTS idx_followup_logs_account_created ON followup_logs(account_id, created_at);
  `);

  const accCols = db.prepare("PRAGMA table_info(accounts)").all() as Array<{ name: string }>;
  if (!accCols.some((c) => c.name === "reset_on_customer_reply")) {
    db.exec(
      `ALTER TABLE accounts ADD COLUMN reset_on_customer_reply INTEGER NOT NULL DEFAULT 1`
    );
  }
  if (!accCols.some((c) => c.name === "auto_done_after_last_layer")) {
    db.exec(
      `ALTER TABLE accounts ADD COLUMN auto_done_after_last_layer INTEGER NOT NULL DEFAULT 1`
    );
  }
  if (!accCols.some((c) => c.name === "cs_name")) {
    db.exec(`ALTER TABLE accounts ADD COLUMN cs_name TEXT NOT NULL DEFAULT ''`);
  }
  if (!accCols.some((c) => c.name === "skip_labeled_leads")) {
    db.exec(
      `ALTER TABLE accounts ADD COLUMN skip_labeled_leads INTEGER NOT NULL DEFAULT 1`
    );
  }

  const logCols = db.prepare("PRAGMA table_info(followup_logs)").all() as Array<{ name: string }>;
  if (!logCols.some((c) => c.name === "replied_at")) {
    db.exec(`ALTER TABLE followup_logs ADD COLUMN replied_at TEXT`);
  }
  if (!logCols.some((c) => c.name === "reply_delay_minutes")) {
    db.exec(`ALTER TABLE followup_logs ADD COLUMN reply_delay_minutes REAL`);
  }

  const leadCols = db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>;
  if (!leadCols.some((c) => c.name === "profile_pic_url")) {
    db.exec(`ALTER TABLE leads ADD COLUMN profile_pic_url TEXT`);
  }

  const countRow = db.prepare("SELECT COUNT(*) AS c FROM accounts").get() as { c: number };
  if (countRow.c === 0) {
    db.prepare(
      `INSERT INTO accounts (name, auto_followup_rules) VALUES (?, ?)`
    ).run("Nomor 1", DEFAULT_FOLLOWUP_RULES);
  }

  const defaults: Record<string, string> = {
    llm_api_key: "",
    llm_base_url: "https://api.deepseek.com",
    llm_model: "deepseek-chat",
    ai_queue_cooldown_ms: "1000",
  };

  const insertStmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
  for (const [k, v] of Object.entries(defaults)) {
    insertStmt.run(k, v);
  }

  dbInstance = db;
  logger.info({ dbPath }, "SQLite multi-account database initialized");
  return db;
}
