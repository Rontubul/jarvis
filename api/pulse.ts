import { requireOwner, json } from "../lib/auth";
import { q, crm } from "../lib/db";

const TZ = "America/Los_Angeles";

/** Cheap live numbers for the HUD side panels + new events to announce. No AI involved. */
export async function GET(req: Request): Promise<Response> {
  const who = await requireOwner(req);
  if (who instanceof Response) return who;
  try {
    const [crmRows, portalRows, loops] = await Promise.all([
      q<any>("crm", `
        with d as (select (now() at time zone '${TZ}')::date today)
        select
          (select count(*) from leads, d where (appointment_start at time zone timezone)::date = d.today and not is_dead_status(status)) appts_today,
          (select count(*) from leads, d where (booked_at at time zone '${TZ}')::date = d.today) booked_today,
          (select count(*) from leads where technician_id is null and appointment_start > now() and status in ('booked','confirmed','pending','rescheduled','pending_reschedule')) undispatched,
          (select count(*) from web_leads where needs_reply and status in ('new','contacted')) inbox,
          (select count(*) from rc_missed_unreturned(2, false)) missed,
          (select count(*) from leads, d where follow_up_date <= d.today and status in ('follow_up','pending_reschedule')) followups,
          (select coalesce(jsonb_agg(x), '[]') from (select id, coalesce(name, 'Someone') name, coalesce(service, '') service, coalesce(business_name, '') biz, created_at
             from web_leads where created_at > now() - interval '30 minutes' order by created_at desc limit 5) x) new_web,
          (select coalesce(jsonb_agg(x), '[]') from (select id, client_name name, coalesce(project_needed,'') project, coalesce(sdr_name,'') sdr, booked_at
             from leads where booked_at > now() - interval '30 minutes' order by booked_at desc limit 5) x) new_bookings,
          (select coalesce(jsonb_agg(x), '[]') from (select customer_digits id, coalesce(lead_name, caller_name, customer_digits) name, last_missed_at
             from rc_missed_unreturned(1, false) where last_missed_at > now() - interval '30 minutes' limit 5) x) new_missed
      `),
      q<any>("portal", `
        with d as (select ((now() at time zone '${TZ}')::date)::timestamp at time zone '${TZ}' t0)
        select
          (select count(*) from calls, d where dialed_at >= d.t0) calls_today,
          (select count(*) from calls, d where dialed_at >= d.t0 and outcome = 'appointment_booked')
            + (select count(*) from inbound_calls, d where started_at >= d.t0 and outcome = 'appointment_booked') ai_booked_today,
          (select coalesce(jsonb_agg(x), '[]') from (select r.id, o.name org, r.name, r.status, r.total_calls,
             (select count(*) from calls c where c.run_id = r.id and c.status in ('ended','failed','skipped')) done
             from calling_runs r join organizations o on o.id = r.org_id where r.status in ('queued','provisioning','running','paused') order by r.created_at desc limit 6) x) runs,
          (select coalesce(jsonb_agg(x), '[]') from (select c.id, coalesce(c.first_name, 'A lead') name, o.name org, c.ended_at
             from calls c join organizations o on o.id = c.org_id where c.outcome = 'appointment_booked' and c.ended_at > now() - interval '30 minutes' limit 5) x) new_ai_bookings
      `),
      crm().from("jarvis_items").select("id, project, title, due_date, priority").eq("status", "open").order("priority").order("due_date", { nullsFirst: false }).limit(8),
    ]);
    const db = crm();
    const [{ data: insights }, { data: research }, { data: fresh }] = await Promise.all([
      db.from("jarvis_insights").select("id, title, action, priority, category, impact_usd").eq("status", "open").order("priority").order("updated_at", { ascending: false }).limit(6),
      db.from("jarvis_research").select("id, topic, status, summary, finished_at, requested_by").order("created_at", { ascending: false }).limit(3),
      db.from("jarvis_insights").select("id, title, priority").eq("status", "open").is("announced_at", null).order("priority").limit(5),
    ]);
    // anything new since the HUD last looked gets announced once
    if (fresh?.length) await db.from("jarvis_insights").update({ announced_at: new Date().toISOString() }).in("id", fresh.map((f) => f.id));
    return json({ at: new Date().toISOString(), crm: crmRows[0], portal: portalRows[0], loops: loops.data ?? [], insights: insights ?? [], research: research ?? [], fresh_insights: fresh ?? [] });
  } catch (e: any) {
    return json({ error: String(e?.message || e) }, 500);
  }
}
