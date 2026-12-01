import { q, crm } from "./db";

const TZ = "America/Los_Angeles";
const ago = (ts: string) => {
  const h = Math.round((Date.now() - new Date(ts).getTime()) / 3600_000);
  return h < 1 ? "just now" : h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};
const fmt = (ts: string) => new Date(ts).toLocaleString("en-US", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });

export const REPORT_KINDS = ["missed_calls", "inbox", "training", "schedule", "followups"] as const;

/** Live, team-safe report sections (no money, no findings) used by reminders and the morning brief. */
export async function teamReport(kinds: string[]): Promise<string> {
  const parts: string[] = [];
  for (const k of kinds) {
    if (k === "missed_calls") {
      const { data } = await crm().rpc("rc_missed_unreturned", { p_days: 2, p_include_test: false });
      const m = (data as any[]) ?? [];
      parts.push(m.length
        ? `☎️ Missed calls not returned (${m.length}):\n` + m.slice(0, 10).map((x) => `- ${x.lead_name || x.caller_name || "Unknown"} ${x.customer_digits} · ${x.misses}× · ${fmt(x.last_missed_at)} · ${x.business_label || x.business_digits}`).join("\n")
        : "☎️ Missed calls: all returned ✅");
    } else if (k === "inbox") {
      const rows = await q<any>("crm", `select name, phone, service, city, business_name, created_at from web_leads
        where needs_reply and status in ('new','contacted') order by created_at desc limit 10`);
      const [{ n }] = await q<any>("crm", `select count(*) n from web_leads where needs_reply and status in ('new','contacted')`);
      parts.push(Number(n)
        ? `📝 Website/LSA leads waiting for a reply (${n}):\n` + rows.map((r) => `- ${r.name || "Unknown"} ${r.phone || ""} · ${[r.service, r.city].filter(Boolean).join(", ")} · ${ago(r.created_at)}`).join("\n")
        : "📝 Website/LSA inbox: all answered ✅");
    } else if (k === "training") {
      const { data } = await crm().from("training_points").select("day, headline, points").eq("sdr", "Team").order("day", { ascending: false }).limit(1);
      const t = data?.[0];
      parts.push(t
        ? `🎧 Call training (${t.day}): ${t.headline ?? ""}\n` + ((t.points as any[]) ?? []).slice(0, 4).map((p, i) => `${i + 1}. ${p.title}${p.detail ? ` — ${p.detail}` : ""}`).join("\n")
        : "🎧 Call training: no new coaching points yet.");
    } else if (k === "schedule") {
      const [b] = await q<any>("crm", `
        with d as (select (now() at time zone '${TZ}')::date today)
        select
          (select count(*) from leads, d where (appointment_start at time zone timezone)::date = d.today and not is_dead_status(status)) today_n,
          (select count(*) from leads, d where (appointment_start at time zone timezone)::date = d.today + 1 and not is_dead_status(status)) tomorrow_n,
          (select count(*) from leads where technician_id is null and appointment_start > now() and status in ('booked','confirmed','pending','rescheduled','pending_reschedule')) undispatched,
          (select count(*) from leads where status in ('booked','confirmed') and appointment_start < now() - interval '1 day') stale`);
      parts.push([`📅 ${b.today_n} appointments today, ${b.tomorrow_n} tomorrow`,
        Number(b.undispatched) ? `- ${b.undispatched} upcoming bookings have no technician yet` : "",
        Number(b.stale) ? `- ${b.stale} past appointments still marked booked — please update their status` : ""].filter(Boolean).join("\n"));
    } else if (k === "followups") {
      const rows = await q<any>("crm", `select client_name, client_phone, project_needed, follow_up_date from leads
        where follow_up_date <= (now() at time zone '${TZ}')::date and status in ('follow_up','pending_reschedule') order by follow_up_date limit 10`);
      parts.push(rows.length
        ? `🔁 Follow-ups due (${rows.length}):\n` + rows.map((r) => `- ${r.client_name} ${r.client_phone ?? ""} · ${r.project_needed ?? ""} · due ${r.follow_up_date}`).join("\n")
        : "🔁 Follow-ups: none due ✅");
    }
  }
  return parts.join("\n\n");
}
