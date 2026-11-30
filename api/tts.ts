import { requireOwner, json } from "../lib/auth";

/** Natural-sounding voice for Jarvis (OpenAI text-to-speech). Only used when OPENAI_API_KEY is set; otherwise the HUD uses the browser's free voices. */
export async function POST(req: Request): Promise<Response> {
  const who = await requireOwner(req);
  if (who instanceof Response) return who;
  const key = process.env.OPENAI_API_KEY;
  if (!key) return json({ error: "No cloud voice configured" }, 400);
  const { text } = ((await req.json().catch(() => ({}))) || {}) as { text?: string };
  const input = String(text || "").trim().slice(0, 1200);
  if (!input) return json({ error: "Nothing to say" }, 400);

  const r = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.JARVIS_TTS_MODEL || "gpt-4o-mini-tts",
      voice: process.env.JARVIS_TTS_VOICE || "fable",
      input,
      instructions:
        process.env.JARVIS_TTS_STYLE ||
        "Voice: a calm, refined British AI butler, like JARVIS from Iron Man. Crisp, clear diction; warm but understated; dry wit. Natural conversational pace, slightly brisk. Never sing-song.",
      response_format: "mp3",
    }),
  });
  if (!r.ok || !r.body) return json({ error: `Voice service: ${r.status} ${(await r.text()).slice(0, 200)}` }, 502);
  return new Response(r.body, { headers: { "content-type": "audio/mpeg", "cache-control": "no-store" } });
}
