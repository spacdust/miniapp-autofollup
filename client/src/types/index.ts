export type WaConnectionStatus = "disconnected" | "connecting" | "qr" | "connected";

export interface WaState {
  accountId: number;
  status: WaConnectionStatus;
  qr: string | null;
  phone: string | null;
  name: string | null;
  labelsWarning?: string | null;
  pairingCode?: string | null;
}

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

export interface AccountListItem extends Account {
  wa: WaState;
  stats: {
    sentToday: number;
    failedToday: number;
    totalSent: number;
    totalLeads: number;
    pendingCount?: number;
    activeCount: number;
  };
}

export interface Lead {
  id: number;
  account_id: number;
  jid: string;
  phone: string;
  push_name: string | null;
  custom_name: string | null;
  profile_pic_url: string | null;
  status: "PENDING" | "ACTIVE" | "DONE";
  is_paused: number;
  followup_step: number;
  last_followup_at: string | null;
  last_message_at: string | null;
  last_sender: "customer" | "admin" | "bot" | null;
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
  sender_type: "customer" | "admin" | "bot";
  message_type: string;
  content: string;
  tokens_used: number;
  created_at: string;
}

export interface FollowUpLayerRule {
  id: string;
  delayMinutes: number;
  mode: "manual" | "ai";
  message: string;
  imageUrl?: string;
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

export interface AccountOverview {
  account: Account;
  wa: WaState;
  hasLlmKey: boolean;
  rulesCount: number;
  aiQueueLength: number;
  stats: {
    totalLeads: number;
    pendingCount?: number;
    activeCount: number;
    pausedCount: number;
    doneCount: number;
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
  };
}

export interface GlobalAiSettings {
  llm_base_url: string;
  llm_model: string;
  ai_queue_cooldown_ms: string;
  llm_api_key_masked: string;
  has_llm_key: boolean;
  aiQueueLength: number;
}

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

export interface ActivityLogResponse {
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
}
