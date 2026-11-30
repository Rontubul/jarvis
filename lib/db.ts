import { createClient, SupabaseClient } from "@supabase/supabase-js";

// Two Supabase projects: the dispatch CRM (bookings, RingCentral calls, training, Jarvis memory)
// and the AI calling portal (outbound runs, lead lists, AI call outcomes).
export const CRM_URL = process.env.CRM_SUPABASE_URL || "https://pbrvsqpodbyrctlgtffg.supabase.co";
export const PORTAL_URL = process.env.PORTAL_SUPABASE_URL || "https://zsxrbtixgrzkebvvunap.supabase.co";

let crmClient: SupabaseClient | null = null;
let portalClient: SupabaseClient | null = null;

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name} — add it in Vercel → jarvis → Settings → Environment Variables.`);
  return v;
}

export function crm(): SupabaseClient {
  if (!crmClient) crmClient = createClient(CRM_URL, need("CRM_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  return crmClient;
}

export function portal(): SupabaseClient {
  if (!portalClient) portalClient = createClient(PORTAL_URL, need("PORTAL_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  return portalClient;
}

export type Db = "crm" | "portal";

/** Read-only SQL through the jarvis_query() guard function (SELECT/WITH only, read-only transaction, 8s timeout). */
export async function q<T = Record<string, unknown>>(db: Db, sql: string, maxRows = 200): Promise<T[]> {
  const client = db === "crm" ? crm() : portal();
  const { data, error } = await client.rpc("jarvis_query", { q: sql, max_rows: maxRows });
  if (error) throw new Error(`${db} query failed: ${error.message}`);
  return (data ?? []) as T[];
}

/** Escape a value for inclusion in SQL text we build ourselves. */
export function lit(v: unknown): string {
  if (v === null || v === undefined || v === "") return "null";
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return "'" + String(v).replace(/'/g, "''") + "'";
}

export function isUuid(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

export async function log(kind: string, body: unknown) {
  try {
    await crm().from("jarvis_log").insert({ kind, body });
  } catch {
    /* logging is best effort */
  }
}
