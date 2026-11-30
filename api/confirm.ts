import { requireOwner, json, verifyAction } from "../lib/auth";
import { executeConfirmed } from "../lib/tools";

export async function POST(req: Request): Promise<Response> {
  const who = await requireOwner(req);
  if (who instanceof Response) return who;
  const { token } = ((await req.json().catch(() => ({}))) || {}) as { token?: string };
  const action = verifyAction<{ tool: string; args: Record<string, unknown>; summary: string }>(token || "");
  if (!action) return json({ error: "That confirmation expired — ask Jarvis again." }, 400);
  try {
    const result = await executeConfirmed(action.tool, action.args);
    return json({ ok: true, summary: action.summary, result });
  } catch (e: any) {
    return json({ ok: false, summary: action.summary, error: String(e?.message || e) }, 200);
  }
}
