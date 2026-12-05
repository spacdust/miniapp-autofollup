import fs from "node:fs";
import path from "node:path";
import { Boom } from "@hapi/boom";
import makeWASocket, {
  ALL_WA_PATCH_NAMES,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import type { Server as SocketIOServer } from "socket.io";
import { env } from "../config/env.js";
import { accountRepo, labelRepo, leadRepo, messageRepo } from "../database/repositories.js";
import { logger } from "../utils/logger.js";
import { extractPhoneFromJid, isPrivateUserJid } from "../utils/phone.js";
import { clearAccountQueue } from "./sendQueue.js";

export type WaConnectionStatus = "disconnected" | "connecting" | "qr" | "connected";

export interface WaStateSnapshot {
  accountId: number;
  status: WaConnectionStatus;
  qr: string | null;
  phone: string | null;
  name: string | null;
}

interface AccountRuntime {
  accountId: number;
  sock: WASocket | null;
  authKeys: Awaited<ReturnType<typeof useMultiFileAuthState>>["state"]["keys"] | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  isStarting: boolean;
  reconnectAttempts: number;
  consecutive405Count: number;
  sentByBotIds: Set<string>;
  lastIncrementalSyncMs: number;
  incrementalSyncPromise: Promise<void> | null;
  state: WaStateSnapshot;
}

let ioRef: SocketIOServer | null = null;
const runtimes = new Map<number, AccountRuntime>();

function getOrCreateRuntime(accountId: number): AccountRuntime {
  let rt = runtimes.get(accountId);
  if (!rt) {
    rt = {
      accountId,
      sock: null,
      authKeys: null,
      reconnectTimer: null,
      isStarting: false,
      reconnectAttempts: 0,
      consecutive405Count: 0,
      sentByBotIds: new Set<string>(),
      lastIncrementalSyncMs: 0,
      incrementalSyncPromise: null,
      state: {
        accountId,
        status: "disconnected",
        qr: null,
        phone: null,
        name: null,
      },
    };
    runtimes.set(accountId, rt);
  }
  return rt;
}

function getAuthDir(accountId: number): string {
  return path.join(env.rootDir, "data", "auth_info_baileys", `account-${accountId}`);
}

function emitState(rt: AccountRuntime): void {
  if (!ioRef) return;
  ioRef.emit("wa:status", {
    accountId: rt.accountId,
    status: rt.state.status,
    phone: rt.state.phone,
    name: rt.state.name,
  });
  if (rt.state.status === "qr" && rt.state.qr) {
    ioRef.emit("wa:qr", { accountId: rt.accountId, qr: rt.state.qr });
  }
}

export function getWaState(accountId: number): WaStateSnapshot {
  return { ...getOrCreateRuntime(accountId).state };
}

export function getAllWaStates(): Record<number, WaStateSnapshot> {
  const out: Record<number, WaStateSnapshot> = {};
  for (const acc of accountRepo.listAll()) {
    out[acc.id] = getWaState(acc.id);
  }
  return out;
}

function markSentByBot(rt: AccountRuntime, waMessageId: string | null | undefined): void {
  if (!waMessageId) return;
  rt.sentByBotIds.add(waMessageId);
  if (rt.sentByBotIds.size > 1000) {
    const first = rt.sentByBotIds.values().next().value;
    if (first) rt.sentByBotIds.delete(first);
  }
}

function unwrapMessageContent(m: WAMessage["message"]): WAMessage["message"] {
  if (!m) return undefined;
  if (m.ephemeralMessage?.message) return unwrapMessageContent(m.ephemeralMessage.message);
  if (m.viewOnceMessage?.message) return unwrapMessageContent(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2?.message) return unwrapMessageContent(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension?.message) {
    return unwrapMessageContent(m.viewOnceMessageV2Extension.message);
  }
  if (m.documentWithCaptionMessage?.message) {
    return unwrapMessageContent(m.documentWithCaptionMessage.message);
  }
  return m;
}

function extractMessageText(msg: WAMessage): { messageType: string; content: string } | null {
  const m = unwrapMessageContent(msg.message);
  if (!m) return null;

  const text = (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.buttonsResponseMessage?.selectedDisplayText ??
    m.listResponseMessage?.title ??
    m.templateButtonReplyMessage?.selectedDisplayText ??
    ""
  ).trim();

  if (text) return { messageType: "text", content: text };
  if (m.imageMessage) {
    const caption = m.imageMessage.caption?.trim();
    return { messageType: "image", content: caption ? `📷 ${caption}` : "📷 Foto" };
  }
  if (m.videoMessage || m.ptvMessage) {
    const caption = m.videoMessage?.caption?.trim();
    return { messageType: "video", content: caption ? `🎥 ${caption}` : "🎥 Video" };
  }
  if (m.audioMessage) return { messageType: "audio", content: "🎤 Pesan suara" };
  if (m.stickerMessage) return { messageType: "sticker", content: "🏷️ Stiker" };
  if (m.documentMessage) {
    return {
      messageType: "document",
      content: `📄 ${m.documentMessage.fileName ?? "Dokumen"}`,
    };
  }
  if (m.locationMessage) return { messageType: "location", content: "📍 Lokasi" };
  if (m.contactMessage) return { messageType: "contact", content: "👤 Kontak" };
  return null;
}

async function resolveCanonicalJidAndPhone(
  rt: AccountRuntime,
  jid: string,
  remoteJidAlt?: string | null
): Promise<{ canonicalJid: string; phone: string }> {
  if (jid.endsWith("@s.whatsapp.net")) {
    return { canonicalJid: jid, phone: extractPhoneFromJid(jid) };
  }
  if (remoteJidAlt && remoteJidAlt.endsWith("@s.whatsapp.net")) {
    return { canonicalJid: remoteJidAlt, phone: extractPhoneFromJid(remoteJidAlt) };
  }
  if (jid.endsWith("@lid") && rt.sock?.signalRepository?.lidMapping) {
    try {
      const pnJid = await rt.sock.signalRepository.lidMapping.getPNForLID(jid);
      if (pnJid) {
        return { canonicalJid: pnJid, phone: extractPhoneFromJid(pnJid) };
      }
    } catch {
      // ignore fallback
    }
  }
  return { canonicalJid: jid, phone: extractPhoneFromJid(jid) };
}

async function fetchProfilePictureUrl(
  rt: AccountRuntime,
  jid: string
): Promise<string | null> {
  if (!rt.sock || rt.state.status !== "connected") return null;
  try {
    const url = await rt.sock.profilePictureUrl(jid, "preview");
    return url ?? null;
  } catch {
    return null;
  }
}

async function handleUpsertMessages(
  rt: AccountRuntime,
  messages: WAMessage[]
): Promise<void> {
  if (!ioRef) return;

  for (const msg of messages) {
    const jid = msg.key.remoteJid;
    if (!isPrivateUserJid(jid)) continue;

    const waMessageId = msg.key.id ?? null;
    if (waMessageId && rt.sentByBotIds.has(waMessageId)) continue;
    if (waMessageId && messageRepo.existsByAccountAndWaId(rt.accountId, waMessageId)) {
      continue;
    }

    const parsed = extractMessageText(msg);
    if (!parsed) continue;

    const keyAny = msg.key as { remoteJidAlt?: string; senderPn?: string } | undefined;
    const altJid = keyAny?.remoteJidAlt || keyAny?.senderPn || null;
    const { canonicalJid, phone } = await resolveCanonicalJidAndPhone(rt, jid, altJid);
    const pushName = !msg.key.fromMe ? msg.pushName : undefined;
    const lead = leadRepo.upsertByJid({
      accountId: rt.accountId,
      jid,
      phone,
      pushName,
    });

    // Immediately pull latest incremental label changes from device utama (throttled ~2.5s)
    await syncLatestLabelsIncremental(rt.accountId);

    // Sync any persisted WA labels from device utama (matched by jid, canonicalJid, or phone)
    labelRepo.syncLabelsForLead(rt.accountId, lead.id, [jid, canonicalJid, phone]);

    const senderType = msg.key.fromMe ? "admin" : "customer";
    const savedMsg = messageRepo.create({
      accountId: rt.accountId,
      leadId: lead.id,
      waMessageId,
      senderType,
      messageType: parsed.messageType,
      content: parsed.content,
    });

    const updatedLead = leadRepo.findById(lead.id) ?? lead;
    const labels = labelRepo.getForLead(lead.id);
    ioRef.emit("chat:message", {
      accountId: rt.accountId,
      leadId: lead.id,
      message: savedMsg,
    });
    ioRef.emit("lead:updated", {
      accountId: rt.accountId,
      lead: { ...updatedLead, labels },
    });

    if (!updatedLead.profile_pic_url) {
      void fetchProfilePictureUrl(rt, canonicalJid || jid).then((url) => {
        if (!url) return;
        const withPic = leadRepo.setProfilePic(lead.id, url);
        if (withPic && ioRef) {
          const currentLabels = labelRepo.getForLead(lead.id);
          ioRef.emit("lead:updated", {
            accountId: rt.accountId,
            lead: { ...withPic, labels: currentLabels },
          });
        }
      });
    }
  }
}

async function resolveWaVersion(): Promise<[number, number, number]> {
  try {
    const res = await fetchLatestBaileysVersion();
    if (res.version) return res.version;
  } catch {
    // ignore
  }
  try {
    const res = await fetchLatestWaWebVersion();
    if (res.version) return res.version;
  } catch {
    // ignore
  }
  return [2, 3000, 1025190524];
}

export async function startWhatsAppForAccount(
  accountId: number,
  io: SocketIOServer
): Promise<void> {
  ioRef = io;
  if (!accountRepo.findById(accountId)) return;

  const rt = getOrCreateRuntime(accountId);
  if (rt.isStarting) return;
  rt.isStarting = true;

  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }

  try {
    rt.state.status = "connecting";
    rt.state.qr = null;
    emitState(rt);

    const authDir = getAuthDir(accountId);
    fs.mkdirSync(authDir, { recursive: true });
    const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
    rt.authKeys = authState.keys;
    const version = await resolveWaVersion();

    const socket = makeWASocket({
      version,
      auth: authState,
      browser: Browsers.appropriate("Chrome"),
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    rt.sock = socket;
    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        rt.state.status = "qr";
        rt.state.qr = qr;
        emitState(rt);
      }

      if (connection === "open") {
        rt.reconnectAttempts = 0;
        rt.consecutive405Count = 0;
        rt.state.status = "connected";
        rt.state.qr = null;
        rt.state.phone = socket.user?.id ? extractPhoneFromJid(socket.user.id) : null;
        rt.state.name = socket.user?.name ?? null;
        emitState(rt);
        logger.info(
          { accountId, phone: rt.state.phone, name: rt.state.name },
          "WhatsApp connected"
        );
        if (labelRepo.listActiveByAccount(accountId).length === 0) {
          void syncAccountWaLabels(accountId).catch((err) => {
            logger.debug({ err, accountId }, "Initial label resync skipped/failed");
          });
        }
        // Lazily backfill missing profile pictures for existing leads
        void (async () => {
          const missing = leadRepo
            .listByAccount(accountId)
            .filter((l) => !l.profile_pic_url)
            .slice(0, 20);
          for (const l of missing) {
            const { canonicalJid } = await resolveCanonicalJidAndPhone(rt, l.jid);
            const url = await fetchProfilePictureUrl(rt, canonicalJid || l.jid);
            if (url) {
              const withPic = leadRepo.setProfilePic(l.id, url);
              if (withPic && ioRef) {
                ioRef.emit("lead:updated", {
                  accountId,
                  lead: { ...withPic, labels: labelRepo.getForLead(l.id) },
                });
              }
            }
          }
        })();
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        rt.state.status = "disconnected";
        rt.state.qr = null;
        rt.state.phone = null;
        rt.state.name = null;
        emitState(rt);

        if (statusCode === 405) {
          rt.consecutive405Count += 1;
        } else {
          rt.consecutive405Count = 0;
        }

        if (isLoggedOut || rt.consecutive405Count >= 3) {
          logger.warn(
            { accountId, statusCode },
            "WhatsApp logged out / 405 — clearing auth session"
          );
          fs.rmSync(authDir, { recursive: true, force: true });
          rt.consecutive405Count = 0;
        }

        if (!isLoggedOut && accountRepo.findById(accountId)) {
          rt.reconnectAttempts += 1;
          const delayMs = Math.min(30_000, 2000 * Math.pow(1.5, rt.reconnectAttempts - 1));
          rt.reconnectTimer = setTimeout(() => {
            void startWhatsAppForAccount(accountId, io);
          }, delayMs);
        }
      }
    });

    socket.ev.on("messages.upsert", (event) => {
      if (event.type !== "notify") return;
      void handleUpsertMessages(rt, event.messages);
    });

    socket.ev.on("labels.edit", (label) => {
      labelRepo.upsert({
        accountId: rt.accountId,
        id: label.id,
        name: label.name,
        color: label.color ?? 0,
        deleted: Boolean(label.deleted),
      });
      logger.info({ accountId: rt.accountId, labelId: label.id, name: label.name }, "WA label synced");
      io.emit("labels:updated", {
        accountId: rt.accountId,
        labels: labelRepo.listActiveByAccount(rt.accountId),
      });
    });

    socket.ev.on("labels.association", async ({ association, type }) => {
      if (association.type !== "label_jid") return;
      const chatId = association.chatId;
      const { canonicalJid, phone } = await resolveCanonicalJidAndPhone(rt, chatId);
      const isAttach = type === "add";

      // Persist label association permanently in SQLite so it survives restarts
      labelRepo.setChatLabel(
        rt.accountId,
        [chatId, canonicalJid, phone],
        association.labelId,
        isAttach
      );
      logger.info(
        { accountId: rt.accountId, chatId, phone, labelId: association.labelId, type },
        "WA label association synced"
      );

      const lead =
        leadRepo.findByAccountAndJid(rt.accountId, chatId) ??
        leadRepo.findByAccountAndJid(rt.accountId, canonicalJid) ??
        (phone.length >= 7
          ? leadRepo.findByAccountAndPhone(rt.accountId, phone)
          : undefined);

      if (!lead) return;

      if (isAttach) {
        labelRepo.attachToLead(rt.accountId, lead.id, association.labelId);
      } else {
        labelRepo.detachFromLead(lead.id, association.labelId);
      }

      const labels = labelRepo.getForLead(lead.id);
      io.emit("lead:updated", { accountId: rt.accountId, lead: { ...lead, labels } });
    });
  } catch (err) {
    logger.error({ err, accountId }, "Failed to start WhatsApp socket");
    rt.state.status = "disconnected";
    emitState(rt);
  } finally {
    rt.isStarting = false;
  }
}

export async function syncLatestLabelsIncremental(accountId: number): Promise<void> {
  const rt = getOrCreateRuntime(accountId);
  if (!rt.sock || rt.state.status !== "connected") return;

  if (rt.incrementalSyncPromise) {
    return rt.incrementalSyncPromise;
  }
  if (Date.now() - rt.lastIncrementalSyncMs < 3000) {
    return;
  }

  rt.incrementalSyncPromise = (async () => {
    try {
      if (rt.authKeys) {
        await rt.authKeys.set({
          "app-state-sync-version": { regular: null },
        });
      }
      labelRepo.clearAccountAssociations(accountId);
      await Promise.race([
        rt.sock!.resyncAppState(["regular"], true),
        new Promise<void>((resolve) => setTimeout(resolve, 4000)),
      ]);
      const existingLeads = leadRepo.listByAccount(accountId);
      for (const lead of existingLeads) {
        const { canonicalJid, phone } = await resolveCanonicalJidAndPhone(rt, lead.jid);
        labelRepo.syncLabelsForLead(accountId, lead.id, [
          lead.jid,
          canonicalJid,
          phone,
          lead.phone,
        ]);
        if (ioRef) {
          const labels = labelRepo.getForLead(lead.id);
          ioRef.emit("lead:updated", { accountId, lead: { ...lead, labels } });
        }
      }
      rt.lastIncrementalSyncMs = Date.now();
    } catch (err) {
      logger.debug({ err, accountId }, "Live label snapshot sync failed");
    } finally {
      rt.incrementalSyncPromise = null;
    }
  })();

  return rt.incrementalSyncPromise;
}

export async function syncAccountWaLabels(accountId: number): Promise<void> {
  const rt = getOrCreateRuntime(accountId);
  if (!rt.sock || rt.state.status !== "connected") {
    throw new Error("WhatsApp nomor ini belum terhubung");
  }
  // Clear app-state-sync-version for all collections (labels live in 'regular') so Baileys fetches a full snapshot
  if (rt.authKeys) {
    const clearMap: Record<string, null> = {};
    for (const name of ALL_WA_PATCH_NAMES) {
      clearMap[name] = null;
    }
    await rt.authKeys.set({
      "app-state-sync-version": clearMap,
    });
  }
  labelRepo.clearAccountAssociations(accountId);
  await rt.sock.resyncAppState(ALL_WA_PATCH_NAMES, true);

  // Also sync any existing leads in DB against newly populated wa_chat_labels
  const existingLeads = leadRepo.listByAccount(accountId);
  for (const lead of existingLeads) {
    const { canonicalJid, phone } = await resolveCanonicalJidAndPhone(rt, lead.jid);
    labelRepo.syncLabelsForLead(accountId, lead.id, [
      lead.jid,
      canonicalJid,
      phone,
      lead.phone,
    ]);
    if (ioRef) {
      const labels = labelRepo.getForLead(lead.id);
      ioRef.emit("lead:updated", { accountId, lead: { ...lead, labels } });
    }
  }
}

export async function startAllAccounts(io: SocketIOServer): Promise<void> {
  ioRef = io;
  const accounts = accountRepo.listAll();
  for (const acc of accounts) {
    void startWhatsAppForAccount(acc.id, io);
  }
}

export async function sendWhatsAppText(
  accountId: number,
  jid: string,
  text: string
): Promise<string | null> {
  const rt = getOrCreateRuntime(accountId);
  if (!rt.sock || rt.state.status !== "connected") {
    throw new Error("WhatsApp nomor ini belum terhubung");
  }

  const result = await rt.sock.sendMessage(jid, { text });
  const msgId = result?.key?.id ?? null;
  markSentByBot(rt, msgId);
  return msgId;
}

export async function sendWhatsAppImage(
  accountId: number,
  jid: string,
  imageBuffer: Buffer,
  caption?: string
): Promise<string | null> {
  const rt = getOrCreateRuntime(accountId);
  if (!rt.sock || rt.state.status !== "connected") {
    throw new Error("WhatsApp nomor ini belum terhubung");
  }

  const result = await rt.sock.sendMessage(jid, {
    image: imageBuffer,
    caption: caption?.trim() || undefined,
  });
  const msgId = result?.key?.id ?? null;
  markSentByBot(rt, msgId);
  return msgId;
}

export async function disconnectWhatsApp(accountId: number): Promise<void> {
  const rt = getOrCreateRuntime(accountId);
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }
  if (rt.sock) {
    try {
      await rt.sock.logout();
    } catch {
      rt.sock.end(undefined);
    }
    rt.sock = null;
  }
  rt.state.status = "disconnected";
  rt.state.qr = null;
  rt.state.phone = null;
  rt.state.name = null;
  emitState(rt);
}

export async function resetWhatsAppSession(
  accountId: number,
  io: SocketIOServer
): Promise<void> {
  await disconnectWhatsApp(accountId);
  fs.rmSync(getAuthDir(accountId), { recursive: true, force: true });
  await startWhatsAppForAccount(accountId, io);
}

export async function destroyAccountRuntime(accountId: number): Promise<void> {
  clearAccountQueue(accountId);
  await disconnectWhatsApp(accountId);
  fs.rmSync(getAuthDir(accountId), { recursive: true, force: true });
  runtimes.delete(accountId);
}
