import { waitUntil } from "@vercel/functions";
import { think } from "../lib/brain";
import { executeConfirmed, Panel, Pending } from "../lib/tools";
import { verifyAction } from "../lib/auth";
import { tg, webhookSecret, ownerChat, getSetting, setSetting, storePending, takePending, panelsToText, history, remember, TG_TOKEN } from "../lib/telegram";

export const config = { maxDuration: 300 };

/** Telegram webhook. Only Ron's paired chat gets answers; everyone else is ignored. */
export async function POST(req: Request): Promise<Response> {
  if (!TG_TOKEN() || req.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) return new Response("no", { status: 401 });
  const update = await req.json().catch(() => null);
  if (update) waitUntil(handle(update).catch((e) => console.error("telegram", e)));
  return new Response("ok");
}

async function handle(u: any) {
  const owner = await ownerChat();

  // Confirm / Cancel buttons
  if (u.callback_query) {
    const cq = u.callback_query;
    const chatId = cq.message?.chat?.id;
    if (!owner || chatId !== owner) return tg("answerCallbackQuery", { callback_query_id: cq.id });
    const [verb, id] = String(cq.data || "").split(":");
    const p = await takePending(id);
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: p ? (verb === "y" ? "On it" : "Cancelled") : "Already handled" });
    if (!p) return;
    await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
    if (verb !== "y") {
      await remember(chatId, "assistant", `(Ron cancelled: ${p.summary})`);
      return tg("sendMessage", { chat_id: chatId, text: `✖ Cancelled: ${p.summary}` });
    }
    const action = verifyAction<{ tool: string; args: Record<string, unknown> }>(p.token);
    if (!action) return tg("sendMessage", { chat_id: chatId, text: "That confirmation expired — ask me again." });
    try {
      const result = await executeConfirmed(action.tool, action.args);
      await remember(chatId, "assistant", `(Confirmed and done: ${p.summary}. Result: ${JSON.stringify(result)})`);
      return tg("sendMessage", { chat_id: chatId, text: `✔ Done: ${p.summary}` });
    } catch (e: any) {
      return tg("sendMessage", { chat_id: chatId, text: `⚠ Failed: ${p.summary}\n${e?.message || e}` });
    }
  }

  const m = u.message;
  if (!m?.chat?.id) return;
  const chatId: number = m.chat.id;
  const text: string = (m.text || m.caption || "").trim();

  // Pairing: /start <code> from the link on the HUD
  if (text.startsWith("/start")) {
    const code = text.split(/\s+/)[1];
    const pair = await getSetting<{ code: string; exp: number }>("telegram_pair");
    if (code && pair && pair.code === code && pair.exp > Date.now() && m.chat.type === "private") {
      await setSetting("telegram_owner_chat", chatId);
      await setSetting("telegram_pair", { code: "", exp: 0 });
      return tg("sendMessage", { chat_id: chatId, text: "Jarvis online. This chat is now paired — text me anything: \"brief me\", \"any undispatched jobs?\", \"how are the AI runs doing?\"" });
    }
    if (chatId !== owner) return; // stay silent to strangers
  }
  if (!owner || chatId !== owner) return;

  if (m.voice || m.audio) {
    return tg("sendMessage", { chat_id: chatId, text: "I can't hear voice notes here yet — use your keyboard's microphone (dictation) and send it as text, or talk to me on the HUD." });
  }
  if (!text) return;

  await tg("sendChatAction", { chat_id: chatId, action: "typing" });
  const typing = setInterval(() => tg("sendChatAction", { chat_id: chatId, action: "typing" }), 4500);
  const panels: Panel[] = [];
  const pendings: Pending[] = [];
  try {
    const past = await history(chatId);
    const reply = await think([...past, { role: "user", content: text }], (ev) => {
      if (ev.type === "panel") panels.push(ev.panel as Panel);
      if (ev.type === "pending") pendings.push(ev.pending as Pending);
    }, "telegram");
    await remember(chatId, "user", text);
    await remember(chatId, "assistant", reply || "(done)");
    const extra = panelsToText(panels);
    await tg("sendMessage", { chat_id: chatId, text: [reply || "Done.", extra].filter(Boolean).join("\n\n").slice(0, 4000) });
    for (const p of pendings) {
      const id = await storePending(p.token, p.summary);
      await tg("sendMessage", {
        chat_id: chatId,
        text: `⚠ Needs your OK:\n${p.summary}`,
        reply_markup: { inline_keyboard: [[{ text: "✔ Confirm", callback_data: `y:${id}` }, { text: "✖ Cancel", callback_data: `n:${id}` }]] },
      });
    }
  } catch (e: any) {
    await tg("sendMessage", { chat_id: chatId, text: `⚠ ${e?.message || e}` });
  } finally {
    clearInterval(typing);
  }
}
