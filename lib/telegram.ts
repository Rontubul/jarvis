import { createHmac, randomBytes } from "node:crypto";
import { crm } from "./db";
import type { Panel } from "./tools";

export const TG_TOKEN = () => process.env.TELEGRAM_BOT_TOKEN || "";

/** Secret Telegram echoes back on every webhook call, so nobody else can post to /api/telegram. */
export function webhookSecret(): string {
  return createHmac("sha256", "jarvis-telegram").update(TG_TOKEN() + (process.env.CRM_SERVICE_ROLE_KEY || "")).digest("hex").slice(0, 48);
}

export async function tg(method: string, body: Record<string, unknown>): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}

export async function getSetting<T>(key: string): Promise<T | null> {
  const { data } = await crm().from("jarvis_settings").select("value").eq("key", key).maybeSingle();
  return (data?.value as T) ?? null;
}
export async function setSetting(key: string, value: unknown) {
  await crm().from("jarvis_settings").upsert({ key, value, updated_at: new Date().toISOString() });
}

export async function ownerChat(): Promise<number | null> {
  return getSetting<number>("telegram_owner_chat");
}

export async function newPairCode(kind: "owner" | "team" = "owner"): Promise<string> {
  const code = randomBytes(9).toString("base64url").replace(/[^A-Za-z0-9]/g, "x");
  await setSetting(kind === "team" ? "telegram_team_pair" : "telegram_pair", { code, exp: Date.now() + 30 * 60_000 });
  return code;
}
export async function teamChat(): Promise<number | null> {
  return getSetting<number>("telegram_team_chat");
}
let botUser: string | null = null;
export async function botUsername(): Promise<string> {
  if (botUser) return botUser;
  const me = await tg("getMe", {});
  botUser = me?.result?.username || "";
  return botUser!;
}

export async function storePending(token: string, summary: string): Promise<string> {
  const id = randomBytes(6).toString("base64url");
  await crm().from("jarvis_pending").insert({ id, token, summary });
  return id;
}
export async function takePending(id: string): Promise<{ token: string; summary: string } | null> {
  const { data } = await crm().from("jarvis_pending").update({ resolved_at: new Date().toISOString() })
    .eq("id", id).is("resolved_at", null).select("token, summary").maybeSingle();
  return data ?? null;
}

/** Turn HUD panels into a compact text block for the phone. */
export function panelsToText(panels: Panel[]): string {
  const out: string[] = [];
  for (const p of panels.slice(0, 4)) {
    if (p.type === "stats") out.push(`▸ ${p.title}\n` + p.items.map((i) => `${i.label}: ${i.value}`).join(" · "));
    else if (p.type === "list") out.push(`▸ ${p.title}\n` + p.items.slice(0, 8).map((i) => `• ${i.title}${i.sub ? ` — ${i.sub}` : ""}`).join("\n"));
    else if (p.type === "table") out.push(`▸ ${p.title}\n` + p.rows.slice(0, 10).map((r) => "• " + r.filter((c) => c !== null && c !== "").slice(0, 4).join(" | ")).join("\n") + (p.rows.length > 10 ? `\n… ${p.rows.length - 10} more on the HUD` : ""));
    else if (p.type === "text") out.push(`▸ ${p.title}\n${p.body.slice(0, 700)}`);
    else if (p.type === "map") out.push(`▸ ${p.title}: ${p.points.length} pins — open the HUD to see the map`);
  }
  const s = out.join("\n\n");
  return s.length > 3200 ? s.slice(0, 3200) + "…" : s;
}

export async function history(chatId: number, limit = 16) {
  const { data } = await crm().from("jarvis_tg_messages").select("role, content").eq("chat_id", chatId).order("id", { ascending: false }).limit(limit);
  return (data ?? []).reverse() as { role: "user" | "assistant"; content: string }[];
}
export async function remember(chatId: number, role: "user" | "assistant", content: string) {
  await crm().from("jarvis_tg_messages").insert({ chat_id: chatId, role, content: content.slice(0, 4000) });
}
