import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { accountRepo, messageRepo, settingsRepo, type Lead } from "../database/repositories.js";
import { enqueueGlobalAi } from "./aiQueue.js";

function resolveLlmConfig(): { apiKey: string; baseURL: string; model: string } {
  const apiKey = (settingsRepo.get("llm_api_key") ?? "").trim();
  const baseURL = (settingsRepo.get("llm_base_url") ?? "https://api.deepseek.com").trim();
  const model = (settingsRepo.get("llm_model") ?? "deepseek-chat").trim() || "deepseek-chat";
  return { apiKey, baseURL, model };
}

export function hasLlmConfigured(): boolean {
  return resolveLlmConfig().apiKey.length > 0;
}

export async function fetchAvailableModels(override?: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<string[]> {
  const saved = resolveLlmConfig();
  const apiKey = override?.apiKey?.trim() || saved.apiKey;
  const baseURL = override?.baseUrl?.trim() || saved.baseURL;
  if (!apiKey) {
    throw new Error("API Key LLM belum diisi");
  }

  const client = new OpenAI({ apiKey, baseURL });
  const page = await client.models.list();
  const models = page.data.map((m) => m.id).filter(Boolean);
  return Array.from(new Set(models)).sort();
}

export async function generateFollowUpMessage(
  lead: Lead,
  layerIndex: number,
  guideline?: string
): Promise<{ text: string; tokensUsed: number }> {
  return enqueueGlobalAi(async () => {
    const { apiKey, baseURL, model } = resolveLlmConfig();
    if (!apiKey) {
      throw new Error("API Key LLM belum diisi di Pengaturan Global");
    }

    const client = new OpenAI({ apiKey, baseURL });
    const account = accountRepo.findById(lead.account_id);
    const recentMessages = messageRepo.listByLeadId(lead.id, 14);
    const customerName = lead.custom_name?.trim() || lead.push_name?.trim() || "Kak";
    const businessContext = (account?.business_context ?? "").trim();
    const csName = (account?.cs_name ?? "").trim();

    const history: ChatCompletionMessageParam[] = recentMessages.map((m) => ({
      role: m.sender_type === "customer" ? "user" : "assistant",
      content: m.content,
    }));

    const systemParts = [
      "Kamu adalah asisten admin WhatsApp yang bertugas mengirim pesan follow-up singkat, ramah, natural, dan tidak terasa seperti robot.",
      `Nama panggilan pelanggan: ${customerName} (No. WA: ${lead.phone}).`,
      csName
        ? `Nama CS kamu adalah "${csName}". Saat menyebut diri sendiri, WAJIB gunakan nama "${csName}" (misal: "${csName} bantu cek ya Kak"), JANGAN gunakan kata "saya", "aku", atau "kami".`
        : "",
      businessContext ? `Konteks bisnis/produk nomor ini:\n${businessContext}` : "",
      "Aturan penulisan:",
      "- Tulis 1 pesan follow-up WhatsApp yang singkat (1-3 kalimat saja).",
      "- Sambungkan secara natural dengan topik atau pertanyaan terakhir pelanggan jika ada riwayat chat.",
      "- Gunakan bahasa Indonesia yang santai-sopan (seperti admin CS WhatsApp manusia).",
      "- Jangan menggunakan format markdown heading/bold berlebihan; cukup teks natural WhatsApp.",
      `- Ini adalah Follow-Up Layer #${layerIndex + 1}.`,
      guideline?.trim()
        ? `Arahan khusus layer ini: ${guideline.trim()}`
        : "Tanyakan dengan ramah apakah masih ada yang ingin ditanyakan atau mau lanjut dibantu proses.",
    ].filter(Boolean);

    const messages: ChatCompletionMessageParam[] = [
      { role: "system", content: systemParts.join("\n") },
      ...history,
      {
        role: "user",
        content:
          history.length > 0
            ? "Buatkan 1 pesan follow-up singkat yang nyambung dengan percakapan di atas."
            : `Pelanggan (${customerName}) belum melanjutkan chat. Buatkan 1 pesan follow-up singkat yang ramah.`,
      },
    ];

    const response = await client.chat.completions.create({
      model,
      messages,
      temperature: 0.55,
      max_tokens: 220,
    });

    const text = (response.choices[0]?.message?.content ?? "").trim();
    if (!text) {
      throw new Error("LLM mengembalikan respons kosong");
    }

    return {
      text,
      tokensUsed: response.usage?.total_tokens ?? 0,
    };
  });
}
