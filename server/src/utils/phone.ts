export function extractPhoneFromJid(jid: string): string {
  const userPart = jid.split("@")[0] ?? jid;
  const withoutDevice = userPart.split(":")[0] ?? userPart;
  return withoutDevice.replace(/\D/g, "");
}

export function isPrivateUserJid(jid: string | null | undefined): jid is string {
  if (!jid) return false;
  if (jid === "status@broadcast") return false;
  if (jid.endsWith("@g.us")) return false;
  if (jid.endsWith("@newsletter")) return false;
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
}

export function normalizePhoneToJid(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  const normalized = digits.startsWith("0") ? `62${digits.slice(1)}` : digits;
  return `${normalized}@s.whatsapp.net`;
}
