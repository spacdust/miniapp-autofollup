import fs from "node:fs";
import path from "node:path";
import type { Server as SocketIOServer } from "socket.io";
import { env } from "../config/env.js";
import { logger } from "./logger.js";

export type ActivityCategory =
  | "account"
  | "settings"
  | "rules"
  | "wa"
  | "label"
  | "lead"
  | "followup"
  | "ai"
  | "system";

export type ActivityActor = "admin" | "bot" | "wa" | "system";

export interface ActivityLogEntry {
  id: string;
  timestamp: string;
  category: ActivityCategory;
  action: string;
  actor: ActivityActor;
  accountId?: number;
  accountName?: string;
  leadId?: number;
  phone?: string;
  summary: string;
  before?: unknown;
  after?: unknown;
  meta?: Record<string, unknown>;
}

export interface RecordActivityInput {
  category: ActivityCategory;
  action: string;
  actor?: ActivityActor;
  accountId?: number;
  accountName?: string;
  leadId?: number;
  phone?: string;
  summary: string;
  before?: unknown;
  after?: unknown;
  meta?: Record<string, unknown>;
}

export interface ActivityQueryFilter {
  accountId?: number;
  category?: string;
  actor?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  limit?: number;
}

const MAX_ENTRIES_PER_FILE = 3000;
const FLUSH_DEBOUNCE_MS = 250;

const bucketCache = new Map<string, ActivityLogEntry[]>();
let cachedBaseDir: string | null = null;
const dirtyBuckets = new Set<string>();
let seqCounter = 0;
let ioRef: SocketIOServer | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

export function getActivityLogDir(): string {
  const custom = process.env.ACTIVITY_LOG_DIR?.trim();
  if (custom) return custom;
  const dbPath = process.env.DB_PATH?.trim() || path.join(env.rootDir, "data", "autofollup.db");
  return path.join(path.dirname(dbPath), "activity-logs");
}

function getBucketKey(accountId?: number): string {
  return accountId !== undefined && Number.isFinite(accountId) && accountId > 0
    ? `account-${accountId}`
    : "global";
}

export function getActivityLogFilePath(accountId?: number): string {
  return path.join(getActivityLogDir(), `${getBucketKey(accountId)}.json`);
}

function ensureBaseDirSync(): string {
  const baseDir = getActivityLogDir();
  if (cachedBaseDir !== baseDir) {
    bucketCache.clear();
    dirtyBuckets.clear();
    cachedBaseDir = baseDir;
  }
  return baseDir;
}

function loadBucket(bucketKey: string): ActivityLogEntry[] {
  const baseDir = ensureBaseDirSync();
  const cached = bucketCache.get(bucketKey);
  if (cached) return cached;

  const filePath = path.join(baseDir, `${bucketKey}.json`);
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8");
      if (raw.trim()) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          const list = parsed.slice(0, MAX_ENTRIES_PER_FILE) as ActivityLogEntry[];
          bucketCache.set(bucketKey, list);
          return list;
        }
      }
    }
  } catch (err) {
    logger.warn({ err, filePath }, "Failed to read external activity log bucket; starting fresh");
  }

  const empty: ActivityLogEntry[] = [];
  bucketCache.set(bucketKey, empty);
  return empty;
}

function loadAllBuckets(): ActivityLogEntry[] {
  const baseDir = ensureBaseDirSync();
  try {
    if (fs.existsSync(baseDir)) {
      for (const file of fs.readdirSync(baseDir)) {
        if (!file.endsWith(".json")) continue;
        const key = file.slice(0, -5);
        loadBucket(key);
      }
    }
  } catch {
    // ignore dir read errors
  }

  const merged: ActivityLogEntry[] = [];
  for (const list of bucketCache.values()) {
    merged.push(...list);
  }
  merged.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return merged;
}

async function flushDirtyBucketsToDisk(): Promise<void> {
  const baseDir = ensureBaseDirSync();
  const keysToWrite = Array.from(dirtyBuckets);
  if (keysToWrite.length === 0) return;
  dirtyBuckets.clear();

  try {
    await fs.promises.mkdir(baseDir, { recursive: true });
  } catch {
    return;
  }

  for (const key of keysToWrite) {
    const filePath = path.join(baseDir, `${key}.json`);
    const snapshot = (bucketCache.get(key) ?? []).slice(0, MAX_ENTRIES_PER_FILE);
    try {
      const tempPath = `${filePath}.${process.pid}.tmp`;
      await fs.promises.writeFile(tempPath, JSON.stringify(snapshot, null, 2), "utf8");
      await fs.promises.rename(tempPath, filePath);
    } catch (err) {
      logger.debug({ err, filePath }, "Failed to write external activity log JSON");
    }
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    writeQueue = writeQueue.then(() => flushDirtyBucketsToDisk());
  }, FLUSH_DEBOUNCE_MS);
  flushTimer.unref?.();
}

export async function flushActivityLogs(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  writeQueue = writeQueue.then(() => flushDirtyBucketsToDisk());
  await writeQueue;
}

export function setActivityIo(io: SocketIOServer | null): void {
  ioRef = io;
}

export function recordActivity(input: RecordActivityInput): ActivityLogEntry {
  const bucketKey = getBucketKey(input.accountId);
  const entries = loadBucket(bucketKey);
  seqCounter = (seqCounter + 1) % 1_000_000;
  const entry: ActivityLogEntry = {
    id: `${Date.now()}-${seqCounter}`,
    timestamp: new Date().toISOString(),
    category: input.category,
    action: input.action,
    actor: input.actor ?? "system",
    ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
    ...(input.accountName ? { accountName: input.accountName } : {}),
    ...(input.leadId !== undefined ? { leadId: input.leadId } : {}),
    ...(input.phone ? { phone: input.phone } : {}),
    summary: input.summary,
    ...(input.before !== undefined ? { before: input.before } : {}),
    ...(input.after !== undefined ? { after: input.after } : {}),
    ...(input.meta !== undefined ? { meta: input.meta } : {}),
  };

  entries.unshift(entry);
  if (entries.length > MAX_ENTRIES_PER_FILE) {
    entries.length = MAX_ENTRIES_PER_FILE;
  }

  dirtyBuckets.add(bucketKey);
  scheduleFlush();

  if (ioRef) {
    try {
      ioRef.emit("activity:new", entry);
    } catch {
      // ignore socket emit failure
    }
  }

  return entry;
}

export function queryActivityLogs(filter: ActivityQueryFilter = {}): {
  logs: ActivityLogEntry[];
  total: number;
  page: number;
  totalPages: number;
  stats: {
    totalStored: number;
    byCategory: Record<string, number>;
    byActor: Record<string, number>;
    filePath: string;
  };
} {
  const all =
    filter.accountId !== undefined
      ? loadBucket(getBucketKey(filter.accountId))
      : loadAllBuckets();

  const byCategory: Record<string, number> = {};
  const byActor: Record<string, number> = {};
  for (const item of all) {
    byCategory[item.category] = (byCategory[item.category] ?? 0) + 1;
    byActor[item.actor] = (byActor[item.actor] ?? 0) + 1;
  }

  const search = filter.search?.trim().toLowerCase() ?? "";
  const dateFromMs = filter.dateFrom ? Date.parse(filter.dateFrom) : NaN;
  const dateToMs = filter.dateTo
    ? Date.parse(filter.dateTo.length === 10 ? `${filter.dateTo}T23:59:59.999Z` : filter.dateTo)
    : NaN;

  const filtered = all.filter((item) => {
    if (filter.accountId !== undefined && item.accountId !== filter.accountId) return false;
    if (filter.category && filter.category !== "all" && item.category !== filter.category) return false;
    if (filter.actor && filter.actor !== "all" && item.actor !== filter.actor) return false;
    if (!Number.isNaN(dateFromMs) || !Number.isNaN(dateToMs)) {
      const ts = Date.parse(item.timestamp);
      if (!Number.isNaN(dateFromMs) && ts < dateFromMs) return false;
      if (!Number.isNaN(dateToMs) && ts > dateToMs) return false;
    }
    if (search) {
      const haystack = [
        item.summary,
        item.action,
        item.phone ?? "",
        item.accountName ?? "",
        item.before !== undefined ? JSON.stringify(item.before) : "",
        item.after !== undefined ? JSON.stringify(item.after) : "",
        item.meta !== undefined ? JSON.stringify(item.meta) : "",
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });

  const limit = Math.min(200, Math.max(1, Number(filter.limit ?? 50) || 50));
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(totalPages, Math.max(1, Number(filter.page ?? 1) || 1));
  const offset = (page - 1) * limit;

  return {
    logs: filtered.slice(offset, offset + limit),
    total,
    page,
    totalPages,
    stats: {
      totalStored: all.length,
      byCategory,
      byActor,
      filePath:
        filter.accountId !== undefined
          ? getActivityLogFilePath(filter.accountId)
          : getActivityLogDir(),
    },
  };
}

export async function clearActivityLogs(accountId?: number, accountName?: string): Promise<void> {
  const baseDir = ensureBaseDirSync();
  if (accountId !== undefined) {
    const key = getBucketKey(accountId);
    bucketCache.set(key, []);
    dirtyBuckets.add(key);
    recordActivity({
      category: "system",
      action: "activity_log.clear",
      actor: "admin",
      accountId,
      accountName,
      summary: `Riwayat Activity Log untuk "${accountName ?? accountId}" dibersihkan`,
    });
    await flushActivityLogs();
    return;
  }

  bucketCache.clear();
  dirtyBuckets.clear();
  try {
    if (fs.existsSync(baseDir)) {
      for (const file of fs.readdirSync(baseDir)) {
        if (file.endsWith(".json")) {
          fs.unlinkSync(path.join(baseDir, file));
        }
      }
    }
  } catch {
    // ignore
  }
  recordActivity({
    category: "system",
    action: "activity_log.clear",
    actor: "admin",
    summary: "Seluruh riwayat Activity Log dibersihkan oleh admin",
  });
  await flushActivityLogs();
}
