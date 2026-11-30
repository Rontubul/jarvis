import { requireOwner, json } from "../lib/auth";
import { think, ChatMsg } from "../lib/brain";

export const config = { maxDuration: 300 };

export async function POST(req: Request): Promise<Response> {
  const who = await requireOwner(req);
  if (who instanceof Response) return who;
  const body = (await req.json().catch(() => null)) as { messages?: ChatMsg[] } | null;
  const history = (body?.messages ?? []).filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim());
  if (!history.length || history[history.length - 1].role !== "user") return json({ error: "No question." }, 400);

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (ev: Record<string, unknown>) => controller.enqueue(enc.encode(JSON.stringify(ev) + "\n"));
      try {
        const text = await think(history, emit);
        emit({ type: "done", text });
      } catch (e: any) {
        emit({ type: "error", error: String(e?.message || e) });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
