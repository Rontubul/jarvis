import { requireOwner, json } from "../lib/auth";
import { tg, webhookSecret, newPairCode, ownerChat, TG_TOKEN } from "../lib/telegram";

/** Called from the HUD: points the bot's webhook at this deployment and returns a one-time pairing link. */
export async function POST(req: Request): Promise<Response> {
  const who = await requireOwner(req);
  if (who instanceof Response) return who;
  if (!TG_TOKEN()) return json({ error: "Add TELEGRAM_BOT_TOKEN in Vercel first (from @BotFather), then redeploy." }, 400);
  const me = await tg("getMe", {});
  if (!me.ok) return json({ error: "Telegram rejected the bot token." }, 400);
  const origin = new URL(req.url).origin;
  const hook = await tg("setWebhook", {
    url: `${origin}/api/telegram`,
    secret_token: webhookSecret(),
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  if (!hook.ok) return json({ error: `Webhook failed: ${hook.description || "unknown"}` }, 400);
  const code = await newPairCode();
  return json({ ok: true, bot: me.result.username, paired: !!(await ownerChat()), link: `https://t.me/${me.result.username}?start=${code}` });
}
