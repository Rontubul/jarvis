import { createHmac, timingSafeEqual } from "node:crypto";
import { crm } from "./db";

const OWNERS = (process.env.JARVIS_OWNER_EMAILS || "rontubul@gmail.com")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

/** Jarvis is for Ron only: the caller must send a dispatch-CRM login token whose email is on the owner list. */
export async function requireOwner(req: Request): Promise<{ email: string } | Response> {
  const h = req.headers.get("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return json({ error: "Sign in first." }, 401);
  const { data, error } = await crm().auth.getUser(token);
  const email = data?.user?.email?.toLowerCase();
  if (error || !email) return json({ error: "Session expired — sign in again." }, 401);
  if (!OWNERS.includes(email)) return json({ error: "Jarvis only answers to its owner." }, 403);
  return { email };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function secret(): string {
  return process.env.JARVIS_SECRET || createHmac("sha256", "jarvis").update(process.env.CRM_SERVICE_ROLE_KEY || "").digest("hex");
}

/** Lets Jarvis's own functions call each other (e.g. chat → background research). */
export function internalToken(): string {
  return createHmac("sha256", secret()).update("internal").digest("hex");
}
export function isInternal(req: Request): boolean {
  return req.headers.get("x-jarvis-internal") === internalToken();
}
export function selfOrigin(): string {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || "localhost:3000";
  return host.startsWith("http") ? host : `https://${host}`;
}

/** Sign a pending action so the confirm endpoint runs exactly what Jarvis proposed, and nothing else. */
export function signAction(payload: object): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 15 * 60_000 })).toString("base64url");
  const sig = createHmac("sha256", secret()).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyAction<T>(token: string): T | null {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const want = createHmac("sha256", secret()).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const p = JSON.parse(Buffer.from(body, "base64url").toString());
  if (!p.exp || p.exp < Date.now()) return null;
  return p as T;
}
