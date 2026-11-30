import { waitUntil } from "@vercel/functions";
import { requireOwner, json, isInternal } from "../lib/auth";
import { startResearch, runResearch, SWEEP_TOPICS } from "../lib/analyst";
import { crm } from "../lib/db";

export const config = { maxDuration: 800 };

/** POST {topic} from the HUD: start background research now. */
export async function POST(req: Request): Promise<Response> {
  const internal = isInternal(req);
  if (!internal) {
    const who = await requireOwner(req);
    if (who instanceof Response) return who;
  }
  const { topic, by } = ((await req.json().catch(() => ({}))) || {}) as { topic?: string; by?: string };
  const t = String(topic || "").trim() || SWEEP_TOPICS[0];
  const id = await startResearch(t, internal && by === "jarvis" ? "jarvis" : "ron");
  waitUntil(runResearch(id));
  return json({ ok: true, id });
}

/** GET from Vercel Cron: rotate through sweep topics. Rate-limited so stray calls can't run up costs. */
export async function GET(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) return json({ error: "no" }, 401);
  const { data: last } = await crm().from("jarvis_research").select("created_at").eq("requested_by", "sweep").order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (last && Date.now() - new Date(last.created_at).getTime() < 3 * 3600_000) return json({ skipped: "ran recently" });
  const { count } = await crm().from("jarvis_research").select("id", { count: "exact", head: true }).eq("requested_by", "sweep");
  const topic = SWEEP_TOPICS[(count ?? 0) % SWEEP_TOPICS.length];
  const id = await startResearch(topic, "sweep");
  waitUntil(runResearch(id));
  return json({ ok: true, id, topic });
}
