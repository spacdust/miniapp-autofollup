import fs from "node:fs";
import path from "node:path";
import { Boom } from "@hapi/boom";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
  proto,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import type { Server as SocketIOServer } from "socket.io";
import { env } from "../config/env.js";
import { accountRepo, labelRepo, leadRepo, messageRepo } from "../database/repositories.js";
import { recordActivity } from "../utils/activityLog.js";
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
  labelsWarning?: string | null;
  pairingCode?: string | null;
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
  lastManualSyncMs: number;
  lastSyncFailureMs: number;
  rateLimitUntilMs: number;
  associationEventsCounter: number;
  incrementalSyncPromise: Promise<boolean> | null;
  hasSyncedLabelsSinceConnect: boolean;
  connectedAtMs: number;
  pendingSnapshotBuffer: Array<{ chatKeys: string[]; labelId: string }> | null;
  pendingAssociationTasks: Set<Promise<void>>;
  requestedSyncKeys: Map<string, number>;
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
      lastManualSyncMs: 0,
      lastSyncFailureMs: 0,
      rateLimitUntilMs: 0,
      associationEventsCounter: 0,
      incrementalSyncPromise: null,
      hasSyncedLabelsSinceConnect: false,
      connectedAtMs: 0,
      pendingSnapshotBuffer: null,
      pendingAssociationTasks: new Set<Promise<void>>(),
      requestedSyncKeys: new Map<string, number>(),
      state: {
        accountId,
        status: "disconnected",
        qr: null,
        phone: null,
        name: null,
        labelsWarning: null,
        pairingCode: null,
      },
    };
    runtimes.set(accountId, rt);
  }
  return rt;
}

function getAuthDir(accountId: number): string {
  const base = process.env.AUTH_DIR || path.join(env.rootDir, "data", "auth_info_baileys");
  return path.join(base, `account-${accountId}`);
}

function emitState(rt: AccountRuntime): void {
  if (!ioRef) return;
  ioRef.emit("wa:status", {
    accountId: rt.accountId,
    status: rt.state.status,
    phone: rt.state.phone,
    name: rt.state.name,
    labelsWarning: rt.state.labelsWarning ?? null,
    pairingCode: rt.state.pairingCode ?? null,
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
    const cleanJid = jid.replace(/:\d+@s\.whatsapp\.net$/, "@s.whatsapp.net");
    return { canonicalJid: cleanJid, phone: extractPhoneFromJid(cleanJid) };
  }
  if (remoteJidAlt && remoteJidAlt.endsWith("@s.whatsapp.net")) {
    const cleanAlt = remoteJidAlt.replace(/:\d+@s\.whatsapp\.net$/, "@s.whatsapp.net");
    return { canonicalJid: cleanAlt, phone: extractPhoneFromJid(cleanAlt) };
  }
  const normalizedJid = jid.endsWith("@lid") ? jid.replace(/:\d+@lid$/, "@lid") : jid;
  if (normalizedJid.endsWith("@lid") && rt.sock?.signalRepository?.lidMapping) {
    try {
      const pnJid = await rt.sock.signalRepository.lidMapping.getPNForLID(normalizedJid);
      if (pnJid) {
        const cleanPn = pnJid.replace(/:\d+@s\.whatsapp\.net$/, "@s.whatsapp.net");
        return { canonicalJid: cleanPn, phone: extractPhoneFromJid(cleanPn) };
      }
    } catch {
      // ignore fallback
    }
  }
  return { canonicalJid: normalizedJid, phone: extractPhoneFromJid(normalizedJid) };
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

    // Sync live labels from device utama BEFORE emitting lead to queue/UI
    await syncLatestLabelsIncremental(rt.accountId, true);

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

    // Sync any persisted WA labels from device utama (matched by jid, canonicalJid, altJid, phone, and lid)
    const leadKeys = await resolveLeadChatKeys(rt.accountId, jid, phone);
    const allLeadKeys = Array.from(new Set([...leadKeys, canonicalJid, ...(altJid ? [altJid] : [])]));
    labelRepo.syncLabelsForLead(rt.accountId, lead.id, allLeadKeys);

    const senderType = msg.key.fromMe ? "admin" : "customer";
    const savedMsg = messageRepo.create({
      accountId: rt.accountId,
      leadId: lead.id,
      waMessageId,
      senderType,
      messageType: parsed.messageType,
      content: parsed.content,
    });

    let updatedLead = leadRepo.findById(lead.id) ?? lead;
    const labels = labelRepo.getForLead(lead.id);
    const acc = accountRepo.findById(rt.accountId);
    const skipLabeled = acc ? acc.skip_labeled_leads !== 0 : true;
    if (
      skipLabeled &&
      (labels.length > 0 || labelRepo.hasChatLabel(rt.accountId, allLeadKeys)) &&
      (updatedLead.status === "ACTIVE" || updatedLead.status === "PENDING")
    ) {
      updatedLead = leadRepo.setStatus(lead.id, "DONE") ?? updatedLead;
    }
    if (updatedLead.status !== lead.status || !lead.last_message_at) {
      recordActivity({
        category: "lead",
        action: !lead.last_message_at ? "lead.wa_incoming_new" : "lead.wa_status_change",
        actor: "wa",
        accountId: rt.accountId,
        accountName: acc?.name,
        leadId: updatedLead.id,
        phone: updatedLead.phone,
        summary: !lead.last_message_at
          ? `Kontak baru dari WhatsApp (${senderType === "admin" ? "balasan HP" : "pesan masuk"}): ${updatedLead.phone} → ${updatedLead.status}`
          : `Status ${updatedLead.phone} berubah dari ${lead.status} → ${updatedLead.status} via WhatsApp (${senderType === "admin" ? "HP utama" : "pelanggan"})`,
        before: { status: lead.status, step: lead.followup_step },
        after: { status: updatedLead.status, step: updatedLead.followup_step, labels: labels.map((l) => l.name) },
      });
    }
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

async function requestMissingAppStateKey(rt: AccountRuntime, base64Key: string): Promise<void> {
  if (!rt.sock || rt.state.status !== "connected") return;
  const meId = rt.sock.authState?.creds?.me?.id;
  if (!meId) return;

  const now = Date.now();
  const lastRequested = rt.requestedSyncKeys.get(base64Key) ?? 0;
  if (now - lastRequested < 15_000) return;
  rt.requestedSyncKeys.set(base64Key, now);

  try {
    const keyBytes = Buffer.from(base64Key, "base64");
    await rt.sock.relayMessage(
      jidNormalizedUser(meId),
      {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
          appStateSyncKeyRequest: {
            keyIds: [{ keyId: keyBytes }],
          },
        },
      },
      {
        additionalAttributes: {
          category: "peer",
          push_priority: "high_force",
        },
        additionalNodes: [
          {
            tag: "meta",
            attrs: { appdata: "default" },
          },
        ],
      }
    );
    logger.info(
      { accountId: rt.accountId, keyId: base64Key },
      "Requested missing app-state sync key from primary device"
    );
  } catch (err) {
    logger.debug({ err, accountId: rt.accountId, keyId: base64Key }, "Failed to request app-state key");
  }
}

function createBaileysLogger(rt: AccountRuntime, base = pino({ level: "warn" })): pino.Logger {
  const inspectLogArgs = (args: unknown[]) => {
    for (const arg of args) {
      const text =
        typeof arg === "string"
          ? arg
          : arg && typeof arg === "object"
            ? JSON.stringify(arg)
            : "";
      if (!text) continue;
      const matches = text.matchAll(/failed to find key \\?"([A-Za-z0-9+/=]+)\\?"/g);
      for (const m of matches) {
        if (m[1]) {
          void requestMissingAppStateKey(rt, m[1]);
        }
      }
    }
  };

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "warn" || prop === "error") {
        return (...args: unknown[]) => {
          inspectLogArgs(args);
          return (target[prop] as (...a: unknown[]) => void).apply(target, args);
        };
      }
      if (prop === "child") {
        return (bindings: pino.Bindings, options?: pino.ChildLoggerOptions) => {
          return createBaileysLogger(rt, target.child(bindings, options));
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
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
  if (process.env.DISABLE_AUTO_WA_CONNECT === "1") return;
  if (!accountRepo.findById(accountId)) return;

  const rt = getOrCreateRuntime(accountId);
  if (rt.isStarting) return;
  if (rt.sock && rt.state.status !== "disconnected") return;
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
    if (!accountRepo.findById(accountId) || !runtimes.has(accountId)) return;

    const socket = makeWASocket({
      version,
      auth: authState,
      browser: Browsers.appropriate("Chrome"),
      logger: createBaileysLogger(rt),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: true,
      appStateMacVerification: {
        patch: false,
        snapshot: true,
      },
    });

    rt.sock = socket;
    socket.ev.on("creds.update", (credsPatch) => {
      if (rt.sock !== socket) return;
      if (!fs.existsSync(authDir)) {
        fs.mkdirSync(authDir, { recursive: true });
      }
      void saveCreds().catch((err) => {
        logger.debug({ err, accountId }, "saveCreds skipped");
      });
      if (
        (credsPatch.myAppStateKeyId || credsPatch.accountSyncCounter) &&
        rt.state.status === "connected" &&
        !rt.hasSyncedLabelsSinceConnect
      ) {
        rt.lastSyncFailureMs = 0;
        logger.info({ accountId }, "App state sync key / counter updated — syncing WA labels");
        void syncLatestLabelsIncremental(accountId, true).catch((err) => {
          logger.debug({ err, accountId }, "Post-creds label sync failed");
        });
      }
    });

    socket.ev.on("messaging-history.set", () => {
      if (rt.sock !== socket) return;
      if (rt.state.status === "connected" && !rt.hasSyncedLabelsSinceConnect) {
        rt.lastSyncFailureMs = 0;
        void syncLatestLabelsIncremental(accountId, true).catch((err) => {
          logger.debug({ err, accountId }, "Post-history label sync failed");
        });
      }
    });

    socket.ev.on("connection.update", (update) => {
      if (rt.sock !== socket) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        rt.state.status = "qr";
        rt.state.qr = qr;
        emitState(rt);
      }

      if (connection === "open") {
        rt.reconnectAttempts = 0;
        rt.consecutive405Count = 0;
        rt.hasSyncedLabelsSinceConnect = false;
        rt.lastSyncFailureMs = 0;
        rt.rateLimitUntilMs = 0;
        rt.state.labelsWarning = null;
        rt.connectedAtMs = Date.now();
        rt.state.status = "connected";
        rt.state.qr = null;
        rt.state.pairingCode = null;
        rt.state.phone = socket.user?.id ? extractPhoneFromJid(socket.user.id) : null;
        rt.state.name = socket.user?.name ?? null;
        emitState(rt);
        // Move any previously ACTIVE leads to PENDING until live label verification completes
        const movedToPending = leadRepo.markActiveLeadsPendingForAccount(accountId);
        if (movedToPending > 0) {
          io.emit("labels:updated", {
            accountId,
            labels: labelRepo.listActiveByAccount(accountId),
          });
        }
        logger.info(
          { accountId, phone: rt.state.phone, name: rt.state.name, movedToPending },
          "WhatsApp connected"
        );
        const connAcc = accountRepo.findById(accountId);
        recordActivity({
          category: "wa",
          action: "wa.connected",
          actor: "wa",
          accountId,
          accountName: connAcc?.name,
          phone: rt.state.phone ?? undefined,
          summary: `WhatsApp "${connAcc?.name ?? accountId}" terhubung (${rt.state.phone ?? "-"})`,
          meta: { movedToPending },
        });
        // Always sync latest labels from main device on connect before allowing follow-ups
        void syncLatestLabelsIncremental(accountId, true).catch((err) => {
          logger.debug({ err, accountId }, "Initial label sync failed");
        });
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

        rt.sock = null;
        rt.state.status = "disconnected";
        rt.connectedAtMs = 0;
        rt.hasSyncedLabelsSinceConnect = false;
        rt.lastSyncFailureMs = 0;
        rt.rateLimitUntilMs = 0;
        rt.state.labelsWarning = null;
        rt.state.pairingCode = null;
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

    socket.ev.on("lid-mapping.update", ({ lid, pn }) => {
      if (rt.sock !== socket) return;
      const cleanLid = lid.replace(/:\d+@lid$/, "@lid");
      const cleanPn = pn.replace(/:\d+@s\.whatsapp\.net$/, "@s.whatsapp.net");
      const cleanPhone = extractPhoneFromJid(cleanPn);
      const keys = Array.from(
        new Set([lid, cleanLid, pn, cleanPn, cleanPhone].map((k) => k.trim()).filter(Boolean))
      );
      const lead = leadRepo.findByAccountAndAnyKey(rt.accountId, keys);
      if (!lead) return;

      labelRepo.syncLabelsForLead(rt.accountId, lead.id, keys);
      const labels = labelRepo.getForLead(lead.id);
      const acc = accountRepo.findById(rt.accountId);
      const skipLabeled = acc ? acc.skip_labeled_leads !== 0 : true;
      let updatedLead = lead;
      if (
        skipLabeled &&
        labels.length > 0 &&
        (lead.status === "ACTIVE" || lead.status === "PENDING")
      ) {
        updatedLead = leadRepo.setStatus(lead.id, "DONE") ?? lead;
      }
      if (labels.length > 0 || updatedLead.status !== lead.status) {
        io.emit("lead:updated", { accountId: rt.accountId, lead: { ...updatedLead, labels } });
        if (updatedLead.status !== lead.status) {
          recordActivity({
            category: "label",
            action: "lead.lid_mapping_done",
            actor: "wa",
            accountId: rt.accountId,
            accountName: acc?.name,
            leadId: updatedLead.id,
            phone: updatedLead.phone,
            summary: `LID mapping terdeteksi: ${updatedLead.phone} dipindah ${lead.status} → ${updatedLead.status}`,
            before: { status: lead.status },
            after: { status: updatedLead.status, labels: labels.map((l) => l.name) },
          });
        }
      }
    });

    socket.ev.on("labels.edit", (label) => {
      const prevLabel = labelRepo
        .listActiveByAccount(rt.accountId)
        .find((l) => l.id === label.id);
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
      const changed =
        !prevLabel ||
        prevLabel.name !== label.name ||
        prevLabel.color !== (label.color ?? 0) ||
        Boolean(label.deleted);
      if (!rt.pendingSnapshotBuffer && changed) {
        const lblAcc = accountRepo.findById(rt.accountId);
        recordActivity({
          category: "label",
          action: label.deleted ? "label.deleted" : "label.synced",
          actor: "wa",
          accountId: rt.accountId,
          accountName: lblAcc?.name,
          summary: `Label WA "${label.name}" (${label.id}) ${label.deleted ? "dihapus" : "disinkronkan"}`,
        });
      }
    });

    socket.ev.on("labels.association", ({ association, type }) => {
      if (association.type !== "label_jid" && association.type !== "label_message") return;
      rt.associationEventsCounter += 1;
      const snapshotBuffer = rt.pendingSnapshotBuffer;
      const isAttach = type === "add";

      const task = (async () => {
        const chatId = association.chatId;
        const { canonicalJid, phone } = await resolveCanonicalJidAndPhone(rt, chatId);
        let lidJid: string | null = null;
        if (canonicalJid.endsWith("@s.whatsapp.net") && rt.sock?.signalRepository?.lidMapping?.getLIDForPN) {
          try {
            lidJid = (await rt.sock.signalRepository.lidMapping.getLIDForPN(canonicalJid)) ?? null;
          } catch {
            // ignore
          }
        }
        const chatKeys = Array.from(
          new Set(
            [chatId, canonicalJid, phone, lidJid ?? "", lidJid ? lidJid.replace(/:\d+@lid$/, "@lid") : ""]
              .map((k) => k.trim())
              .filter(Boolean)
          )
        );

        // If atomic snapshot sync is in progress, buffer additions until resyncAppState completes
        if (snapshotBuffer && isAttach) {
          snapshotBuffer.push({
            chatKeys,
            labelId: association.labelId,
          });
          return;
        }

        // Persist label association permanently in SQLite so it survives restarts
        labelRepo.setChatLabel(
          rt.accountId,
          chatKeys,
          association.labelId,
          isAttach
        );
        logger.info(
          { accountId: rt.accountId, chatId, phone, labelId: association.labelId, type },
          "WA label association synced"
        );

        const lead = leadRepo.findByAccountAndAnyKey(rt.accountId, chatKeys);

        if (!lead) return;

        const prevLabels = labelRepo.getForLead(lead.id);
        const hadLabelBefore = prevLabels.some((l) => l.id === association.labelId);

        if (isAttach) {
          labelRepo.attachToLead(rt.accountId, lead.id, association.labelId);
        } else {
          labelRepo.detachFromLead(lead.id, association.labelId);
        }

        const acc = accountRepo.findById(rt.accountId);
        const skipLabeled = acc ? acc.skip_labeled_leads !== 0 : true;
        const labels = labelRepo.getForLead(lead.id);
        let updatedLead = lead;
        if (
          skipLabeled &&
          labels.length > 0 &&
          (lead.status === "ACTIVE" || lead.status === "PENDING")
        ) {
          updatedLead = leadRepo.setStatus(lead.id, "DONE") ?? lead;
        }
        io.emit("lead:updated", { accountId: rt.accountId, lead: { ...updatedLead, labels } });

        const labelChanged = isAttach ? !hadLabelBefore : hadLabelBefore;
        const statusChanged = updatedLead.status !== lead.status;
        if (labelChanged || statusChanged) {
          const targetLabelName =
            labels.find((l) => l.id === association.labelId)?.name ??
            prevLabels.find((l) => l.id === association.labelId)?.name ??
            association.labelId;
          recordActivity({
            category: "label",
            action: isAttach ? "label.attach" : "label.detach",
            actor: "wa",
            accountId: rt.accountId,
            accountName: acc?.name,
            leadId: lead.id,
            phone: lead.phone,
            summary: `${isAttach ? `Label "${targetLabelName}" dipasang` : `Label "${targetLabelName}" dilepas`} pada ${lead.phone}${statusChanged ? ` (${lead.status} → ${updatedLead.status})` : ""}`,
            before: { status: lead.status, labels: prevLabels.map((l) => l.name) },
            after: { status: updatedLead.status, labels: labels.map((l) => l.name) },
            meta: { associationType: association.type, labelId: association.labelId, chatId },
          });
        }
      })().finally(() => {
        rt.pendingAssociationTasks.delete(task);
      });

      rt.pendingAssociationTasks.add(task);
    });
  } catch (err) {
    logger.error({ err, accountId }, "Failed to start WhatsApp socket");
    rt.state.status = "disconnected";
    emitState(rt);
  } finally {
    rt.isStarting = false;
  }
}

export function isAccountLabelsReady(accountId: number): boolean {
  return getOrCreateRuntime(accountId).hasSyncedLabelsSinceConnect;
}

export function normalizePairingPhone(raw: string): string {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("0")) {
    digits = `62${digits.slice(1)}`;
  }
  return digits;
}

export async function requestWhatsAppPairingCode(
  accountId: number,
  rawPhone: string,
  io: SocketIOServer
): Promise<{ pairingCode: string; phone: string }> {
  if (!accountRepo.findById(accountId)) {
    throw new Error("Akun tidak ditemukan");
  }

  const phone = normalizePairingPhone(rawPhone);
  if (phone.length < 10 || phone.length > 15) {
    throw new Error("Nomor WhatsApp tidak valid (contoh: 081234567890 atau 6281234567890)");
  }

  const rt = getOrCreateRuntime(accountId);
  if (rt.state.status === "connected") {
    throw new Error("WhatsApp nomor ini sudah terhubung");
  }

  if (rt.sock?.authState?.creds?.registered) {
    await resetWhatsAppSession(accountId, io);
  } else if (!rt.sock || rt.state.status === "disconnected") {
    await startWhatsAppForAccount(accountId, io);
  }

  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const status = getWaState(accountId).status;
    if (status === "connected") {
      throw new Error("WhatsApp nomor ini sudah terhubung");
    }
    if (rt.sock && status === "qr") {
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  if (!rt.sock || getWaState(accountId).status !== "qr") {
    throw new Error("Koneksi WhatsApp belum siap. Coba klik Reset Sesi lalu minta kode lagi.");
  }

  const code = await rt.sock.requestPairingCode(phone);
  rt.state.pairingCode = code;
  emitState(rt);
  logger.info({ accountId, phone }, "WhatsApp pairing code requested");
  return { pairingCode: code, phone };
}

export function getWaConnectedAt(accountId: number): number {
  return getOrCreateRuntime(accountId).connectedAtMs;
}

export function __configureRuntimeForTest(
  accountId: number,
  patch: Partial<Pick<AccountRuntime, "sock" | "authKeys" | "connectedAtMs" | "hasSyncedLabelsSinceConnect">> & {
    status?: WaStateSnapshot["status"];
  }
): void {
  const rt = getOrCreateRuntime(accountId);
  if (patch.sock !== undefined) rt.sock = patch.sock;
  if (patch.authKeys !== undefined) rt.authKeys = patch.authKeys;
  if (patch.connectedAtMs !== undefined) rt.connectedAtMs = patch.connectedAtMs;
  if (patch.hasSyncedLabelsSinceConnect !== undefined) {
    rt.hasSyncedLabelsSinceConnect = patch.hasSyncedLabelsSinceConnect;
  }
  if (patch.status !== undefined) rt.state.status = patch.status;
}

export async function resolveLeadChatKeys(
  accountId: number,
  jid: string,
  phone?: string
): Promise<string[]> {
  const rt = getOrCreateRuntime(accountId);
  const { canonicalJid, phone: resolvedPhone } = await resolveCanonicalJidAndPhone(rt, jid);
  let lidJid: string | null = null;
  const pnCandidate = canonicalJid.endsWith("@s.whatsapp.net")
    ? canonicalJid
    : resolvedPhone.length >= 7
      ? `${resolvedPhone}@s.whatsapp.net`
      : null;
  if (pnCandidate && rt.sock?.signalRepository?.lidMapping?.getLIDForPN) {
    try {
      lidJid = (await rt.sock.signalRepository.lidMapping.getLIDForPN(pnCandidate)) ?? null;
    } catch {
      // ignore
    }
  }
  return Array.from(
    new Set(
      [
        jid,
        canonicalJid,
        resolvedPhone,
        phone ?? "",
        lidJid ?? "",
        lidJid ? lidJid.replace(/:\d+@lid$/, "@lid") : "",
      ]
        .map((k) => k.trim())
        .filter(Boolean)
    )
  );
}

function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { output?: { statusCode?: number }; data?: number; message?: string };
  if (e.output?.statusCode === 429 || e.data === 429) return true;
  const msg = typeof e.message === "string" ? e.message : String(err);
  return /rate[-_\s]*overlimit|too many requests|429/i.test(msg);
}

export async function syncLatestLabelsIncremental(
  accountId: number,
  force = false
): Promise<boolean> {
  const rt = getOrCreateRuntime(accountId);
  if (!rt.sock || rt.state.status !== "connected") return false;

  if (!rt.sock.authState?.creds?.myAppStateKeyId) {
    logger.debug({ accountId }, "Waiting for myAppStateKeyId before syncing WA labels");
    rt.state.labelsWarning =
      "Menunggu kunci sinkronisasi label dari HP utama. Pastikan WhatsApp di HP utama aktif.";
    emitState(rt);
    return false;
  }

  if (rt.rateLimitUntilMs > Date.now()) {
    return false;
  }

  if (rt.incrementalSyncPromise) {
    const res = await rt.incrementalSyncPromise;
    if (!force || !res) return res;
  }
  if (!rt.hasSyncedLabelsSinceConnect && rt.lastSyncFailureMs > 0 && Date.now() - rt.lastSyncFailureMs < 25_000) {
    return false;
  }
  if (!force && rt.hasSyncedLabelsSinceConnect && Date.now() - rt.lastIncrementalSyncMs < 15_000) {
    return true;
  }

  rt.incrementalSyncPromise = (async () => {
    const existingVersion = rt.authKeys
      ? (await rt.authKeys.get("app-state-sync-version", ["regular"]))?.regular
      : null;
    const needsFullSnapshot = !existingVersion;
    const assocBefore = rt.associationEventsCounter;
    const buffer: Array<{ chatKeys: string[]; labelId: string }> = [];
    if (needsFullSnapshot) {
      rt.pendingSnapshotBuffer = buffer;
    }

    try {
      const timeoutMs = needsFullSnapshot ? 20_000 : 12_000;
      let syncTimer: ReturnType<typeof setTimeout> | null = null;
      const timedOut = await Promise.race([
        rt.sock!.resyncAppState(["regular"], needsFullSnapshot).then(() => false),
        new Promise<boolean>((resolve) => {
          syncTimer = setTimeout(() => resolve(true), timeoutMs);
        }),
      ]).finally(() => {
        if (syncTimer) clearTimeout(syncTimer);
      });

      if (timedOut) {
        logger.warn({ accountId, needsFullSnapshot }, "Live label sync timed out");
        return false;
      }

      // Wait for all in-flight labels.association handlers to finish resolving JIDs before swapping/syncing DB
      if (rt.pendingAssociationTasks.size > 0) {
        await Promise.allSettled(Array.from(rt.pendingAssociationTasks));
      }

      if (needsFullSnapshot) {
        // Verify Baileys actually decoded 'regular' app-state instead of parking it in blockedCollections
        if (rt.authKeys && buffer.length === 0) {
          const versionCheck = await rt.authKeys.get("app-state-sync-version", ["regular"]);
          if (!versionCheck?.regular) {
            rt.lastSyncFailureMs = Date.now();
            rt.state.labelsWarning =
              "Kunci label WhatsApp dari HP utama belum lengkap/terblokir, sehingga kontak ditahan di Pending agar tidak bocor. Buka WhatsApp di HP utama atau klik Putuskan lalu scan ulang QR.";
            emitState(rt);
            logger.warn(
              { accountId },
              "WA 'regular' app-state collection did not produce a sync version (key missing/blocked) — keeping leads pending"
            );
            return false;
          }
        }

        // Atomically replace account label associations only after initial full snapshot succeeds
        rt.pendingSnapshotBuffer = null;
        labelRepo.clearAccountAssociations(accountId);
        for (const item of buffer) {
          labelRepo.setChatLabel(accountId, item.chatKeys, item.labelId, true);
        }
      }

      const hasNewAssociations = rt.associationEventsCounter !== assocBefore;
      if (needsFullSnapshot || hasNewAssociations || !rt.hasSyncedLabelsSinceConnect) {
        const acc = accountRepo.findById(accountId);
        const skipLabeled = acc ? acc.skip_labeled_leads !== 0 : true;
        const existingLeads = leadRepo.listByAccount(accountId);
        for (const lead of existingLeads) {
          const prevLabelKey = (lead.labels ?? [])
            .map((l) => l.id)
            .sort()
            .join(",");
          const chatKeys = await resolveLeadChatKeys(accountId, lead.jid, lead.phone);
          labelRepo.syncLabelsForLead(accountId, lead.id, chatKeys);
          const labels = labelRepo.getForLead(lead.id);
          const nextLabelKey = labels
            .map((l) => l.id)
            .sort()
            .join(",");
          let updatedLead = lead;
          let statusChanged = false;
          if (
            skipLabeled &&
            labels.length > 0 &&
            (lead.status === "ACTIVE" || lead.status === "PENDING")
          ) {
            updatedLead = leadRepo.setStatus(lead.id, "DONE") ?? lead;
            statusChanged = updatedLead.status !== lead.status;
          }
          if (ioRef && (prevLabelKey !== nextLabelKey || statusChanged)) {
            ioRef.emit("lead:updated", { accountId, lead: { ...updatedLead, labels } });
          }
        }
      }
      rt.lastIncrementalSyncMs = Date.now();
      rt.lastSyncFailureMs = 0;
      rt.rateLimitUntilMs = 0;
      rt.hasSyncedLabelsSinceConnect = true;
      if (rt.state.labelsWarning) {
        rt.state.labelsWarning = null;
        emitState(rt);
      }
      return true;
    } catch (err) {
      if (isRateLimitError(err)) {
        rt.rateLimitUntilMs = Date.now() + 60_000;
        rt.state.labelsWarning =
          "WhatsApp membatasi sementara sinkronisasi label (rate limit). Akan dicoba otomatis dalam 1 menit.";
        emitState(rt);
        logger.warn({ accountId }, "WA app-state rate-overlimit; backing off 60s");
      } else {
        logger.debug({ err, accountId }, "Live label sync failed");
      }
      return false;
    } finally {
      rt.pendingSnapshotBuffer = null;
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
  if (rt.rateLimitUntilMs > Date.now()) {
    throw new Error(
      "WhatsApp sedang membatasi permintaan sinkronisasi (rate limit). Tunggu ±1 menit lalu coba lagi."
    );
  }
  if (Date.now() - rt.lastManualSyncMs < 20_000) {
    throw new Error("Tunggu ±20 detik sebelum sinkronisasi manual ulang.");
  }
  if (rt.incrementalSyncPromise) {
    await rt.incrementalSyncPromise;
  }

  const buffer: Array<{ chatKeys: string[]; labelId: string }> = [];
  rt.pendingSnapshotBuffer = buffer;
  try {
    if (rt.authKeys) {
      await rt.authKeys.set({
        "app-state-sync-version": { regular: null },
      });
    }

    await rt.sock.resyncAppState(["regular"], true);

    if (rt.pendingAssociationTasks.size > 0) {
      await Promise.allSettled(Array.from(rt.pendingAssociationTasks));
    }

    if (rt.authKeys && buffer.length === 0) {
      const versionCheck = await rt.authKeys.get("app-state-sync-version", ["regular"]);
      if (!versionCheck?.regular) {
        throw new Error(
          "Sinkronisasi snapshot label WA gagal/terblokir oleh kunci perangkat utama. Label lama tetap dipertahankan."
        );
      }
    }

    rt.pendingSnapshotBuffer = null;
    if (buffer.length > 0) {
      labelRepo.clearAccountAssociations(accountId);
      for (const item of buffer) {
        labelRepo.setChatLabel(accountId, item.chatKeys, item.labelId, true);
      }
    }
    logger.info(
      { accountId, bufferedAssociations: buffer.length },
      "Manual WA label snapshot decoded"
    );

    // Sync all existing leads (including DONE/Selesai) against wa_chat_labels
    const acc = accountRepo.findById(accountId);
    const skipLabeled = acc ? acc.skip_labeled_leads !== 0 : true;
    const existingLeads = leadRepo.listByAccount(accountId);
    for (const lead of existingLeads) {
      const chatKeys = await resolveLeadChatKeys(accountId, lead.jid, lead.phone);
      labelRepo.syncLabelsForLead(accountId, lead.id, chatKeys);
      const labels = labelRepo.getForLead(lead.id);
      let updatedLead = lead;
      if (
        skipLabeled &&
        labels.length > 0 &&
        (lead.status === "ACTIVE" || lead.status === "PENDING")
      ) {
        updatedLead = leadRepo.setStatus(lead.id, "DONE") ?? lead;
      }
      if (ioRef) {
        ioRef.emit("lead:updated", { accountId, lead: { ...updatedLead, labels } });
      }
    }
    rt.lastManualSyncMs = Date.now();
    rt.lastIncrementalSyncMs = Date.now();
    rt.hasSyncedLabelsSinceConnect = true;
  } catch (err) {
    if (isRateLimitError(err)) {
      rt.rateLimitUntilMs = Date.now() + 60_000;
      throw new Error(
        "WhatsApp membatasi sementara sinkronisasi label (rate limit). Tunggu ±1 menit lalu coba lagi."
      );
    }
    throw err;
  } finally {
    rt.pendingSnapshotBuffer = null;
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
  const sock = rt.sock;
  rt.sock = null;
  if (sock) {
    try {
      await sock.logout();
    } catch {
      sock.end?.(undefined);
    }
  }
  rt.connectedAtMs = 0;
  rt.hasSyncedLabelsSinceConnect = false;
  rt.lastSyncFailureMs = 0;
  rt.rateLimitUntilMs = 0;
  rt.requestedSyncKeys.clear();
  rt.state.status = "disconnected";
  rt.state.qr = null;
  rt.state.pairingCode = null;
  rt.state.labelsWarning = null;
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
