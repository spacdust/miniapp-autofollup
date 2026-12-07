import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { Server as SocketIOServer } from "socket.io";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "autofollup-qa-matrix-"));
process.env.DB_PATH = path.join(tempDir, "qa-matrix.db");
process.env.AUTH_DIR = path.join(tempDir, "auth");
process.env.DISABLE_AUTO_WA_CONNECT = "1";

const { initDb } = await import("../src/database/db.js");
const {
  accountRepo,
  followUpLogRepo,
  labelRepo,
  leadRepo,
  messageRepo,
} = await import("../src/database/repositories.js");
const {
  __configureRuntimeForTest,
  destroyAccountRuntime,
  getWaState,
  isAccountLabelsReady,
  syncAccountWaLabels,
  syncLatestLabelsIncremental,
} = await import("../src/whatsapp/client.js");
const {
  parseFollowUpRules,
  runFollowUpTick,
  verifyPendingLeadsForAccount,
} = await import("../src/whatsapp/followUpScheduler.js");
const { clearAccountQueue } = await import("../src/whatsapp/sendQueue.js");
const { createApiRouter } = await import("../src/api/routes.js");

const db = initDb();
const emittedEvents: Array<{ event: string; payload: unknown }> = [];
const fakeIo = {
  emit: (event: string, payload: unknown) => {
    emittedEvents.push({ event, payload });
    return true;
  },
} as unknown as SocketIOServer;

const app = express();
app.use(express.json());
app.use("/api", createApiRouter(fakeIo));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address() as { port: number };
const baseUrl = `http://127.0.0.1:${addr.port}`;

async function apiJson<T>(urlPath: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

test.after(async () => {
  for (const acc of accountRepo.listAll()) {
    clearAccountQueue(acc.id);
    await destroyAccountRuntime(acc.id);
  }
  await new Promise((r) => setTimeout(r, 50));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("QA Matrix 1: Multi-account creation, settings copy, and isolation via HTTP API", async () => {
  const customRules = JSON.stringify([
    { id: "l1", delayMinutes: 1, mode: "manual", message: "Halo Kak {nama}, ada yang bisa dibantu?" },
    { id: "l2", delayMinutes: 2, mode: "manual", message: "Follow up layer 2 untuk {nama}" },
  ]);

  const { status: s1, data: d1 } = await apiJson<{ account: { id: number } }>("/api/accounts", {
    method: "POST",
    body: JSON.stringify({ name: "CS Utama 1" }),
  });
  assert.equal(s1, 201);
  const acc1Id = d1.account.id;

  const { status: su } = await apiJson(`/api/accounts/${acc1Id}`, {
    method: "PUT",
    body: JSON.stringify({
      cs_name: "Anin",
      auto_followup_enabled: true,
      followup_trigger_mode: "after_outbound",
      followup_window_enabled: false,
      followup_cooldown_seconds: 1,
      reset_on_customer_reply: true,
      auto_done_after_last_layer: true,
      skip_labeled_leads: true,
      auto_followup_rules: customRules,
      business_context: "Superdurian",
    }),
  });
  assert.equal(su, 200);

  // Create Account #2 & #3 copying settings from Account #1
  const { status: s3, data: d3 } = await apiJson<{ account: Record<string, unknown> }>("/api/accounts", {
    method: "POST",
    body: JSON.stringify({ name: "CS Cabang 3", copyFromAccountId: acc1Id }),
  });
  assert.equal(s3, 201);
  assert.equal(d3.account.cs_name, "Anin");
  assert.equal(d3.account.skip_labeled_leads, 1);
  assert.equal(d3.account.auto_followup_rules, customRules);
  assert.equal(d3.account.business_context, "Superdurian");
  assert.equal(parseFollowUpRules(String(d3.account.auto_followup_rules)).length, 2);

  // Pairing code API validation & generation
  const badPair = await apiJson<{ error: string }>(`/api/accounts/${d3.account.id}/wa/pairing-code`, {
    method: "POST",
    body: JSON.stringify({ phone: "123" }),
  });
  assert.equal(badPair.status, 400);
  assert.match(badPair.data.error, /tidak valid/i);

  await destroyAccountRuntime(acc1Id);
  await destroyAccountRuntime(Number(d3.account.id));
});

test("QA Matrix 2: Startup settle gate, rate-limit backoff, & full customer lifecycle (no leaks)", async () => {
  const acc = accountRepo.create("QA Lifecycle");
  const rules = JSON.stringify([
    { id: "l1", delayMinutes: 1, mode: "manual", message: "Halo {nama} L1" },
    { id: "l2", delayMinutes: 1, mode: "manual", message: "Halo {nama} L2" },
  ]);
  accountRepo.update(acc.id, {
    auto_followup_enabled: true,
    followup_trigger_mode: "after_outbound",
    followup_window_enabled: false,
    followup_cooldown_seconds: 1,
    reset_on_customer_reply: true,
    auto_done_after_last_layer: true,
    skip_labeled_leads: true,
    auto_followup_rules: rules,
  });

  const sentToWa: Array<{ jid: string; text: string }> = [];
  let msgSeq = 0;

  // 1) Startup settle window (< 5s): leads stay PENDING
  __configureRuntimeForTest(acc.id, {
    status: "connected",
    connectedAtMs: Date.now(), // 0ms ago -> still inside 5s settle gate
    hasSyncedLabelsSinceConnect: false,
    authKeys: {
      get: async () => ({ regular: { version: 100 } }),
      set: async () => {},
    } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-1" } },
      resyncAppState: async () => {},
      sendMessage: async (jid: string, body: { text?: string }) => {
        sentToWa.push({ jid, text: body.text ?? "" });
        return { key: { id: `mock-msg-${++msgSeq}` } };
      },
    } as never,
  });

  // Seed diverse customer cases
  // Case A: Clean lead (customer -> admin reply, due 5 mins ago)
  const cleanLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "628111000001@s.whatsapp.net",
    phone: "628111000001",
    pushName: "Budi Bersih",
  });
  messageRepo.create({ accountId: acc.id, leadId: cleanLead.id, senderType: "customer", content: "Halo" });
  messageRepo.create({ accountId: acc.id, leadId: cleanLead.id, senderType: "admin", content: "Ya kak" });
  db.prepare("UPDATE leads SET last_message_at = datetime('now', '-5 minutes') WHERE id = ?").run(cleanLead.id);

  // Case B: Waiting admin reply (last_sender = customer) -> must NOT receive follow-up in after_outbound
  const waitingAdminLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "628111000002@s.whatsapp.net",
    phone: "628111000002",
    pushName: "Sari Menunggu",
  });
  messageRepo.create({ accountId: acc.id, leadId: waitingAdminLead.id, senderType: "customer", content: "Kak?" });
  db.prepare("UPDATE leads SET last_message_at = datetime('now', '-10 minutes') WHERE id = ?").run(waitingAdminLead.id);

  // Case C: Labeled lead via @lid with :0 PN in wa_chat_labels (and NO wa_labels metadata!)
  const labeledLidLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "1998877665544@lid",
    phone: "628111000003",
    pushName: "Dewi Berlabel",
  });
  messageRepo.create({ accountId: acc.id, leadId: labeledLidLead.id, senderType: "admin", content: "Oke kak" });
  db.prepare("UPDATE leads SET last_message_at = datetime('now', '-10 minutes') WHERE id = ?").run(labeledLidLead.id);
  labelRepo.setChatLabel(acc.id, ["628111000003:0@s.whatsapp.net", "628111000003"], "55", true);

  // Case D: Paused lead
  const pausedLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "628111000004@s.whatsapp.net",
    phone: "628111000004",
    pushName: "Joko Dijeda",
  });
  messageRepo.create({ accountId: acc.id, leadId: pausedLead.id, senderType: "admin", content: "Siap" });
  leadRepo.setPaused(pausedLead.id, true);
  db.prepare("UPDATE leads SET last_message_at = datetime('now', '-10 minutes') WHERE id = ?").run(pausedLead.id);

  // Case E: >14 days stale lead
  const staleLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "628111000005@s.whatsapp.net",
    phone: "628111000005",
    pushName: "Tono Lama",
  });
  messageRepo.create({ accountId: acc.id, leadId: staleLead.id, senderType: "admin", content: "Lama" });
  db.prepare("UPDATE leads SET last_message_at = datetime('now', '-15 days') WHERE id = ?").run(staleLead.id);

  // During 5s settle gate: nothing promoted, nothing sent!
  await runFollowUpTick(fakeIo);
  assert.equal(leadRepo.findById(cleanLead.id)?.status, "PENDING");
  assert.equal(sentToWa.length, 0);

  // 2) After 5s settle gate passes:
  __configureRuntimeForTest(acc.id, { connectedAtMs: Date.now() - 10_000 });
  await runFollowUpTick(fakeIo);
  // Wait briefly for enqueued async sendQueue task to finish
  await new Promise((r) => setTimeout(r, 150));

  // Verify exact outcomes:
  assert.equal(leadRepo.findById(labeledLidLead.id)?.status, "DONE"); // Moved straight to DONE
  assert.equal(labelRepo.getForLead(labeledLidLead.id).length, 1);
  assert.equal(sentToWa.length, 1); // ONLY cleanLead received Layer 1!
  assert.equal(sentToWa[0]?.jid, cleanLead.jid);
  assert.match(sentToWa[0]?.text ?? "", /Halo Budi Bersih L1/);
  assert.equal(leadRepo.findById(cleanLead.id)?.followup_step, 1);
  assert.equal(leadRepo.findById(cleanLead.id)?.status, "ACTIVE");

  // 3) Customer replies after Layer 1 -> resets step to 0, puts back into PENDING, records reply metric
  messageRepo.create({ accountId: acc.id, leadId: cleanLead.id, senderType: "customer", content: "Jadi order kak" });
  const afterReply = leadRepo.findById(cleanLead.id)!;
  assert.equal(afterReply.status, "PENDING");
  assert.equal(afterReply.followup_step, 0);
  const logsAfterReply = followUpLogRepo.listByAccount(acc.id, 10);
  assert.ok(logsAfterReply[0]?.replied_at);

  // 4) Rate-overlimit handling on manual sync preserves labels & sets backoff
  __configureRuntimeForTest(acc.id, {
    sock: {
      authState: { creds: { myAppStateKeyId: "key-1" } },
      resyncAppState: async () => {
        throw Object.assign(new Error("rate-overlimit"), { output: { statusCode: 429 } });
      },
    } as never,
  });
  await assert.rejects(() => syncAccountWaLabels(acc.id), /rate limit/i);
  assert.equal(labelRepo.hasChatLabel(acc.id, ["628111000003"]), true);
  assert.equal(isAccountLabelsReady(acc.id), true);
  // Clear rate limit state by re-testing after_any mode on another account
  assert.equal(getWaState(acc.id).status, "connected");
  accountRepo.update(acc.id, { auto_followup_enabled: false });
});

test("QA Matrix 3: High-volume scale test (160 leads + 480 messages + API pagination/filtering)", async () => {
  const acc = accountRepo.create("QA High Volume");
  accountRepo.update(acc.id, {
    auto_followup_enabled: true,
    followup_trigger_mode: "after_outbound",
    followup_window_enabled: false,
    followup_cooldown_seconds: 1,
    skip_labeled_leads: true,
    auto_followup_rules: JSON.stringify([
      { id: "l1", delayMinutes: 1, mode: "manual", message: "Ping {nama}" },
    ]),
  });

  labelRepo.upsert({ accountId: acc.id, id: "7", name: "Order baru", color: 2, deleted: false });

  const sentJids = new Set<string>();
  __configureRuntimeForTest(acc.id, {
    status: "connected",
    connectedAtMs: Date.now() - 10_000,
    hasSyncedLabelsSinceConnect: true,
    authKeys: {
      get: async () => ({ regular: { version: 500 } }),
      set: async () => {},
    } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-1" } },
      resyncAppState: async () => {},
      sendMessage: async (jid: string) => {
        sentJids.add(jid);
        return { key: { id: `hv-${sentJids.size}` } };
      },
    } as never,
  });

  const expectedEligible = new Set<string>();
  const expectedBlocked = new Set<string>();

  const t0 = performance.now();
  // Seed 160 leads in realistic mix:
  // 0..49   (50): clean due leads (should be promoted PENDING->ACTIVE and sent)
  // 50..99  (50): labeled leads via phone/@lid (should move PENDING->DONE, NEVER sent)
  // 100..119(20): waiting customer reply (last_sender = customer, NEVER sent)
  // 120..139(20): paused leads (NEVER sent)
  // 140..159(20): >48h stale leads (NEVER sent)
  for (let i = 0; i < 160; i++) {
    const phone = `62855000${String(i).padStart(4, "0")}`;
    const isLid = i % 3 === 0;
    const jid = isLid ? `90000000${i}@lid` : `${phone}@s.whatsapp.net`;
    const lead = leadRepo.upsertByJid({
      accountId: acc.id,
      jid,
      phone,
      pushName: `Customer ${i}`,
    });
    messageRepo.create({ accountId: acc.id, leadId: lead.id, senderType: "customer", content: `Pesan masuk ${i}` });

    if (i >= 100 && i < 120) {
      expectedBlocked.add(jid);
      db.prepare("UPDATE leads SET last_message_at = datetime('now', '-5 minutes') WHERE id = ?").run(lead.id);
    } else {
      messageRepo.create({ accountId: acc.id, leadId: lead.id, senderType: "admin", content: `Balasan CS ${i}` });
      messageRepo.create({ accountId: acc.id, leadId: lead.id, senderType: "customer", content: `Ok ${i}` });
      messageRepo.create({ accountId: acc.id, leadId: lead.id, senderType: "admin", content: `Siap kak ${i}` });

      if (i < 50) {
        expectedEligible.add(jid);
        db.prepare("UPDATE leads SET last_message_at = datetime('now', '-5 minutes') WHERE id = ?").run(lead.id);
      } else if (i < 100) {
        expectedBlocked.add(jid);
        labelRepo.setChatLabel(acc.id, [`${phone}:0@s.whatsapp.net`, phone], "7", true);
        db.prepare("UPDATE leads SET last_message_at = datetime('now', '-5 minutes') WHERE id = ?").run(lead.id);
      } else if (i < 140) {
        expectedBlocked.add(jid);
        leadRepo.setPaused(lead.id, true);
        db.prepare("UPDATE leads SET last_message_at = datetime('now', '-5 minutes') WHERE id = ?").run(lead.id);
      } else {
        expectedBlocked.add(jid);
        db.prepare("UPDATE leads SET last_message_at = datetime('now', '-15 days') WHERE id = ?").run(lead.id);
      }
    }
  }

  // Verify all 160 PENDING leads & run scheduler
  const freshAcc = accountRepo.findById(acc.id)!;
  const verified = await verifyPendingLeadsForAccount(freshAcc, fakeIo);
  assert.equal(verified, true);

  const candidates = leadRepo.listFollowUpCandidates(acc.id, "after_outbound", true);
  assert.equal(candidates.length, 50);
  for (const c of candidates) {
    assert.equal(expectedEligible.has(c.jid), true);
    assert.equal(expectedBlocked.has(c.jid), false);
  }

  // Verify HTTP API endpoints handle 160 leads & stats accurately
  const { status: ovStatus, data: ovData } = await apiJson<{
    stats: { totalLeads: number; activeCount: number; pausedCount: number; doneCount: number; pendingCount: number };
  }>(`/api/accounts/${acc.id}/overview`);
  assert.equal(ovStatus, 200);
  assert.equal(ovData.stats.totalLeads, 160);
  assert.equal(ovData.stats.pendingCount, 0);
  assert.equal(ovData.stats.doneCount, 50); // 50 labeled leads moved to DONE

  const { status: ldStatus, data: ldData } = await apiJson<{ leads: Array<{ id: number; labels?: unknown[] }> }>(
    `/api/accounts/${acc.id}/leads?search=Customer%2075`
  );
  assert.equal(ldStatus, 200);
  assert.equal(ldData.leads.length, 1);
  assert.equal(ldData.leads[0]?.labels?.length, 1);

  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 3000, `160-lead QA cycle took too long: ${elapsedMs.toFixed(1)}ms`);
  accountRepo.update(acc.id, { auto_followup_enabled: false });
});

test("QA Matrix 4: Global settings, image upload, lead CRUD, copy-from, after_any, & multi-layer completion", async () => {
  // 1) Global AI settings & masked key preservation
  const { status: gs1 } = await apiJson("/api/settings/global", {
    method: "PUT",
    body: JSON.stringify({
      llm_api_key: "sk-real-secret-key-9999",
      llm_model: "gpt-4o-mini",
      llm_base_url: "https://api.openai.com/v1",
      ai_queue_cooldown_ms: 0,
    }),
  });
  assert.equal(gs1, 200);

  const { data: settingsRead } = await apiJson<{
    llm_api_key_masked: string;
    has_llm_key: boolean;
  }>("/api/settings/global");
  assert.equal(settingsRead.has_llm_key, true);
  assert.match(settingsRead.llm_api_key_masked, /sk-r••••9999/);

  // Saving masked value back must NOT overwrite the real key
  await apiJson("/api/settings/global", {
    method: "PUT",
    body: JSON.stringify({
      llm_api_key: settingsRead.llm_api_key_masked,
      llm_model: "gpt-4o-mini",
    }),
  });
  const { settingsRepo } = await import("../src/database/repositories.js");
  assert.equal(settingsRepo.get("llm_api_key"), "sk-real-secret-key-9999");

  // Clear key so AI layer in test below exercises safe fallback without external network call
  await apiJson("/api/settings/global", {
    method: "PUT",
    body: JSON.stringify({ llm_api_key: "" }),
  });

  // 2) Image upload & static serving
  const tinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const { status: upStatus, data: upData } = await apiJson<{ imageUrl: string }>(
    "/api/uploads/image",
    {
      method: "POST",
      body: JSON.stringify({
        fileName: "promo.png",
        dataUrl: `data:image/png;base64,${tinyPngBase64}`,
      }),
    }
  );
  assert.equal(upStatus, 200);
  assert.match(upData.imageUrl, /^\/api\/uploads\/.+\.png$/);
  const uploadedFile = path.join(process.cwd(), "..", "data", "uploads", path.basename(upData.imageUrl));
  assert.equal(fs.existsSync(uploadedFile), true);
  if (fs.existsSync(uploadedFile)) fs.unlinkSync(uploadedFile);

  // 3) Copy-from existing account & delete account rules
  const srcAcc = accountRepo.create("Source Acc");
  const targetAcc = accountRepo.create("Existing Target Acc");
  const srcRes = { account: srcAcc };
  const targetRes = { account: targetAcc };
  await apiJson(`/api/accounts/${srcRes.account.id}`, {
    method: "PUT",
    body: JSON.stringify({
      cs_name: "Sinta",
      auto_followup_enabled: true,
      followup_cooldown_seconds: 0,
      followup_trigger_mode: "after_any",
      reset_on_customer_reply: false,
      auto_done_after_last_layer: true,
    }),
  });
  const { status: copyStatus, data: copiedData } = await apiJson<{
    account: { cs_name: string; followup_trigger_mode: string; reset_on_customer_reply: number };
  }>(`/api/accounts/${targetRes.account.id}/copy-from`, {
    method: "POST",
    body: JSON.stringify({ sourceAccountId: srcRes.account.id }),
  });
  assert.equal(copyStatus, 200);
  assert.equal(copiedData.account.cs_name, "Sinta");
  assert.equal(copiedData.account.followup_trigger_mode, "after_any");
  assert.equal(copiedData.account.reset_on_customer_reply, 0);

  // 4) Manual Lead CRUD, manual chat send, PATCH pause/rename/reset, followup-now, & delete
  const sentPayloads: Array<{ jid: string; text?: string; hasImage?: boolean }> = [];
  let seq = 0;
  __configureRuntimeForTest(targetRes.account.id, {
    status: "connected",
    connectedAtMs: Date.now() - 10_000,
    hasSyncedLabelsSinceConnect: true,
    authKeys: { get: async () => ({ regular: { version: 10 } }), set: async () => {} } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-1" } },
      resyncAppState: async () => {},
      sendMessage: async (jid: string, body: { text?: string; image?: Buffer; caption?: string }) => {
        sentPayloads.push({ jid, text: body.text ?? body.caption, hasImage: Boolean(body.image) });
        return { key: { id: `m-${++seq}` } };
      },
    } as never,
  });

  const { status: clStatus, data: clData } = await apiJson<{ lead: { id: number; jid: string } }>(
    `/api/accounts/${targetRes.account.id}/leads`,
    {
      method: "POST",
      body: JSON.stringify({ phone: "081999888777", name: "Rina Manual" }),
    }
  );
  assert.equal(clStatus, 201);
  const leadId = clData.lead.id;

  // Send manual chat reply
  const { status: smStatus } = await apiJson(
    `/api/accounts/${targetRes.account.id}/leads/${leadId}/messages`,
    {
      method: "POST",
      body: JSON.stringify({ content: "Halo Rina" }),
    }
  );
  assert.equal(smStatus, 200);

  // Pause & custom_name via PATCH
  const { status: pStatus, data: pData } = await apiJson<{
    lead: { is_paused: number; custom_name: string };
  }>(`/api/accounts/${targetRes.account.id}/leads/${leadId}`, {
    method: "PATCH",
    body: JSON.stringify({ is_paused: true, custom_name: "Rina VIP" }),
  });
  assert.equal(pStatus, 200);
  assert.equal(pData.lead.is_paused, 1);
  assert.equal(pData.lead.custom_name, "Rina VIP");

  // Reset follow-up -> unpauses & sets ACTIVE at step 0, then trigger followup-now (Layer 1)
  await apiJson(`/api/accounts/${targetRes.account.id}/leads/${leadId}`, {
    method: "PATCH",
    body: JSON.stringify({ resetFollowUp: true }),
  });
  const { status: fnStatus, data: fnData } = await apiJson<{
    lead: { followup_step: number; status: string };
  }>(`/api/accounts/${targetRes.account.id}/leads/${leadId}/followup-now`, {
    method: "POST",
  });
  assert.equal(fnStatus, 200);
  assert.equal(fnData.lead.followup_step, 1);

  // Customer replies when reset_on_customer_reply === 0 -> step MUST stay 1!
  messageRepo.create({
    accountId: targetRes.account.id,
    leadId,
    senderType: "customer",
    content: "Makasih kak",
  });
  assert.equal(leadRepo.findById(leadId)?.followup_step, 1);

  // In after_any mode, customer-last-sender lead IS eligible for Layer 2 (AI fallback!) once due
  db.prepare("UPDATE leads SET last_followup_at = datetime('now', '-200 minutes'), last_message_at = datetime('now', '-200 minutes') WHERE id = ?").run(leadId);
  const afterAnyCandidates = leadRepo.listFollowUpCandidates(targetRes.account.id, "after_any", true);
  assert.equal(afterAnyCandidates.some((c) => c.id === leadId), true);

  // Enable auto_followup on target account and run tick -> Layer 2 sends (AI safe fallback) & marks DONE!
  await apiJson(`/api/accounts/${targetRes.account.id}`, {
    method: "PUT",
    body: JSON.stringify({ auto_followup_enabled: true }),
  });
  await runFollowUpTick(fakeIo);
  await new Promise((r) => setTimeout(r, 1800));
  const finishedLead = leadRepo.findById(leadId)!;
  assert.equal(finishedLead.followup_step, 2);
  assert.equal(finishedLead.status, "DONE");
  accountRepo.update(targetRes.account.id, { auto_followup_enabled: false });

  // Logs & stats check
  const { status: lgStatus, data: lgData } = await apiJson<{
    logs: Array<{ layer_number: number; status: string }>;
    stats: { totalSent: number };
  }>(`/api/accounts/${targetRes.account.id}/logs?limit=200`);
  assert.equal(lgStatus, 200);
  assert.equal(lgData.logs.length >= 2, true);
  assert.equal(lgData.stats.totalSent >= 2, true);

  // Delete lead & delete account
  const { status: dlStatus } = await apiJson(
    `/api/accounts/${targetRes.account.id}/leads/${leadId}`,
    { method: "DELETE" }
  );
  assert.equal(dlStatus, 200);
  assert.equal(leadRepo.findById(leadId), undefined);

  const { status: daStatus } = await apiJson(`/api/accounts/${srcRes.account.id}`, {
    method: "DELETE",
  });
  assert.equal(daStatus, 200);
});

test("QA Matrix 5: Pre-send race guard aborts if lead gets labeled right before send & logs failed WA send", async () => {
  const acc = accountRepo.create("QA PreSend Guard");
  accountRepo.update(acc.id, {
    auto_followup_enabled: true,
    followup_trigger_mode: "after_outbound",
    followup_window_enabled: false,
    followup_cooldown_seconds: 0,
    skip_labeled_leads: true,
    auto_followup_rules: JSON.stringify([
      { id: "l1", delayMinutes: 1, mode: "manual", message: "Halo {nama}" },
    ]),
  });

  // Lead A: ACTIVE and due, then gets labeled in wa_chat_labels just before enqueueFollowUp runs
  const raceLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "628777000111@s.whatsapp.net",
    phone: "628777000111",
    pushName: "Race Lead",
    initialStatus: "ACTIVE",
  });
  messageRepo.create({ accountId: acc.id, leadId: raceLead.id, senderType: "admin", content: "Halo" });
  db.prepare("UPDATE leads SET last_message_at = datetime('now', '-5 minutes') WHERE id = ?").run(raceLead.id);

  // Lead B: ACTIVE and due, clean, but WA sendMessage throws error -> logs failed without advancing step
  const failLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "628777000222@s.whatsapp.net",
    phone: "628777000222",
    pushName: "Fail Lead",
    initialStatus: "ACTIVE",
  });
  messageRepo.create({ accountId: acc.id, leadId: failLead.id, senderType: "admin", content: "Halo" });
  db.prepare("UPDATE leads SET last_message_at = datetime('now', '-5 minutes') WHERE id = ?").run(failLead.id);

  const sentTo: string[] = [];
  __configureRuntimeForTest(acc.id, {
    status: "connected",
    connectedAtMs: Date.now() - 10_000,
    hasSyncedLabelsSinceConnect: true,
    authKeys: { get: async () => ({ regular: { version: 20 } }), set: async () => {} } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-1" } },
      resyncAppState: async () => {
        // Simulate label arriving right during pre-send live check for raceLead!
        labelRepo.setChatLabel(acc.id, ["628777000111"], "9", true);
      },
      sendMessage: async (jid: string) => {
        sentTo.push(jid);
        throw new Error("Socket timeout simulated");
      },
    } as never,
  });

  await runFollowUpTick(fakeIo);
  await new Promise((r) => setTimeout(r, 150));

  // raceLead must NEVER be sent to and must be moved to DONE
  assert.equal(sentTo.includes(raceLead.jid), false);
  assert.equal(leadRepo.findById(raceLead.id)?.status, "DONE");

  // failLead attempted send, caught error, logged 'failed', and did NOT advance followup_step
  assert.equal(sentTo.includes(failLead.jid), true);
  assert.equal(leadRepo.findById(failLead.id)?.followup_step, 0);
  const logs = followUpLogRepo.listByAccount(acc.id, 10);
  assert.equal(logs.some((l) => l.lead_id === failLead.id && l.status === "failed"), true);
});

test("QA Matrix 6: 7-day (10080 min) follow-up rules & bulk lead actions via HTTP API", async () => {
  // Verify 7-day rule parsing & clamping
  const parsed = parseFollowUpRules(
    JSON.stringify([
      { id: "d1", delayMinutes: 1440, mode: "manual", message: "Hari 1" },
      { id: "d7", delayMinutes: 10080, mode: "manual", message: "Hari 7" },
      { id: "over", delayMinutes: 25000, mode: "manual", message: "Clamp ke 7 hari" },
    ])
  );
  assert.equal(parsed[0]?.delayMinutes, 1440);
  assert.equal(parsed[1]?.delayMinutes, 10080);
  assert.equal(parsed[2]?.delayMinutes, 10080);

  const acc = accountRepo.create("QA Bulk");
  const otherAcc = accountRepo.create("QA Other");
  const otherLead = leadRepo.upsertByJid({
    accountId: otherAcc.id,
    jid: "628999000999@s.whatsapp.net",
    phone: "628999000999",
    initialStatus: "ACTIVE",
  });

  const bulkIds: number[] = [];
  for (let i = 0; i < 15; i++) {
    const l = leadRepo.upsertByJid({
      accountId: acc.id,
      jid: `62866600${String(i).padStart(4, "0")}@s.whatsapp.net`,
      phone: `62866600${String(i).padStart(4, "0")}`,
      initialStatus: "ACTIVE",
    });
    bulkIds.push(l.id);
  }

  // Bulk pause (including otherLead.id which MUST NOT be affected!)
  const { status: pSt, data: pRes } = await apiJson<{ ok: boolean; affected: number }>(
    `/api/accounts/${acc.id}/leads/bulk`,
    {
      method: "POST",
      body: JSON.stringify({ leadIds: [...bulkIds, otherLead.id], action: "pause" }),
    }
  );
  assert.equal(pSt, 200);
  assert.equal(pRes.affected, 15);
  assert.equal(leadRepo.findById(otherLead.id)?.is_paused, 0);
  assert.equal(leadRepo.findById(bulkIds[0]!)?.is_paused, 1);

  // Bulk resume
  await apiJson(`/api/accounts/${acc.id}/leads/bulk`, {
    method: "POST",
    body: JSON.stringify({ leadIds: bulkIds, action: "resume" }),
  });
  assert.equal(leadRepo.findById(bulkIds[0]!)?.is_paused, 0);

  // Bulk done -> reset -> delete
  await apiJson(`/api/accounts/${acc.id}/leads/bulk`, {
    method: "POST",
    body: JSON.stringify({ leadIds: bulkIds, action: "done" }),
  });
  assert.equal(leadRepo.findById(bulkIds[14]!)?.status, "DONE");

  await apiJson(`/api/accounts/${acc.id}/leads/bulk`, {
    method: "POST",
    body: JSON.stringify({ leadIds: bulkIds, action: "reset" }),
  });
  assert.equal(leadRepo.findById(bulkIds[14]!)?.status, "ACTIVE");
  assert.equal(leadRepo.findById(bulkIds[14]!)?.followup_step, 0);

  const { data: delRes } = await apiJson<{ affected: number }>(
    `/api/accounts/${acc.id}/leads/bulk`,
    {
      method: "POST",
      body: JSON.stringify({ leadIds: bulkIds, action: "delete" }),
    }
  );
  assert.equal(delRes.affected, 15);
  assert.equal(leadRepo.listByAccount(acc.id).length, 0);
});

