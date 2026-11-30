import { CRM_URL } from "../lib/db";

// Public values only: the HUD signs in with Ron's existing dispatch-CRM login.
export function GET(): Response {
  const missing = ["ANTHROPIC_API_KEY", "CRM_SERVICE_ROLE_KEY", "PORTAL_SERVICE_ROLE_KEY"].filter((k) => !process.env[k]);
  return new Response(
    JSON.stringify({
      crmUrl: CRM_URL,
      crmAnonKey: process.env.CRM_ANON_KEY || "sb_publishable_si5d6-yoFKSV_SxoMVApfw_YZ9M8ed1",
      missing,
      cloudVoice: !!process.env.OPENAI_API_KEY,
    }),
    { headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );
}
