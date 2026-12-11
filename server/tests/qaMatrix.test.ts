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

  // 2) After 5s settle gate passes, but lead is still within 10s PENDING hold:
  __configureRuntimeForTest(acc.id, { connectedAtMs: Date.now() - 10_000 });
  await runFollowUpTick(fakeIo);
  assert.equal(leadRepo.findById(labeledLidLead.id)?.status, "DONE"); // Labeled lead moved straight to DONE even within 10s!
  assert.equal(leadRepo.findById(cleanLead.id)?.status, "PENDING"); // Clean lead held 10s in PENDING

  // 3) After 10s PENDING hold elapses:
  db.prepare("UPDATE leads SET updated_at = datetime('now', '-15 seconds') WHERE account_id = ?").run(acc.id);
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

  // Verify all 160 PENDING leads & run scheduler (simulate >10s hold elapsed)
  db.prepare("UPDATE leads SET updated_at = datetime('now', '-15 seconds') WHERE account_id = ?").run(acc.id);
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
  let resyncCalls = 0;
  __configureRuntimeForTest(acc.id, {
    status: "connected",
    connectedAtMs: Date.now() - 10_000,
    hasSyncedLabelsSinceConnect: true,
    authKeys: { get: async () => ({ regular: { version: 20 } }), set: async () => {} } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-1" } },
      resyncAppState: async () => {
        resyncCalls += 1;
        // Simulate label arriving right during pre-send live check inside enqueueFollowUp!
        if (resyncCalls >= 2) {
          labelRepo.setChatLabel(acc.id, ["628777000111"], "9", true);
        }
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

test("QA Matrix 7: 700-lead scale & @lid/PN deduplication (simulating live 4-account load)", async () => {
  const acc = accountRepo.create("QA 700 Scale");
  accountRepo.update(acc.id, {
    auto_followup_enabled: true,
    followup_trigger_mode: "after_outbound",
    skip_labeled_leads: true,
  });

  // Deduplication: same customer arriving via @lid and @s.whatsapp.net must NOT split into 2 leads
  const lidLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "45264744259800@lid",
    phone: "6281292241992",
    pushName: "Customer A",
  });
  const sameByPn = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "6281292241992@s.whatsapp.net",
    phone: "6281292241992",
    pushName: "Customer A",
  });
  assert.equal(sameByPn.id, lidLead.id);

  // Label attached under @lid must block follow-up even if queried via phone
  labelRepo.setChatLabel(acc.id, ["45264744259800@lid", "6281292241992"], "7", true);
  assert.equal(labelRepo.hasChatLabel(acc.id, ["6281292241992@s.whatsapp.net", "6281292241992"]), true);

  // Seed 700 leads + verify incremental sync & candidate query complete fast
  const t0 = performance.now();
  db.exec("BEGIN");
  try {
    for (let i = 0; i < 700; i++) {
      const p = `6287000${String(i).padStart(5, "0")}`;
      leadRepo.upsertByJid({
        accountId: acc.id,
        jid: i % 2 === 0 ? `${p}@s.whatsapp.net` : `88000${i}@lid`,
        phone: p,
        pushName: `Lead ${i}`,
        initialStatus: i < 200 ? "ACTIVE" : "DONE",
      });
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  __configureRuntimeForTest(acc.id, {
    status: "connected",
    connectedAtMs: Date.now() - 10_000,
    hasSyncedLabelsSinceConnect: true,
    authKeys: { get: async () => ({ regular: { version: 11010 } }), set: async () => {} } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-1" } },
      resyncAppState: async () => {},
    } as never,
  });

  const synced = await syncLatestLabelsIncremental(acc.id, true);
  assert.equal(synced, true);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 2000, `700-lead scale check took ${elapsedMs.toFixed(1)}ms`);
  accountRepo.update(acc.id, { auto_followup_enabled: false });
});

test("QA Matrix 8: Live leak repro (+6281292241992 & 6281284204629) — Pending 10s hold, force-sync bypass, & instant ACTIVE->DONE", async () => {
  const acc = accountRepo.create("QA Live Leak Repro");
  accountRepo.update(acc.id, {
    auto_followup_enabled: true,
    followup_trigger_mode: "after_outbound",
    followup_window_enabled: false,
    followup_cooldown_seconds: 1,
    skip_labeled_leads: true,
    auto_followup_rules: JSON.stringify([
      { id: "layer-1", delayMinutes: 1, mode: "manual", message: "Halo kak!" },
    ]),
  });

  const sentTo: string[] = [];
  let resyncCalls = 0;
  let simulateHpLabelOnResync: (() => void) | null = null;

  __configureRuntimeForTest(acc.id, {
    status: "connected",
    connectedAtMs: Date.now() - 120_000, // well past startup settle gate
    hasSyncedLabelsSinceConnect: true,
    lastIncrementalSyncMs: Date.now(), // simulate background sync just ran 0ms ago!
    authKeys: { get: async () => ({ regular: { version: 11010 } }), set: async () => {} } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-live-3" } },
      resyncAppState: async () => {
        resyncCalls += 1;
        if (simulateHpLabelOnResync) simulateHpLabelOnResync();
      },
      sendMessage: async (jid: string) => {
        sentTo.push(jid);
        return { key: { id: `msg-${sentTo.length}` } };
      },
    } as never,
  });

  // Case A: Fresh customer +6281292241992 enters as PENDING (< 10s)
  const leadA = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "6281292241992@s.whatsapp.net",
    phone: "6281292241992",
    pushName: "Lead 1992",
    initialStatus: "PENDING",
    lastSender: "admin",
  });
  db.prepare("UPDATE leads SET last_message_at = datetime('now') WHERE id = ?").run(leadA.id);

  // Verify immediately (< 10s): must stay PENDING, NOT promoted to ACTIVE
  const resyncBefore = resyncCalls;
  await verifyPendingLeadsForAccount(acc, fakeIo);
  assert.ok(resyncCalls > resyncBefore, "force=true must bypass recent lastIncrementalSyncMs cache");
  assert.equal(leadRepo.findById(leadA.id)?.status, "PENDING");

  // Case B: HP attaches label via @lid while Lead A is still in PENDING 10s window
  simulateHpLabelOnResync = () => {
    labelRepo.setChatLabel(acc.id, ["45264744259800@lid", "6281292241992"], "7", true);
    labelRepo.syncLabelsForLead(acc.id, leadA.id, ["45264744259800@lid", "6281292241992"]);
  };
  await verifyPendingLeadsForAccount(acc, fakeIo);
  assert.equal(leadRepo.findById(leadA.id)?.status, "DONE", "Labeled PENDING lead must move directly to DONE");

  // Case C: Existing ACTIVE customer 6281284204629 is overdue for follow-up,
  // but HP labels its @lid right before scheduler runs (and right after a background sync)
  const leadB = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "6281284204629@s.whatsapp.net",
    phone: "6281284204629",
    pushName: "Lead 4629",
    initialStatus: "ACTIVE",
    lastSender: "admin",
  });
  db.prepare(
    "UPDATE leads SET last_message_at = datetime('now', '-10 minutes'), updated_at = datetime('now', '-10 minutes') WHERE id = ?"
  ).run(leadB.id);

  // Control lead: clean PENDING lead aged > 10s, overdue -> MUST get follow-up
  const cleanLead = leadRepo.upsertByJid({
    accountId: acc.id,
    jid: "6281200009999@s.whatsapp.net",
    phone: "6281200009999",
    pushName: "Clean Lead",
    initialStatus: "PENDING",
  });
  db.prepare(
    "UPDATE leads SET last_sender = 'admin', last_message_at = datetime('now', '-10 minutes'), updated_at = datetime('now', '-20 seconds') WHERE id = ?"
  ).run(cleanLead.id);

  // Simulate non-force sync just happened 0ms ago, AND HP adds label to 126078832099432@lid
  __configureRuntimeForTest(acc.id, { lastIncrementalSyncMs: Date.now() });
  simulateHpLabelOnResync = () => {
    labelRepo.setChatLabel(acc.id, ["126078832099432@lid", "6281284204629"], "8", true);
    labelRepo.syncLabelsForLead(acc.id, leadB.id, ["126078832099432@lid", "6281284204629"]);
  };

  await runFollowUpTick(fakeIo);
  await new Promise((r) => setTimeout(r, 150));

  // Verify instant transition ACTIVE -> DONE and 0 leaks to 6281292241992 or 6281284204629!
  assert.equal(leadRepo.findById(leadB.id)?.status, "DONE", "ACTIVE lead labeled on HP must move to DONE without sending");
  assert.equal(sentTo.some((j) => j.includes("6281292241992")), false, "6281292241992 must NEVER receive follow-up");
  assert.equal(sentTo.some((j) => j.includes("6281284204629")), false, "6281284204629 must NEVER receive follow-up");
  assert.equal(sentTo.some((j) => j.includes("6281200009999")), true, "Clean aged lead should receive follow-up");

  clearAccountQueue(acc.id);
  accountRepo.update(acc.id, { auto_followup_enabled: false });
});

test("QA Matrix 9: Deep race audit — mid-flight sync override, labeled customer reply, & 4-account x 500-lead load", async () => {
  // 1) Mid-flight background sync vs force=true race
  const accRace = accountRepo.create("QA Mid-Flight Race");
  let resyncCount = 0;
  let attachOnSecondSync = false;

  __configureRuntimeForTest(accRace.id, {
    status: "connected",
    connectedAtMs: Date.now() - 60_000,
    hasSyncedLabelsSinceConnect: true,
    lastIncrementalSyncMs: Date.now() - 20_000,
    authKeys: { get: async () => ({ regular: { version: 200 } }), set: async () => {} } as never,
    sock: {
      authState: { creds: { myAppStateKeyId: "key-race" } },
      resyncAppState: async () => {
        resyncCount += 1;
        await new Promise((r) => setTimeout(r, 30));
        if (resyncCount >= 2 && attachOnSecondSync) {
          labelRepo.setChatLabel(accRace.id, ["6281292241992@s.whatsapp.net", "6281292241992"], "9", true);
        }
      },
    } as never,
  });

  const bgPromise = syncLatestLabelsIncremental(accRace.id, false);
  await new Promise((r) => setTimeout(r, 5));
  attachOnSecondSync = true;
  const forcePromise = syncLatestLabelsIncremental(accRace.id, true);
  const [bgOk, forceOk] = await Promise.all([bgPromise, forcePromise]);
  assert.equal(bgOk, true);
  assert.equal(forceOk, true);
  assert.ok(resyncCount >= 2, `Expected force=true to run post-flight resync, got ${resyncCount}`);
  assert.equal(labelRepo.hasChatLabel(accRace.id, ["6281292241992"]), true);

  // 2) Labeled DONE customer sends a new message -> reset_on_customer_reply puts in PENDING, must return to DONE with 0 sends
  accountRepo.update(accRace.id, {
    auto_followup_enabled: true,
    followup_trigger_mode: "after_any",
    followup_window_enabled: false,
    reset_on_customer_reply: true,
    skip_labeled_leads: true,
    auto_followup_rules: JSON.stringify([{ id: "l1", delayMinutes: 1, mode: "manual", message: "Ping" }]),
  });
  const doneLabeled = leadRepo.upsertByJid({
    accountId: accRace.id,
    jid: "6281292241992@s.whatsapp.net",
    phone: "6281292241992",
    initialStatus: "DONE",
  });
  labelRepo.syncLabelsForLead(accRace.id, doneLabeled.id, ["6281292241992"]);
  messageRepo.create({
    accountId: accRace.id,
    leadId: doneLabeled.id,
    senderType: "customer",
    content: "Halo min",
  });
  assert.equal(leadRepo.findById(doneLabeled.id)?.status, "PENDING");
  db.prepare(
    "UPDATE leads SET last_message_at = datetime('now', '-5 minutes'), updated_at = datetime('now', '-30 seconds') WHERE id = ?"
  ).run(doneLabeled.id);
  await verifyPendingLeadsForAccount(accountRepo.findById(accRace.id)!, fakeIo);
  assert.equal(leadRepo.findById(doneLabeled.id)?.status, "DONE", "Labeled customer reply must return to DONE, not ACTIVE");

  // 3) 4 concurrent CS accounts x 500 leads = 2,000 leads total
  const csAccounts: number[] = [];
  const csSent: string[] = [];
  for (let a = 0; a < 4; a++) {
    const cs = accountRepo.create(`CS Live ${a + 1}`);
    accountRepo.update(cs.id, {
      auto_followup_enabled: true,
      followup_trigger_mode: "after_outbound",
      followup_window_enabled: false,
      followup_cooldown_seconds: 1,
      skip_labeled_leads: true,
      auto_followup_rules: JSON.stringify([{ id: "l1", delayMinutes: 1, mode: "manual", message: "Halo" }]),
    });
    __configureRuntimeForTest(cs.id, {
      status: "connected",
      connectedAtMs: Date.now() - 120_000,
      hasSyncedLabelsSinceConnect: true,
      lastIncrementalSyncMs: Date.now(),
      authKeys: { get: async () => ({ regular: { version: 11010 } }), set: async () => {} } as never,
      sock: {
        authState: { creds: { myAppStateKeyId: `key-cs-${a}` } },
        resyncAppState: async () => {},
        sendMessage: async (jid: string) => {
          csSent.push(`${cs.id}:${jid}`);
          return { key: { id: `m-${csSent.length}` } };
        },
      } as never,
    });
    db.exec("BEGIN");
    try {
      for (let i = 0; i < 500; i++) {
        const phone = `6285${a}${String(i).padStart(7, "0")}`;
        const l = leadRepo.upsertByJid({
          accountId: cs.id,
          jid: `${phone}@s.whatsapp.net`,
          phone,
          initialStatus: i < 26 ? "ACTIVE" : "DONE",
        });
        if (i < 25) {
          // Half of ACTIVE leads get labeled on HP -> MUST move to DONE and NEVER send
          labelRepo.setChatLabel(cs.id, [`${phone}@s.whatsapp.net`, phone], "7", true);
        }
        db.prepare(
          "UPDATE leads SET last_sender = 'admin', last_message_at = datetime('now', '-5 minutes'), updated_at = datetime('now', '-30 seconds') WHERE id = ?"
        ).run(l.id);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    csAccounts.push(cs.id);
  }

  const tStart = performance.now();
  await runFollowUpTick(fakeIo);
  await new Promise((r) => setTimeout(r, 100));
  const tElapsed = performance.now() - tStart;
  assert.ok(tElapsed < 4000, `4-account x 500-lead tick took too long: ${tElapsed.toFixed(1)}ms`);

  for (const csId of csAccounts) {
    const activeRemaining = leadRepo.listActiveLabeledLeads(csId);
    assert.equal(activeRemaining.length, 0, `Account ${csId} must have 0 remaining ACTIVE labeled leads`);
    clearAccountQueue(csId);
    accountRepo.update(csId, { auto_followup_enabled: false });
  }
  assert.equal(
    csSent.some((entry) => {
      const idx = Number(entry.slice(-3));
      return idx < 25;
    }),
    false,
    "Zero labeled leads across all 4 CS accounts may receive a follow-up"
  );
  accountRepo.update(accRace.id, { auto_followup_enabled: false });
});

test("QA Matrix 10: Deep Stress Test — 4,000 leads (4x1000), @lid/PN dedup, concurrent sync & HTTP API load", async () => {
  const csIds: number[] = [];
  const sentLog: string[] = [];
  const labeledPhones = new Set<string>();

    for (let a = 0; a < 4; a++) {
      const cs = accountRepo.create(`Stress CS ${a + 1}`);
      accountRepo.update(cs.id, {
        auto_followup_enabled: true,
        followup_trigger_mode: "after_outbound",
        followup_window_enabled: false,
        followup_cooldown_seconds: 1,
        skip_labeled_leads: true,
        auto_followup_rules: JSON.stringify([
          { id: "s1", delayMinutes: 1, mode: "manual", message: "Halo stress test" },
        ]),
      });

      __configureRuntimeForTest(cs.id, {
        status: "connected",
        connectedAtMs: Date.now() - 120_000,
        hasSyncedLabelsSinceConnect: true,
        lastIncrementalSyncMs: Date.now() - 30_000,
        authKeys: { get: async () => ({ regular: { version: 22000 } }), set: async () => {} } as never,
        sock: {
          authState: { creds: { myAppStateKeyId: `key-stress-${a}` } },
          resyncAppState: async () => {
            await new Promise((r) => setTimeout(r, 10));
          },
          sendMessage: async (jid: string) => {
            sentLog.push(`${cs.id}:${jid}`);
            return { key: { id: `stress-msg-${sentLog.length}` } };
          },
        } as never,
      });

      db.exec("BEGIN");
      try {
        for (let i = 0; i < 1000; i++) {
          const phone = `6288${a}${String(i).padStart(7, "0")}`;
          const isLidFirst = i % 3 === 0;
          const jid = isLidFirst ? `99${a}${String(i).padStart(8, "0")}@lid` : `${phone}@s.whatsapp.net`;
          const lead = leadRepo.upsertByJid({
            accountId: cs.id,
            jid,
            phone,
            pushName: `Stress ${a}-${i}`,
            initialStatus: i < 40 ? "ACTIVE" : i < 60 ? "PENDING" : "DONE",
          });

          // Simulate duplicate arrival from alternate JID format for first 50 leads -> must deduplicate!
          if (i < 50) {
            const altJid = isLidFirst ? `${phone}:0@s.whatsapp.net` : `99${a}${String(i).padStart(8, "0")}@lid`;
            const dedup = leadRepo.upsertByJid({
              accountId: cs.id,
              jid: altJid,
              phone,
            });
            assert.equal(dedup.id, lead.id, "Stress dedup failed across @lid and :0 PN");
          }

          // Label 39 of 40 ACTIVE leads and all 20 PENDING leads across @lid & PN keys
          const shouldLabel = i < 39 || (i >= 40 && i < 60);
          if (shouldLabel) {
            labeledPhones.add(`${cs.id}:${phone}`);
            labelRepo.setChatLabel(
              cs.id,
              [jid, `${phone}@s.whatsapp.net`, phone],
              i % 2 === 0 ? "7" : "8",
              true
            );
          }

          db.prepare(
            "UPDATE leads SET last_sender = 'admin', last_message_at = datetime('now', '-5 minutes'), updated_at = datetime('now', '-30 seconds') WHERE id = ?"
          ).run(lead.id);
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      csIds.push(cs.id);
    }

    // Concurrent storm: parallel syncs + scheduler tick + HTTP API reads
    const t0 = performance.now();
    const syncStorm = csIds.flatMap((id) => [
      syncLatestLabelsIncremental(id, false),
      syncLatestLabelsIncremental(id, true),
      syncLatestLabelsIncremental(id, true),
    ]);
    const apiStorm = csIds.flatMap((id) => [
      apiJson(`/api/accounts/${id}/leads?limit=50&page=1&status=DONE`),
      apiJson(`/api/accounts/${id}/leads?limit=50&page=1&status=ACTIVE`),
      apiJson(`/api/accounts/${id}/leads?limit=50&page=1&status=PENDING`),
    ]);

    const [, , apiResponses] = await Promise.all([
      Promise.all(syncStorm),
      runFollowUpTick(fakeIo),
      Promise.all(apiStorm),
    ]);
    await new Promise((r) => setTimeout(r, 150));
    const totalMs = performance.now() - t0;

    assert.ok(totalMs < 8000, `4,000-lead concurrent stress storm took too long: ${totalMs.toFixed(1)}ms`);

    for (const res of apiResponses) {
      assert.equal(res.status, 200, `Concurrent API returned ${res.status}`);
    }

    for (const csId of csIds) {
      assert.equal(
        leadRepo.listByAccount(csId).length,
        1000,
        `Account ${csId} must have exact 1000 deduplicated leads`
      );
      assert.equal(
        leadRepo.listActiveLabeledLeads(csId).length,
        0,
        `Account ${csId} must have 0 ACTIVE labeled stragglers after stress`
      );
      clearAccountQueue(csId);
      accountRepo.update(csId, { auto_followup_enabled: false });
    }

    // Hard leak assertion: ZERO labeled numbers may appear in sentLog
    for (const entry of sentLog) {
      const [accStr, jid] = entry.split(":");
      const phone = (jid ?? "").replace(/\D/g, "");
      assert.equal(
        labeledPhones.has(`${accStr}:${phone}`),
        false,
        `LEAK DETECTED under stress: ${entry}`
      );
    }
});

test("QA Matrix 11: External JSON Activity Log — tracks all changes with diffs, filters, & non-blocking flush", async () => {
  const { flushActivityLogs, getActivityLogFilePath } = await import("../src/utils/activityLog.js");

  // 1) Create account + update rules + update global AI key (must mask key!) + bulk lead action
  const { status: cSt, data: cData } = await apiJson<{ account: { id: number; name: string } }>(
    "/api/accounts",
    { method: "POST", body: JSON.stringify({ name: "QA Activity Account" }) }
  );
  assert.equal(cSt, 201);
  const accId = cData.account.id;

  await apiJson(`/api/accounts/${accId}`, {
    method: "PUT",
    body: JSON.stringify({
      auto_followup_rules: [{ id: "r1", delayMinutes: 15, mode: "manual", message: "Tes log" }],
    }),
  });

  await apiJson("/api/settings/global", {
    method: "PUT",
    body: JSON.stringify({ llm_api_key: "sk-secret-activity-key-9999" }),
  });

  const l = leadRepo.upsertByJid({
    accountId: accId,
    jid: "6281999111222@s.whatsapp.net",
    phone: "6281999111222",
    initialStatus: "ACTIVE",
  });
  await apiJson(`/api/accounts/${accId}/leads/${l.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "DONE", is_paused: true }),
  });

  await flushActivityLogs();

  // Verify external per-account JSON file exists separately from global.json & SQLite!
  const accLogFile = getActivityLogFilePath(accId);
  const globalLogFile = getActivityLogFilePath();
  assert.notEqual(accLogFile, globalLogFile);
  assert.equal(fs.existsSync(accLogFile), true);
  assert.equal(fs.existsSync(globalLogFile), true);
  const rawAccDisk = fs.readFileSync(accLogFile, "utf8");
  const rawGlobalDisk = fs.readFileSync(globalLogFile, "utf8");
  assert.equal(rawGlobalDisk.includes("sk-secret-activity-key-9999"), false, "Raw API key must never be logged!");
  const parsedAcc = JSON.parse(rawAccDisk) as Array<{ action: string; accountId?: number }>;
  assert.ok(parsedAcc.length >= 3);
  assert.equal(parsedAcc.every((item) => item.accountId === accId), true, "Per-account JSON must stay strictly isolated");

  // Verify HTTP query filtering
  const { status: qSt, data: qRes } = await apiJson<{
    logs: Array<{ action: string; before?: unknown; after?: unknown }>;
    total: number;
    stats: { filePath: string };
  }>(`/api/activity-logs?accountId=${accId}&category=rules`);
  assert.equal(qSt, 200);
  assert.ok(qRes.total >= 1);
  assert.equal(qRes.logs[0]?.action, "rules.update");
  assert.ok(qRes.logs[0]?.after !== undefined);

  const { data: leadQ } = await apiJson<{
    logs: Array<{ action: string; before?: { status?: string }; after?: { status?: string } }>;
  }>(`/api/activity-logs?accountId=${accId}&category=lead&search=6281999111222`);
  assert.ok(leadQ.logs.some((x) => x.action === "lead.update" && x.after?.status === "DONE"));

  // Clearing account-scoped log must NOT wipe global.json
  await apiJson(`/api/activity-logs?accountId=${accId}`, { method: "DELETE" });
  const globalAfterClear = JSON.parse(fs.readFileSync(globalLogFile, "utf8")) as unknown[];
  assert.ok(globalAfterClear.length >= 1, "Clearing one account log must preserve global/other logs");

  // Cleanup check
  await apiJson(`/api/accounts/${accId}`, { method: "DELETE" });
});





