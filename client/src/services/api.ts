import type {
  Account,
  AccountListItem,
  AccountOverview,
  ActivityLogResponse,
  FollowUpLog,
  GlobalAiSettings,
  Lead,
  Message,
  WaState,
} from "../types";

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  // Global AI
  getGlobalSettings: () => request<GlobalAiSettings>("/api/settings/global"),
  updateGlobalSettings: (payload: {
    llm_api_key?: string;
    llm_base_url?: string;
    llm_model?: string;
    ai_queue_cooldown_ms?: number;
  }) =>
    request<GlobalAiSettings>("/api/settings/global", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  detectGlobalModels: (payload: { apiKey?: string; baseUrl?: string }) =>
    request<{ models: string[] }>("/api/settings/global/models", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  restoreBackup: (payload: unknown) =>
    request<{ ok: boolean; restoredAccounts: number; globalSettings: GlobalAiSettings }>(
      "/api/settings/restore",
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  // Accounts
  getAccounts: () => request<{ accounts: AccountListItem[] }>("/api/accounts"),
  createAccount: (name: string, copyFromAccountId?: number) =>
    request<{ account: Account; wa: WaState }>("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ name, copyFromAccountId }),
    }),
  updateAccount: (accountId: number, payload: Record<string, unknown>) =>
    request<{ account: Account }>(`/api/accounts/${accountId}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  copyAccountSettings: (accountId: number, sourceAccountId: number) =>
    request<{ account: Account }>(`/api/accounts/${accountId}/copy-from`, {
      method: "POST",
      body: JSON.stringify({ sourceAccountId }),
    }),
  deleteAccount: (accountId: number) =>
    request<{ ok: boolean }>(`/api/accounts/${accountId}`, { method: "DELETE" }),

  // Per-account WA
  connectWa: (accountId: number) =>
    request<WaState>(`/api/accounts/${accountId}/wa/connect`, { method: "POST" }),
  disconnectWa: (accountId: number) =>
    request<WaState>(`/api/accounts/${accountId}/wa/disconnect`, { method: "POST" }),
  resetWa: (accountId: number) =>
    request<WaState>(`/api/accounts/${accountId}/wa/reset`, { method: "POST" }),
  requestPairingCode: (accountId: number, phone: string) =>
    request<{ ok: boolean; pairingCode: string; phone: string; state: WaState }>(
      `/api/accounts/${accountId}/wa/pairing-code`,
      {
        method: "POST",
        body: JSON.stringify({ phone }),
      }
    ),
  syncWaLabels: (accountId: number) =>
    request<{ ok: boolean }>(`/api/accounts/${accountId}/wa/sync-labels`, { method: "POST" }),

  // Per-account overview & leads
  getOverview: (accountId: number) =>
    request<AccountOverview>(`/api/accounts/${accountId}/overview`),
  getLeads: (accountId: number, params?: { search?: string; status?: string }) => {
    const qs = new URLSearchParams();
    if (params?.search) qs.set("search", params.search);
    if (params?.status && params.status !== "ALL") qs.set("status", params.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return request<{ leads: Lead[] }>(`/api/accounts/${accountId}/leads${suffix}`);
  },
  createLead: (accountId: number, phone: string, name?: string) =>
    request<{ lead: Lead }>(`/api/accounts/${accountId}/leads`, {
      method: "POST",
      body: JSON.stringify({ phone, name }),
    }),
  updateLead: (
    accountId: number,
    leadId: number,
    payload: {
      custom_name?: string | null;
      is_paused?: boolean;
      status?: "ACTIVE" | "DONE";
      resetFollowUp?: boolean;
    }
  ) =>
    request<{ lead: Lead }>(`/api/accounts/${accountId}/leads/${leadId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteLead: (accountId: number, leadId: number) =>
    request<{ ok: boolean }>(`/api/accounts/${accountId}/leads/${leadId}`, {
      method: "DELETE",
    }),
  bulkLeadsAction: (
    accountId: number,
    leadIds: number[],
    action: "pause" | "resume" | "done" | "activate" | "reset" | "delete"
  ) =>
    request<{ ok: boolean; affected: number }>(`/api/accounts/${accountId}/leads/bulk`, {
      method: "POST",
      body: JSON.stringify({ leadIds, action }),
    }),

  // Per-account messages & follow-up
  getMessages: (accountId: number, leadId: number) =>
    request<{ lead: Lead; messages: Message[] }>(
      `/api/accounts/${accountId}/leads/${leadId}/messages`
    ),
  sendMessage: (accountId: number, leadId: number, content: string) =>
    request<{ message: Message; lead: Lead }>(
      `/api/accounts/${accountId}/leads/${leadId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ content }),
      }
    ),
  followUpNow: (accountId: number, leadId: number) =>
    request<{ ok: boolean; lead: Lead }>(
      `/api/accounts/${accountId}/leads/${leadId}/followup-now`,
      { method: "POST" }
    ),

  getLogs: (accountId: number, limit = 60) =>
    request<{ logs: FollowUpLog[]; stats: AccountOverview["stats"] }>(
      `/api/accounts/${accountId}/logs?limit=${limit}`
    ),
  previewAi: (
    accountId: number,
    payload: { leadId?: number; layerIndex?: number; guideline?: string }
  ) =>
    request<{ text: string; tokensUsed: number }>(
      `/api/accounts/${accountId}/followup/preview-ai`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),
  uploadImage: (dataUrl: string, fileName: string) =>
    request<{ imageUrl: string }>("/api/uploads/image", {
      method: "POST",
      body: JSON.stringify({ dataUrl, fileName }),
    }),

  getActivityLogs: (params?: {
    accountId?: number;
    category?: string;
    actor?: string;
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.accountId !== undefined) qs.set("accountId", String(params.accountId));
    if (params?.category && params.category !== "all") qs.set("category", params.category);
    if (params?.actor && params.actor !== "all") qs.set("actor", params.actor);
    if (params?.search) qs.set("search", params.search);
    if (params?.dateFrom) qs.set("dateFrom", params.dateFrom);
    if (params?.dateTo) qs.set("dateTo", params.dateTo);
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    const q = qs.toString();
    return request<ActivityLogResponse>(`/api/activity-logs${q ? `?${q}` : ""}`);
  },
  clearActivityLogs: (accountId?: number) =>
    request<{ ok: boolean }>(
      `/api/activity-logs${accountId !== undefined ? `?accountId=${accountId}` : ""}`,
      { method: "DELETE" }
    ),
};
