import { json } from "../lib/auth";
import { q, crm, portal } from "../lib/db";
import { tg, teamChat, getSetting, setSetting, TG_TOKEN } from "../lib/telegram";
import { teamReport } from "../lib/reports";

const TZ = "America/Los_Angeles";
const fmt = (ts: string) => new Date(ts).toLocaleString("en-US", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });
const digits10 = (p: unknown) => String(p ?? "").replace(/\D/g, "").slice(-10);

/** Vercel Cron, every 5 minutes: posts new leads, unreturned missed calls and AI bookings to the team group, plus a morning brief. No AI involved. */
export async function GET(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) return json({ error: "no" }, 401);
  if (!TG_TOKEN()) return json({ skipped: "no telegram" });
  const fired = await fireReminders();
  const chat = await teamChat();
  if (!chat) return json({ skipped: "team group not paired", fired });

  const nowIso = new Date().toISOString();
  const since = (await getSetting<string>("alerts_since")) || nowIso;
  if (Date.now() - new Date(since).getTime() < 60_000) return json({ skipped: "ran recently", fired });
  await setSetting("alerts_since", nowIso);
  const sent: string[] = [];

  // 1) New website / LSA leads
  const { data: web } = await crm().from("web_leads")
    .select("name, phone, city, service, business_name, channel, message, created_at")
    .gt("created_at", since).lte("created_at", nowIso).order("created_at").limit(10);
  for (const w of web ?? []) {
    const kind = w.channel === "lsa_call" ? "📞 LSA call" : w.channel === "lsa_request" ? "📩 LSA message" : "📝 Web form";
    const lines = [
      `${kind} — ${w.business_name || "new lead"}`,
      [w.name, w.phone].filter(Boolean).join(" · "),
      [w.service, w.city].filter(Boolean).join(" · "),
      w.message ? `“${String(w.message).slice(0, 180)}”` : "",
      "Please call back / reply now.",
    ].filter(Boolean);
    await tg("sendMessage", { chat_id: chat, text: lines.join("\n") });
    sent.push("web");
  }

  // 2) Missed calls nobody has called back (only newly missed since the last check)
  const { data: missed } = await crm().rpc("rc_missed_unreturned", { p_days: 1, p_include_test: false });
  const freshMissed = ((missed as any[]) ?? []).filter((x) => x.last_missed_at > since && x.last_missed_at <= nowIso);
  if (freshMissed.length) {
    await tg("sendMessage", { chat_id: chat, text:
      `☎️ Missed call${freshMissed.length > 1 ? "s" : ""} — nobody has called back yet:\n` +
      freshMissed.slice(0, 8).map((x) => `- ${x.lead_name || x.caller_name || "Unknown"} ${x.customer_digits} (${x.misses}×, ${fmt(x.last_missed_at)}) on ${x.business_label || x.business_digits}`).join("\n") });
    sent.push("missed");
  }

  // 3) AI-calling bookings go to the team only for accounts Ron lists in TEAM_AI_ORGS (comma-separated account names);
  //    the AI calling platform also serves client accounts whose bookings aren't the team's.
  const orgs = (process.env.TEAM_AI_ORGS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (orgs.length) {
    const ai = await q<any>("portal", `
      select o.name org, coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'') person, coalesce(c.confirmed_phone, l.phone_e164) phone,
             c.appointment_at_text appt, coalesce(c.home_address, l.address) address, c.project_needed, c.ended_at
      from calls c join leads l on l.id = c.lead_id join organizations o on o.id = c.org_id
      where c.outcome = 'appointment_booked' and c.ended_at > '${since}' and c.ended_at <= '${nowIso}' and o.name in (${orgs.map((o) => `'${o.replace(/'/g, "''")}'`).join(",")})
      order by c.ended_at limit 10`).catch(() => []);
    const ds = [...new Set(ai.map((a) => digits10(a.phone)).filter((d) => d.length === 10))];
    const inCrm = ds.length
      ? new Set((await q<any>("crm", `select right(regexp_replace(coalesce(client_phone,''),'\\D','','g'),10) d from leads where right(regexp_replace(coalesce(client_phone,''),'\\D','','g'),10) in (${ds.map((d) => `'${d}'`).join(",")})`)).map((r) => r.d))
      : new Set<string>();
    for (const a of ai) {
      if (inCrm.has(digits10(a.phone))) continue;
      await tg("sendMessage", { chat_id: chat, text: [
        `🤖 AI agent booked an appointment (${a.org}) — please add it to the CRM:`,
        `${(a.person || "").trim() || "Customer"} · ${a.phone || ""}`,
        [a.project_needed, a.appt].filter(Boolean).join(" · "),
        a.address || "",
      ].filter(Boolean).join("\n") });
      sent.push("ai");
    }
  }

  // 4) Morning brief at 8am Pacific
  const la = new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
  const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  if (la.getHours() >= 8 && la.getHours() < 12 && (await getSetting<string>("team_brief_day")) !== today) {
    await setSetting("team_brief_day", today);
    const [b] = await q<any>("crm", `
      with d as (select (now() at time zone '${TZ}')::date today)
      select
        (select count(*) from leads, d where (appointment_start at time zone timezone)::date = d.today and not is_dead_status(status)) appts_today,
        (select count(*) from leads, d where (appointment_start at time zone timezone)::date = d.today + 1 and not is_dead_status(status)) appts_tomorrow,
        (select count(*) from leads where technician_id is null and appointment_start > now() and status in ('booked','confirmed','pending','rescheduled','pending_reschedule')) undispatched,
        (select count(*) from leads, d where follow_up_date <= d.today and status in ('follow_up','pending_reschedule')) followups,
        (select count(*) from web_leads where needs_reply and status in ('new','contacted')) inbox,
        (select count(*) from rc_missed_unreturned(1, false)) missed,
        (select count(*) from leads where status in ('booked','confirmed') and appointment_start < now() - interval '1 day') stale`);
    const { data: points } = await crm().from("training_points").select("headline, points").eq("sdr", "Team").order("day", { ascending: false }).limit(1);
    const tip = (points?.[0]?.points as any[])?.[0];
    await tg("sendMessage", { chat_id: chat, text: [
      `☀️ Good morning team — ${new Date().toLocaleDateString("en-US", { timeZone: TZ, weekday: "long", month: "short", day: "numeric" })}`,
      `- ${b.appts_today} appointments today, ${b.appts_tomorrow} tomorrow`,
      b.undispatched ? `- ${b.undispatched} upcoming bookings have no technician yet` : "",
      b.followups ? `- ${b.followups} follow-ups due today` : "",
      b.inbox ? `- ${b.inbox} web/LSA leads still waiting for a reply` : "",
      b.missed ? `- ${b.missed} missed calls not returned` : "",
      b.stale ? `- ${b.stale} past appointments still marked booked — please update their status` : "",
      tip?.title ? `\n💡 Tip of the day: ${tip.title}${tip.detail ? ` — ${tip.detail}` : ""}` : "",
    ].filter(Boolean).join("\n") });
    sent.push("brief");
  }

  return json({ ok: true, since, sent, fired });
}

async function fireReminders(): Promise<number> {
  const db = crm();
  const { data: due } = await db.from("jarvis_reminders").select("*").eq("active", true).lte("next_at", new Date().toISOString()).limit(20);
  let n = 0;
  for (const r of due ?? []) {
    // claim it first so overlapping cron runs can't double-send
    const next = r.repeat === "once" ? null
      : (await db.rpc("jarvis_next_at", { p_time: r.time_local, p_repeat: r.repeat, p_after: new Date(Date.now() + 60_000).toISOString(), p_date: null })).data;
    const { data: claimed } = await db.from("jarvis_reminders")
      .update({ last_sent_at: new Date().toISOString(), ...(next ? { next_at: next } : { active: false }) })
      .eq("id", r.id).eq("next_at", r.next_at).select("id");
    if (!claimed?.length) continue;
    try {
      const body = r.include?.length ? await teamReport(r.include) : "";
      const text = ["⏰ Reminder" + (r.message ? `: ${r.message}` : ""), body].filter(Boolean).join("\n\n");
      await tg("sendMessage", { chat_id: r.chat_id, text: text.slice(0, 4000) });
      n++;
    } catch { /* keep going */ }
  }
  return n;
}
