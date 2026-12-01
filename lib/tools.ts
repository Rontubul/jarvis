import { crm, portal, q, lit, isUuid, log } from "./db";
import { signAction, internalToken, selfOrigin } from "./auth";
import { teamReport, REPORT_KINDS } from "./reports";

/* ------------------------------------------------------------------ *
 * What the HUD can draw. Every tool may return one or more panels.
 * ------------------------------------------------------------------ */
export type Panel =
  | { type: "stats"; title: string; items: { label: string; value: string | number; tone?: "ok" | "warn" | "bad" | "info" }[] }
  | { type: "table"; title: string; columns: string[]; rows: (string | number | null)[][] }
  | { type: "list"; title: string; items: { title: string; sub?: string; tone?: "ok" | "warn" | "bad" | "info" }[] }
  | { type: "map"; title: string; points: { lat: number; lng: number; label: string; kind: "target" | "anchor" | "job" | "lead" }[]; lines?: [number, number, number, number][] }
  | { type: "text"; title: string; body: string };

export type Pending = { token: string; summary: string; tool: string };
export type ToolResult = { data: unknown; panels?: Panel[]; pending?: Pending };

type ToolDef = {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  run: (input: Record<string, any>) => Promise<ToolResult>;
};

const TZ = "America/Los_Angeles";
const SAFE_LEAD_FIELDS = ["status", "notes", "qc_notes", "other_notes", "follow_up_date", "close_reason", "job_done", "description", "project_needed"];
const CONFIRM_LEAD_FIELDS = ["technician_id", "subcontractor_id", "appointment_start", "appointment_end", "amount", "parts_cost", "paid"];
const fmt = (ts: string | null | undefined, tz = TZ) =>
  ts ? new Date(ts).toLocaleString("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const money = (n: unknown) => `$${Math.round(Number(n || 0)).toLocaleString("en-US")}`;

function pending(tool: string, args: Record<string, unknown>, summary: string): ToolResult {
  return {
    data: { needs_confirmation: true, summary, note: "Not done yet. Ask Ron to confirm (he can say 'confirm' or tap the button)." },
    pending: { tool, summary, token: signAction({ tool, args, summary }) },
  };
}

/* ------------------------------------------------------------------ *
 * Tools
 * ------------------------------------------------------------------ */
export const TOOLS: ToolDef[] = [
  {
    name: "briefing",
    description:
      "Full status sweep across the CRM, phones, call training, AI calling and Ron's open loops. Use for 'brief me', 'what's going on', 'what am I missing', mornings, or when unsure where to start.",
    input_schema: { type: "object", properties: {} },
    run: async () => {
      const [c] = await q("crm", `
        with d as (select (now() at time zone '${TZ}')::date today)
        select
          (select count(*) from leads, d where (appointment_start at time zone timezone)::date = d.today and not is_dead_status(status)) appts_today,
          (select count(*) from leads, d where (appointment_start at time zone timezone)::date = d.today + 1 and not is_dead_status(status)) appts_tomorrow,
          (select count(*) from leads, d where (booked_at at time zone '${TZ}')::date = d.today) booked_today,
          (select count(*) from leads, d where (booked_at at time zone '${TZ}')::date = d.today - 1) booked_yesterday,
          (select count(*) from leads where technician_id is null and appointment_start > now() and status in ('booked','confirmed','pending','rescheduled','pending_reschedule')) undispatched,
          (select count(*) from leads, d where follow_up_date <= d.today and status in ('follow_up','pending_reschedule')) followups_due,
          (select count(*) from leads where status in ('sold','completed') and amount is null and appointment_start < now() - interval '1 day') sold_missing_amount,
          (select count(*) from leads where status in ('booked','confirmed') and appointment_start < now() - interval '1 day') stale_booked,
          (select count(*) from web_leads where needs_reply and status in ('new','contacted')) inbox_needs_reply,
          (select count(*) from web_leads where created_at > now() - interval '24 hours') web_leads_24h,
          (select count(*) from rc_missed_unreturned(2, false)) missed_unreturned,
          (select round(sum(greatest(coalesce(l.amount,0) - coalesce(l.parts_cost,0), 0) * coalesce(s.split_pct,50) / 100))
             from leads l left join technicians t on t.id = l.technician_id left join subcontractors s on s.id = t.subcontractor_id
             where l.status in ('sold','completed') and coalesce(l.paid,false) = false and l.amount > 0) owed_to_us,
          (select count(*) from rc_calls c where c.started_at > now() - interval '3 days' and c.duration_seconds >= 60 and c.recording_id is not null
             and not exists (select 1 from call_reviews r where r.rc_call_id = c.id)) calls_unscanned,
          (select max(created_at) from call_reviews) last_scan,
          (select count(*) from partner_leads, d where lead_date = d.today) partner_leads_today
      `);
      const [p] = await q("portal", `
        with d as (select ((now() at time zone '${TZ}')::date)::timestamp at time zone '${TZ}' t0)
        select
          (select count(*) from calling_runs where status in ('queued','provisioning','running')) runs_active,
          (select count(*) from calling_runs where status = 'paused') runs_paused,
          (select count(*) from calling_runs where status = 'failed' and created_at > now() - interval '3 days') runs_failed_recent,
          (select count(*) from calls, d where dialed_at >= d.t0) ai_calls_today,
          (select count(*) from calls, d where dialed_at >= d.t0 and outcome = 'appointment_booked') ai_booked_today,
          (select count(*) from inbound_calls, d where started_at >= d.t0) inbound_today,
          (select count(*) from inbound_calls, d where started_at >= d.t0 and outcome ilike '%book%') inbound_booked_today
      `);
      const loops = await crm()
        .from("jarvis_items").select("id, project, title, due_date, priority, kind")
        .eq("status", "open").order("priority").order("due_date", { nullsFirst: false }).limit(12);
      const { data: digest } = await crm().from("jarvis_digest").select("summary, projects, scanned_through").eq("id", 1).maybeSingle();
      const { data: found } = await crm().from("jarvis_insights").select("title, finding, action, priority, impact_usd, updated_at")
        .eq("status", "open").order("priority").order("updated_at", { ascending: false }).limit(6);
      const tone = (n: number, warnAt = 1) => (Number(n) >= warnAt ? "warn" : "ok") as "warn" | "ok";
      return {
        data: { crm: c, ai_calling: p, open_loops: loops.data, digest, findings: found },
        panels: [
          {
            type: "stats", title: "Operations",
            items: [
              { label: "Appts today", value: c.appts_today as number, tone: "info" },
              { label: "Tomorrow", value: c.appts_tomorrow as number, tone: "info" },
              { label: "Booked today", value: c.booked_today as number, tone: "ok" },
              { label: "Undispatched", value: c.undispatched as number, tone: tone(c.undispatched as number) },
              { label: "Missed, not called back", value: c.missed_unreturned as number, tone: Number(c.missed_unreturned) ? "bad" : "ok" },
              { label: "Inbox needs reply", value: c.inbox_needs_reply as number, tone: tone(c.inbox_needs_reply as number) },
              { label: "Follow-ups due", value: c.followups_due as number, tone: tone(c.followups_due as number) },
              { label: "Owed to you", value: money(c.owed_to_us), tone: "info" },
            ],
          },
          {
            type: "stats", title: "AI calling",
            items: [
              { label: "Active runs", value: p.runs_active as number, tone: "info" },
              { label: "Paused", value: p.runs_paused as number, tone: tone(p.runs_paused as number) },
              { label: "Calls today", value: p.ai_calls_today as number, tone: "info" },
              { label: "Booked today", value: Number(p.ai_booked_today) + Number(p.inbound_booked_today), tone: "ok" },
              { label: "Failed runs (3d)", value: p.runs_failed_recent as number, tone: Number(p.runs_failed_recent) ? "bad" : "ok" },
            ],
          },
          {
            type: "list", title: "Findings from research",
            items: (found ?? []).map((f) => ({ title: f.title, sub: f.action ?? f.finding, tone: f.priority === 1 ? "bad" : f.priority === 2 ? "warn" : "info" })),
          },
          {
            type: "list", title: "Open loops",
            items: (loops.data ?? []).map((l) => ({
              title: l.title, sub: [l.project, l.due_date ? `due ${l.due_date}` : null].filter(Boolean).join(" · "),
              tone: l.priority === 1 ? "bad" : l.priority === 2 ? "warn" : "info",
            })),
          },
        ],
      };
    },
  },

  {
    name: "query_crm",
    description:
      "Run a read-only SQL SELECT on the dispatch CRM database (Postgres + PostGIS). Use when no other tool fits. Tables: leads, technicians, subcontractors, service_areas, coverage_areas, web_leads, lead_messages, rc_calls, rc_numbers, call_reviews, training_points, training_summaries, partner_leads, lead_sources, jarvis_items. Max 200 rows.",
    input_schema: { type: "object", properties: { sql: { type: "string" }, title: { type: "string", description: "Short title for the on-screen table" } }, required: ["sql"] },
    run: async ({ sql, title }) => {
      const rows = await q("crm", sql, 200);
      return { data: rows.slice(0, 120), panels: autoPanels(title || "CRM query", rows) };
    },
  },

  {
    name: "query_calling",
    description:
      "Run a read-only SQL SELECT on the AI calling portal database. Tables: organizations (each client account), agents, agent_configs, lead_lists, leads (org_id, list_id, phone_e164, name, address, city, zipcode, product, source, do_not_call, booked_at), calling_runs (status queued/provisioning/running/paused/completed/canceled/failed, total_calls, list_id, agent_id, kind manual/auto), calls (one row per outbound attempt: run_id, lead_id, status, outcome appointment_booked/not_interested/voicemail/no_answer/transferred/do_not_call/other, dialed_at, duration_seconds, ai_summary, appointment_at_text, home_address, project_needed, recording_url), inbound_calls, org_phone_numbers, lead_sheets. calls has 200k+ rows: always filter by dialed_at or run_id. Max 200 rows.",
    input_schema: { type: "object", properties: { sql: { type: "string" }, title: { type: "string" } }, required: ["sql"] },
    run: async ({ sql, title }) => {
      const rows = await q("portal", sql, 200);
      return { data: rows.slice(0, 120), panels: autoPanels(title || "AI calling query", rows) };
    },
  },

  {
    name: "find_leads",
    description: "Search CRM bookings by name/phone/address text, status, appointment date range, or only unassigned ones. Shows a table and a map.",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Name, phone digits, address, city or source fragment" },
        status: { type: "string" },
        from: { type: "string", description: "YYYY-MM-DD, appointment date (local)" },
        to: { type: "string", description: "YYYY-MM-DD inclusive" },
        unassigned: { type: "boolean" },
        limit: { type: "number" },
      },
    },
    run: async ({ text, status, from, to, unassigned, limit }) => {
      const w: string[] = ["true"];
      if (text) {
        const t = String(text).replace(/[%_]/g, "");
        const digits = t.replace(/\D/g, "");
        w.push(`(client_name ilike ${lit("%" + t + "%")} or address ilike ${lit("%" + t + "%")} or source_name ilike ${lit("%" + t + "%")}${
          digits.length >= 4 ? ` or regexp_replace(coalesce(client_phone,''),'\\D','','g') like ${lit("%" + digits + "%")}` : ""})`);
      }
      if (status) w.push(`l.status = ${lit(status)}`);
      if (from) w.push(`(l.appointment_start at time zone l.timezone)::date >= ${lit(from)}`);
      if (to) w.push(`(l.appointment_start at time zone l.timezone)::date <= ${lit(to)}`);
      if (unassigned) w.push(`l.technician_id is null`);
      const rows = await q<any>("crm", `
        select l.id, l.client_name, l.client_phone, l.address, l.project_needed, l.status, l.source_name, l.sdr_name,
               to_char(l.appointment_start at time zone l.timezone, 'Dy Mon DD HH12:MIam') appt, t.name tech, s.name company,
               l.amount, l.paid, l.lat, l.lng, l.notes
        from leads l left join technicians t on t.id = l.technician_id left join subcontractors s on s.id = l.subcontractor_id
        where ${w.join(" and ")} order by l.appointment_start desc nulls last limit ${Math.min(Number(limit) || 40, 100)}`);
      return {
        data: rows.map(({ lat, lng, ...r }: any) => r),
        panels: [
          { type: "table", title: `Leads (${rows.length})`, columns: ["Client", "Appt", "Project", "Status", "Tech", "Address"],
            rows: rows.map((r: any) => [r.client_name, r.appt, r.project_needed, r.status, r.tech ?? "—", r.address]) },
          mapPanel("Where they are", rows.filter((r: any) => r.lat).map((r: any) => ({ lat: r.lat, lng: r.lng, label: `${r.client_name} · ${r.appt}`, kind: r.tech ? "job" : "target" }))),
        ],
      };
    },
  },

  {
    name: "lead_details",
    description: "Everything about one CRM booking: fields, tech, calls on RingCentral (with review summaries), linked web lead and messages.",
    input_schema: { type: "object", properties: { lead_id: { type: "string" } }, required: ["lead_id"] },
    run: async ({ lead_id }) => {
      if (!isUuid(lead_id)) throw new Error("lead_id must be a UUID — use find_leads first.");
      const { data: lead, error } = await crm().from("leads")
        .select("*, technician:technicians(name, phone), subcontractor:subcontractors(name, split_pct)").eq("id", lead_id).maybeSingle();
      if (error || !lead) throw new Error("Lead not found");
      const { imported_row, geom, ...clean } = lead as any;
      const calls = await q<any>("crm", `
        select c.started_at, c.direction, c.duration_seconds, c.result, c.answered_by, r.sdr, r.outcome, r.issues, r.summary, r.coaching
        from rc_calls c left join call_reviews r on r.rc_call_id = c.id
        where c.lead_id = ${lit(lead_id)} or (c.customer_digits <> '' and c.customer_digits = right(regexp_replace(${lit(lead.client_phone || "")}, '\\D', '', 'g'), 10))
        order by c.started_at desc limit 25`);
      return {
        data: { lead: clean, calls },
        panels: [
          { type: "text", title: lead.client_name, body:
            `${fmt(lead.appointment_start, lead.timezone)} · ${lead.project_needed ?? ""}\n${lead.address}\n${lead.client_phone ?? ""}\nStatus: ${lead.status} · Tech: ${(lead as any).technician?.name ?? "unassigned"}\n${lead.notes ?? ""}` },
          { type: "table", title: "Calls", columns: ["When", "Dir", "Sec", "Result", "Agent", "Review"],
            rows: calls.map((c: any) => [fmt(c.started_at), c.direction, c.duration_seconds, c.result, c.sdr ?? c.answered_by, c.summary ?? (c.issues || []).join(", ")]) },
          ...(lead.lat ? [mapPanel("Location", [{ lat: lead.lat, lng: lead.lng, label: lead.client_name, kind: "lead" as const }])] : []),
        ],
      };
    },
  },

  {
    name: "update_lead",
    description:
      "Change a CRM booking. Status/notes/follow-up date/close reason/job_done/description apply immediately. Assigning a technician, moving the appointment, or changing amount/parts/paid needs Ron's confirmation (returned as a pending action). Use technician names → look up ids with query_crm first.",
    input_schema: {
      type: "object",
      properties: {
        lead_id: { type: "string" },
        changes: { type: "object", description: `Allowed keys: ${[...SAFE_LEAD_FIELDS, ...CONFIRM_LEAD_FIELDS].join(", ")}. Timestamps ISO with offset.` },
        reason: { type: "string" },
      },
      required: ["lead_id", "changes"],
    },
    run: async ({ lead_id, changes, reason }) => {
      if (!isUuid(lead_id)) throw new Error("lead_id must be a UUID");
      const keys = Object.keys(changes || {});
      const bad = keys.filter((k) => !SAFE_LEAD_FIELDS.includes(k) && !CONFIRM_LEAD_FIELDS.includes(k));
      if (bad.length) throw new Error(`Not allowed: ${bad.join(", ")}`);
      const { data: lead } = await crm().from("leads").select("client_name, appointment_start, timezone").eq("id", lead_id).single();
      if (keys.some((k) => CONFIRM_LEAD_FIELDS.includes(k))) {
        let desc = Object.entries(changes).map(([k, v]) => `${k} → ${v}`).join(", ");
        if (changes.technician_id) {
          const { data: t } = await crm().from("technicians").select("name, subcontractor_id, subcontractors(name)").eq("id", changes.technician_id).maybeSingle();
          if (!t) throw new Error("Unknown technician_id");
          if (!changes.subcontractor_id) changes.subcontractor_id = t.subcontractor_id;
          desc = desc.replace(String(changes.technician_id), `${t.name}`);
        }
        return pending("update_lead", { lead_id, changes }, `Update ${lead?.client_name} (${fmt(lead?.appointment_start, lead?.timezone)}): ${desc}${reason ? ` — ${reason}` : ""}`);
      }
      return { data: await applyLeadUpdate(lead_id, changes) };
    },
  },

  {
    name: "dispatch_check",
    description:
      "Scan upcoming undispatched appointments (no technician yet) and find techs who already have a job nearby the same day with enough time between to make both. Draws them on the map. Use for 'any appointments a tech can grab', 'check the schedule map', 'who can take X'.",
    input_schema: { type: "object", properties: { days: { type: "number", description: "Look-ahead days, default 7" }, radius_miles: { type: "number", description: "Default 35" } } },
    run: async ({ days, radius_miles }) => {
      const { data, error } = await crm().rpc("jarvis_dispatch_matches", { p_days: Number(days) || 7, p_radius_miles: Number(radius_miles) || 35 });
      if (error) throw new Error(error.message);
      const targets = (data as any).targets as any[];
      const points: any[] = [];
      const lines: [number, number, number, number][] = [];
      for (const t of targets) {
        if (t.lat) points.push({ lat: t.lat, lng: t.lng, label: `UNDISPATCHED · ${t.client} · ${t.appointment}`, kind: "target" });
        for (const m of (t.matches || []).slice(0, 3)) {
          points.push({ lat: m.anchor_lat, lng: m.anchor_lng, label: `${m.tech} · ${m.anchor_client} @ ${m.anchor_time}`, kind: "anchor" });
          if (m.fits) lines.push([t.lat, t.lng, m.anchor_lat, m.anchor_lng]);
        }
      }
      return {
        data,
        panels: [
          { type: "list", title: `Undispatched (${targets.length})`, items: targets.map((t) => {
              const best = (t.matches || []).find((m: any) => m.fits);
              return {
                title: `${t.client} — ${t.appointment} · ${t.area}`,
                sub: best ? `${best.tech} (${best.company}) has ${best.anchor_client} at ${best.anchor_time}, ${best.miles} mi away${best.covers_area ? "" : " · outside his listed coverage"}`
                          : (t.matches || []).length ? `Nearby techs but timing doesn't work (${t.matches.map((m: any) => m.tech).join(", ")})` : "No assigned tech nearby that day",
                tone: best ? "ok" : "warn",
              };
            }) },
          mapPanel("Dispatch map", points, lines),
        ],
      };
    },
  },

  {
    name: "schedule",
    description: "THE tool for any map or schedule request ('show me today's map', 'tomorrow's jobs', 'where are the techs Thursday'): jobs on a local date (optionally one area or tech), drawn on the map with a table.",
    input_schema: { type: "object", properties: { date: { type: "string", description: "YYYY-MM-DD (default today)" }, area: { type: "string" }, tech: { type: "string" } } },
    run: async ({ date, area, tech }) => {
      const day = date || new Date().toLocaleDateString("en-CA", { timeZone: TZ });
      const rows = await q<any>("crm", `
        select l.id, to_char(l.appointment_start at time zone l.timezone, 'HH12:MIam') t, l.client_name, l.project_needed, l.status,
               coalesce(t.name, 'UNASSIGNED') tech, sa.name area, l.address, l.lat, l.lng
        from leads l left join technicians t on t.id = l.technician_id left join service_areas sa on sa.id = l.service_area_id
        where (l.appointment_start at time zone l.timezone)::date = ${lit(day)} and not is_dead_status(l.status)
          ${area ? `and sa.name ilike ${lit("%" + area + "%")}` : ""} ${tech ? `and t.name ilike ${lit("%" + tech + "%")}` : ""}
        order by sa.name, l.appointment_start`);
      return {
        data: rows.map(({ lat, lng, ...r }: any) => r),
        panels: [
          mapPanel(`Map · ${day}`, rows.filter((r: any) => r.lat).map((r: any) => ({ lat: r.lat, lng: r.lng, label: `${r.t} ${r.client_name} · ${r.tech}`, kind: r.tech === "UNASSIGNED" ? "target" : "job" }))),
          { type: "table", title: `Schedule ${day} (${rows.length})`, columns: ["Time", "Client", "Project", "Tech", "Area", "Status"],
            rows: rows.map((r: any) => [r.t, r.client_name, r.project_needed, r.tech, r.area, r.status]) },
        ],
      };
    },
  },

  {
    name: "suggest_times",
    description: "Best booking times for an existing lead's address (chained next to nearby jobs, per the CRM's scheduling rules).",
    input_schema: { type: "object", properties: { lead_id: { type: "string" }, from: { type: "string" }, to: { type: "string" } }, required: ["lead_id"] },
    run: async ({ lead_id, from, to }) => {
      const { data: l } = await crm().from("leads").select("lat, lng, zip, client_name").eq("id", lead_id).single();
      if (!l?.lat) throw new Error("That lead has no map location yet.");
      const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
      const end = to || new Date(Date.now() + 6 * 864e5).toLocaleDateString("en-CA", { timeZone: TZ });
      const { data, error } = await crm().rpc("suggest_slots", { p_lat: l.lat, p_lng: l.lng, p_zip: l.zip, p_from: from || today, p_to: end, p_job_minutes: null, p_exclude_lead: lead_id });
      if (error) throw new Error(error.message);
      return { data, panels: [{ type: "text", title: `Slots for ${l.client_name}`, body: JSON.stringify(data, null, 1).slice(0, 3000) }] };
    },
  },

  {
    name: "phone_report",
    description: "RingCentral phone activity: call totals, who answered how much, and missed calls nobody returned.",
    input_schema: { type: "object", properties: { days: { type: "number", description: "Default 1" } } },
    run: async ({ days }) => {
      const d = Number(days) || 1;
      const [stats, agents, missed] = await Promise.all([
        crm().rpc("rc_call_stats", { p_days: d, p_include_test: false }),
        crm().rpc("rc_agents", { p_days: d }),
        crm().rpc("rc_missed_unreturned", { p_days: Math.max(d, 2), p_include_test: false }),
      ]);
      const m = (missed.data as any[]) ?? [];
      return {
        data: { stats: stats.data, agents: agents.data, missed_unreturned: m.slice(0, 40) },
        panels: [
          { type: "stats", title: `Phones · last ${d}d`, items: Object.entries((stats.data as any) ?? {}).map(([k, v]) => ({ label: k.replace(/_/g, " "), value: v as number })) },
          { type: "list", title: `Missed, not called back (${m.length})`, items: m.slice(0, 15).map((x: any) => ({
            title: `${x.lead_name || x.caller_name || "Unknown"} · ${x.customer_digits}`,
            sub: `${x.misses}× missed, last ${fmt(x.last_missed_at)} on ${x.business_label || x.business_digits}${x.is_lsa ? " (LSA)" : ""}`,
            tone: "bad" as const })) },
        ],
      };
    },
  },

  {
    name: "training_report",
    description:
      "Call-team QA: reviews by SDR (outcomes, issues), latest daily/weekly coaching points, and how many recorded calls are still unscanned. Use for training, 'how's the team doing', 'how do we improve the calling team'.",
    input_schema: { type: "object", properties: { days: { type: "number", description: "Default 7" }, sdr: { type: "string" } } },
    run: async ({ days, sdr }) => {
      const d = Number(days) || 7;
      const f = sdr ? `and sdr ilike ${lit("%" + sdr + "%")}` : "";
      const [bySdr, issues, points, summaries, backlog] = await Promise.all([
        q<any>("crm", `select sdr, count(*) calls, count(*) filter (where outcome='booked') booked, count(*) filter (where cardinality(issues) > 0) with_issues,
                         round(avg(duration_seconds)) avg_sec from call_reviews where started_at > now() - interval '${d} days' ${f} group by sdr order by calls desc`),
        q<any>("crm", `select i issue, count(*) n from call_reviews, unnest(issues) i where started_at > now() - interval '${d} days' ${f} group by i order by n desc limit 12`),
        q<any>("crm", `select day, sdr, headline, points, calls_reviewed from training_points where day > current_date - ${d} ${f} order by day desc, sdr limit 20`),
        q<any>("crm", `select period, start_day, sdr, headline, points from training_summaries ${sdr ? `where sdr ilike ${lit("%" + sdr + "%")}` : ""} order by start_day desc limit 6`),
        q<any>("crm", `select count(*) unscanned, (select max(created_at) from call_reviews) last_scan from rc_calls c where c.started_at > now() - interval '3 days'
                         and c.duration_seconds >= 60 and c.recording_id is not null and not exists (select 1 from call_reviews r where r.rc_call_id = c.id)`),
      ]);
      return {
        data: { by_sdr: bySdr, top_issues: issues, daily_points: points, summaries, backlog: backlog[0],
                note: "Calls are transcribed and scanned by the nightly call-review job on Ron's computer (tools/call-review)." },
        panels: [
          { type: "table", title: `Team · last ${d}d`, columns: ["SDR", "Calls", "Booked", "With issues", "Avg sec"], rows: bySdr.map((r: any) => [r.sdr, r.calls, r.booked, r.with_issues, r.avg_sec]) },
          { type: "list", title: "Top issues", items: issues.map((i: any) => ({ title: i.issue.replace(/_/g, " "), sub: `${i.n} calls`, tone: "warn" as const })) },
          { type: "list", title: "Latest coaching", items: points.slice(0, 6).map((p: any) => ({ title: `${p.sdr}: ${p.headline}`, sub: (p.points || []).map((x: any) => x.title).join(" · "), tone: "info" as const })) },
        ],
      };
    },
  },

  {
    name: "call_samples",
    description: "Pull reviewed calls (summary, coaching, transcript excerpt) to study patterns and propose new ways to improve the calling team. Filter by SDR, outcome or issue.",
    input_schema: { type: "object", properties: { sdr: { type: "string" }, outcome: { type: "string" }, issue: { type: "string" }, days: { type: "number" }, limit: { type: "number" } } },
    run: async ({ sdr, outcome, issue, days, limit }) => {
      const rows = await q<any>("crm", `
        select started_at, sdr, outcome, issues, duration_seconds, summary, coaching, left(transcript, 1500) transcript
        from call_reviews where started_at > now() - interval '${Number(days) || 14} days'
          ${sdr ? `and sdr ilike ${lit("%" + sdr + "%")}` : ""} ${outcome ? `and outcome = ${lit(outcome)}` : ""} ${issue ? `and ${lit(issue)} = any(issues)` : ""}
          and transcript is not null order by started_at desc limit ${Math.min(Number(limit) || 8, 15)}`);
      return { data: rows, panels: [{ type: "list", title: `Call samples (${rows.length})`, items: rows.map((r: any) => ({ title: `${r.sdr} · ${r.outcome} · ${fmt(r.started_at)}`, sub: r.summary ?? (r.issues || []).join(", ") })) }] };
    },
  },

  {
    name: "inbox",
    description: "Website form and Google LSA leads that still need a reply or a call.",
    input_schema: { type: "object", properties: { include_handled: { type: "boolean" } } },
    run: async ({ include_handled }) => {
      const rows = await q<any>("crm", `
        select id, created_at, business_name, name, phone, city, service, channel, status, needs_reply, left(message, 200) message, outcome
        from web_leads ${include_handled ? "" : "where needs_reply and status in ('new','contacted')"} order by created_at desc limit 40`);
      return { data: rows, panels: [{ type: "table", title: `Inbox (${rows.length})`, columns: ["When", "Name", "Business", "Service", "City", "Status"],
        rows: rows.map((r: any) => [fmt(r.created_at), r.name, r.business_name, r.service, r.city, r.status]) }] };
    },
  },

  {
    name: "money",
    description: "What subcontractors owe from sold jobs (our split after parts), by company, unpaid only by default.",
    input_schema: { type: "object", properties: { include_paid: { type: "boolean" } } },
    run: async ({ include_paid }) => {
      const rows = await q<any>("crm", `
        select coalesce(s.name, '?') company, count(*) jobs, round(sum(coalesce(l.amount,0))) revenue,
               round(sum(greatest(coalesce(l.amount,0) - coalesce(l.parts_cost,0), 0) * coalesce(s.split_pct,50) / 100)) our_share,
               min(l.appointment_start)::date oldest
        from leads l left join technicians t on t.id = l.technician_id left join subcontractors s on s.id = t.subcontractor_id
        where l.status in ('sold','completed') and l.amount > 0 ${include_paid ? "" : "and coalesce(l.paid,false) = false"}
        group by 1 order by our_share desc nulls last`);
      return { data: rows, panels: [{ type: "table", title: include_paid ? "Sold jobs by company" : "Owed to you", columns: ["Company", "Jobs", "Revenue", "Your share", "Oldest"],
        rows: rows.map((r: any) => [r.company, r.jobs, money(r.revenue), money(r.our_share), r.oldest]) }] };
    },
  },

  {
    name: "calling_status",
    description: "AI calling platform overview: client accounts, active/paused runs with progress, today's and 7-day outcomes per account.",
    input_schema: { type: "object", properties: {} },
    run: async () => {
      const runs = await q<any>("portal", `
        select r.id, o.name org, r.name, r.status, r.kind, r.total_calls, r.created_at, l.name list,
          (select count(*) from calls c where c.run_id = r.id and c.status in ('ended','failed','skipped')) done,
          (select count(*) from calls c where c.run_id = r.id and c.outcome = 'appointment_booked') booked
        from calling_runs r join organizations o on o.id = r.org_id left join lead_lists l on l.id = r.list_id
        where r.status in ('queued','provisioning','running','paused') or r.created_at > now() - interval '2 days'
        order by r.created_at desc limit 20`);
      const perOrg = await q<any>("portal", `
        select o.name org, o.id org_id,
          count(c.*) filter (where c.dialed_at > now() - interval '1 day') calls_24h,
          count(c.*) filter (where c.dialed_at > now() - interval '1 day' and c.outcome = 'appointment_booked') booked_24h,
          count(c.*) filter (where c.dialed_at > now() - interval '7 days') calls_7d,
          count(c.*) filter (where c.dialed_at > now() - interval '7 days' and c.outcome = 'appointment_booked') booked_7d
        from organizations o left join calls c on c.org_id = o.id and c.dialed_at > now() - interval '7 days'
        group by o.id, o.name order by calls_7d desc`);
      return {
        data: { runs, per_account: perOrg },
        panels: [
          { type: "table", title: "Calling runs", columns: ["Account", "Run", "Status", "Progress", "Booked"],
            rows: runs.map((r: any) => [r.org, r.name, r.status, `${r.done}/${r.total_calls}`, r.booked]) },
          { type: "table", title: "Accounts · 7 days", columns: ["Account", "Calls 24h", "Booked 24h", "Calls 7d", "Booked 7d"],
            rows: perOrg.map((r: any) => [r.org, r.calls_24h, r.booked_24h, r.calls_7d, r.booked_7d]) },
        ],
      };
    },
  },

  {
    name: "calling_bookings",
    description: "Appointments the AI agents booked (outbound and inbound), with summary and whether a matching booking already exists in the CRM by phone.",
    input_schema: { type: "object", properties: { days: { type: "number", description: "Default 2" }, org: { type: "string", description: "Account name filter" } } },
    run: async ({ days, org }) => {
      const d = Number(days) || 2;
      const rows = await q<any>("portal", `
        select * from (
          select 'outbound' src, o.name org, c.dialed_at at_, coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'') person,
                 coalesce(c.confirmed_phone, l.phone_e164) phone, c.appointment_at_text appt, coalesce(c.home_address, l.address) address, c.project_needed, c.ai_summary
          from calls c join leads l on l.id = c.lead_id join organizations o on o.id = c.org_id
          where c.outcome = 'appointment_booked' and c.dialed_at > now() - interval '${d} days'
          union all
          select 'inbound', o.name, i.started_at, coalesce(i.first_name,'') || ' ' || coalesce(i.last_name,''), coalesce(i.confirmed_phone, i.caller_e164),
                 i.appointment_at_text, i.home_address, i.project_needed, i.ai_summary
          from inbound_calls i join organizations o on o.id = i.org_id
          where i.started_at > now() - interval '${d} days' and i.outcome = 'appointment_booked'
        ) x ${org ? `where org ilike ${lit("%" + org + "%")}` : ""} order by at_ desc limit 60`);
      const digits = [...new Set(rows.map((r: any) => String(r.phone || "").replace(/\D/g, "").slice(-10)).filter((s) => s.length === 10))];
      const inCrm = digits.length
        ? await q<any>("crm", `select right(regexp_replace(client_phone,'\\D','','g'),10) d from leads where right(regexp_replace(coalesce(client_phone,''),'\\D','','g'),10) in (${digits.map(lit).join(",")})`)
        : [];
      const set = new Set(inCrm.map((r: any) => r.d));
      const out = rows.map((r: any) => ({ ...r, in_crm: set.has(String(r.phone || "").replace(/\D/g, "").slice(-10)) }));
      return { data: out, panels: [{ type: "table", title: `AI bookings · ${d}d (${out.length})`, columns: ["When", "Account", "Person", "Appt", "Project", "In CRM"],
        rows: out.map((r: any) => [fmt(r.at_), r.org, r.person, r.appt, r.project_needed, r.in_crm ? "yes" : "NO"]) }] };
    },
  },

  {
    name: "calling_lists",
    description: "Lead lists in an AI calling account with how many leads can still be called.",
    input_schema: { type: "object", properties: { org: { type: "string", description: "Account name or id" } } },
    run: async ({ org }) => {
      const rows = await q<any>("portal", `
        select o.name org, o.id org_id, l.id list_id, l.name list, count(ld.*) leads,
               count(ld.*) filter (where not ld.do_not_call and ld.booked_at is null) callable
        from lead_lists l join organizations o on o.id = l.org_id left join leads ld on ld.list_id = l.id
        ${org ? `where o.name ilike ${lit("%" + org + "%")} or o.id::text = ${lit(org)}` : ""}
        group by o.name, o.id, l.id, l.name order by o.name, l.created_at desc`);
      const agents = await q<any>("portal", `select a.id, o.name org, a.label, a.is_default from agents a join organizations o on o.id = a.org_id order by o.name`);
      return { data: { lists: rows, agents }, panels: [{ type: "table", title: "Lead lists", columns: ["Account", "List", "Leads", "Callable"], rows: rows.map((r: any) => [r.org, r.list, r.leads, r.callable]) }] };
    },
  },

  {
    name: "run_control",
    description: "Pause, resume or cancel an AI calling run. Always needs Ron's confirmation.",
    input_schema: { type: "object", properties: { run_id: { type: "string" }, action: { type: "string", enum: ["pause", "resume", "cancel"] } }, required: ["run_id", "action"] },
    run: async ({ run_id, action }) => {
      const [r] = await q<any>("portal", `select r.name, r.status, o.name org from calling_runs r join organizations o on o.id = r.org_id where r.id = ${lit(run_id)}`);
      if (!r) throw new Error("Run not found");
      return pending("run_control", { run_id, action }, `${action[0].toUpperCase() + action.slice(1)} the "${r.name}" run for ${r.org} (now ${r.status})`);
    },
  },

  {
    name: "start_calling_run",
    description: "Start a new AI calling run on a lead list (only one manual run per account at a time). Always needs Ron's confirmation. Get ids from calling_lists.",
    input_schema: { type: "object", properties: { org_id: { type: "string" }, list_id: { type: "string" }, name: { type: "string" }, agent_id: { type: "string" } }, required: ["org_id", "list_id", "name"] },
    run: async ({ org_id, list_id, name, agent_id }) => {
      const [l] = await q<any>("portal", `select l.name, o.name org, (select count(*) from leads where list_id = l.id and not do_not_call and booked_at is null) callable
                                           from lead_lists l join organizations o on o.id = l.org_id where l.id = ${lit(list_id)} and o.id = ${lit(org_id)}`);
      if (!l) throw new Error("That list doesn't belong to that account");
      return pending("start_calling_run", { org_id, list_id, name, agent_id: agent_id || null }, `Start AI calling run "${name}" for ${l.org} on list "${l.name}" (${l.callable} callable leads)`);
    },
  },

  {
    name: "create_crm_booking",
    description: "Add a booking to the CRM (e.g. from an AI-booked call that isn't in the CRM yet). Needs confirmation. The CRM geocodes it later.",
    input_schema: {
      type: "object",
      properties: {
        client_name: { type: "string" }, client_phone: { type: "string" }, address: { type: "string" }, project_needed: { type: "string" },
        appointment_start: { type: "string", description: "ISO with offset" }, appointment_end: { type: "string" }, source_name: { type: "string" }, notes: { type: "string" },
      },
      required: ["client_name", "address"],
    },
    run: async (input) => pending("create_crm_booking", input, `Add CRM booking: ${input.client_name}, ${input.address}${input.appointment_start ? `, ${fmt(input.appointment_start)}` : ""}${input.project_needed ? `, ${input.project_needed}` : ""}`),
  },

  {
    name: "open_loops",
    description: "Ron's open loops across all his ventures (pulled from his Claude chats and projects, plus ones Jarvis added): things promised, waiting on, deadlines, unfinished work.",
    input_schema: { type: "object", properties: { project: { type: "string" }, include_closed: { type: "boolean" } } },
    run: async ({ project, include_closed }) => {
      let qb = crm().from("jarvis_items").select("id, kind, project, title, detail, due_date, priority, status, source_ref, updated_at").order("priority").order("due_date", { nullsFirst: false }).limit(60);
      if (!include_closed) qb = qb.eq("status", "open");
      if (project) qb = qb.ilike("project", `%${project}%`);
      const { data, error } = await qb;
      if (error) throw new Error(error.message);
      const { data: digest } = await crm().from("jarvis_digest").select("*").eq("id", 1).maybeSingle();
      return { data: { items: data, digest }, panels: [{ type: "list", title: `Open loops (${data?.length ?? 0})`,
        items: (data ?? []).map((l) => ({ title: l.title, sub: [l.project, l.kind, l.due_date && `due ${l.due_date}`].filter(Boolean).join(" · "), tone: l.priority === 1 ? "bad" : l.priority === 2 ? "warn" : "info" })) }] };
    },
  },

  {
    name: "save_loop",
    description: "Add or update an open loop / reminder / note for Ron (no confirmation needed). To close one, pass id and status 'done'.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string" }, title: { type: "string" }, project: { type: "string" }, detail: { type: "string" },
        kind: { type: "string", enum: ["open_loop", "deadline", "waiting_on", "idea", "note", "project"] },
        due_date: { type: "string" }, priority: { type: "number", enum: [1, 2, 3] },
        status: { type: "string", enum: ["open", "done", "dismissed", "snoozed"] }, snooze_until: { type: "string" },
      },
    },
    run: async ({ id, ...f }) => {
      const row: Record<string, unknown> = { ...f, updated_at: new Date().toISOString() };
      if (f.status === "done") row.done_at = new Date().toISOString();
      if (id) {
        const { data, error } = await crm().from("jarvis_items").update(row).eq("id", id).select().single();
        if (error) throw new Error(error.message);
        return { data };
      }
      if (!f.title) throw new Error("title required");
      const { data, error } = await crm().from("jarvis_items").insert({ ...row, source: "jarvis" }).select().single();
      if (error) throw new Error(error.message);
      return { data };
    },
  },

  {
    name: "insights",
    description:
      "Weak spots, risks, opportunities and ideas Jarvis found in background research, plus what research is running. Use for 'what did you find', 'any weak spots', 'ideas', 'updates since I was gone' (pass since).",
    input_schema: { type: "object", properties: {
      since: { type: "string", description: "ISO time — only findings created/updated after this" },
      category: { type: "string" }, include_closed: { type: "boolean" } } },
    run: async ({ since, category, include_closed }) => {
      let qb = crm().from("jarvis_insights").select("id, category, kind, title, finding, evidence, impact, impact_usd, action, priority, status, updated_at")
        .order("priority").order("updated_at", { ascending: false }).limit(25);
      if (!include_closed) qb = qb.eq("status", "open");
      if (since) qb = qb.gte("updated_at", since);
      if (category) qb = qb.eq("category", category);
      const { data, error } = await qb;
      if (error) throw new Error(error.message);
      const { data: research } = await crm().from("jarvis_research").select("id, topic, status, summary, created_at, finished_at")
        .order("created_at", { ascending: false }).limit(5);
      return {
        data: { insights: data, recent_research: research },
        panels: [{ type: "list", title: `Findings (${data?.length ?? 0})`, items: (data ?? []).map((i) => ({
          title: `${i.title}${i.impact_usd ? ` · ~$${Math.round(Number(i.impact_usd)).toLocaleString()}/mo` : ""}`,
          sub: `${i.finding}${i.action ? ` → ${i.action}` : ""}`,
          tone: i.priority === 1 ? "bad" : i.priority === 2 ? "warn" : "info" })) }],
      };
    },
  },

  {
    name: "update_insight",
    description: "Mark a finding as acted on or dismissed (no confirmation needed).",
    input_schema: { type: "object", properties: { id: { type: "string" }, status: { type: "string", enum: ["open", "acted", "dismissed"] } }, required: ["id", "status"] },
    run: async ({ id, status }) => {
      const { data, error } = await crm().from("jarvis_insights").update({ status, updated_at: new Date().toISOString() }).eq("id", id).select("title, status").single();
      if (error) throw new Error(error.message);
      return { data };
    },
  },

  {
    name: "start_research",
    description:
      "Kick off deep background research (runs for a few minutes while you keep talking; findings appear on the HUD and get announced). Use when Ron asks to look into / investigate / find weak spots or ideas, or when you notice something worth digging into. Give a specific topic.",
    input_schema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    run: async ({ topic }) => {
      const r = await fetch(`${selfOrigin()}/api/research`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-jarvis-internal": internalToken() },
        body: JSON.stringify({ topic, by: "jarvis" }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || `research failed to start (${r.status})`);
      return { data: { started: true, topic, note: "Running in the background; tell Ron you'll report back." } };
    },
  },

  {
    name: "set_reminder",
    description:
      "Schedule a Telegram reminder (to the team group or to Ron). It can include live sections pulled at send time: missed_calls, inbox (web/LSA leads needing reply), training (latest call coaching), schedule, followups. Use for 'remind the girls tomorrow at 9 about missed calls and website forms', 'every weekday at 8am post the inbox'. Times are Pacific.",
    input_schema: { type: "object", properties: {
      to: { type: "string", enum: ["team", "me", "here"], description: "team group, Ron's private chat, or the chat this was asked in (default)" },
      time: { type: "string", description: "HH:MM 24h Pacific, e.g. 09:00" },
      date: { type: "string", description: "YYYY-MM-DD for a one-time reminder (omit for 'next time this hour comes')" },
      repeat: { type: "string", enum: ["once", "daily", "weekdays"] },
      message: { type: "string", description: "Short note to include, e.g. 'Call back every missed call before 10am'" },
      include: { type: "array", items: { type: "string", enum: [...REPORT_KINDS] } },
      __chat: { type: "number" },
    }, required: ["time"] },
    run: async ({ to, time, date, repeat, message, include, __chat }) => {
      if (!/^\d{1,2}:\d{2}$/.test(String(time))) throw new Error("time must be HH:MM");
      const settings = async (k: string) => (await crm().from("jarvis_settings").select("value").eq("key", k).maybeSingle()).data?.value as number | undefined;
      const chat = to === "team" ? await settings("telegram_team_chat") : to === "me" ? await settings("telegram_owner_chat") : (__chat ?? (await settings("telegram_team_chat")));
      if (!chat) throw new Error(to === "me" ? "Ron's Telegram isn't paired yet" : "No team group is connected yet");
      const rep = repeat || "once";
      const { data: nextAt, error: e1 } = await crm().rpc("jarvis_next_at", { p_time: time, p_repeat: rep, p_after: new Date().toISOString(), p_date: date || null });
      if (e1 || !nextAt) throw new Error(e1?.message || "Couldn't work out when to send it");
      const { data, error } = await crm().from("jarvis_reminders").insert({
        chat_id: chat, message: message || "", include: (include || []).filter((k: string) => (REPORT_KINDS as readonly string[]).includes(k)),
        repeat: rep, time_local: time, next_at: nextAt, created_by: "jarvis",
      }).select("id, next_at, repeat, include, message").single();
      if (error) throw new Error(error.message);
      return { data: { scheduled: data, first_send_pacific: new Date(nextAt as string).toLocaleString("en-US", { timeZone: TZ, weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) } };
    },
  },

  {
    name: "list_reminders",
    description: "List scheduled Telegram reminders (team group and Ron's chat).",
    input_schema: { type: "object", properties: {} },
    run: async () => {
      const { data } = await crm().from("jarvis_reminders").select("id, repeat, time_local, next_at, include, message").eq("active", true).order("next_at");
      return { data, panels: [{ type: "list", title: `Reminders (${data?.length ?? 0})`, items: (data ?? []).map((r) => ({
        title: `${r.repeat} · ${String(r.time_local).slice(0, 5)} PT${r.message ? ` — ${r.message}` : ""}`,
        sub: `next ${fmt(r.next_at)}${r.include?.length ? ` · includes ${r.include.join(", ")}` : ""}`, tone: "info" as const })) }] };
    },
  },

  {
    name: "cancel_reminder",
    description: "Stop a scheduled reminder (get its id from list_reminders).",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    run: async ({ id }) => {
      const { data, error } = await crm().from("jarvis_reminders").update({ active: false }).eq("id", id).select("id").single();
      if (error) throw new Error(error.message);
      return { data: { cancelled: data.id } };
    },
  },

  {
    name: "team_report",
    description: "Live team report text: missed_calls, inbox, training, schedule, followups — the same content reminders send.",
    input_schema: { type: "object", properties: { include: { type: "array", items: { type: "string", enum: [...REPORT_KINDS] } } }, required: ["include"] },
    run: async ({ include }) => {
      const text = await teamReport(include || []);
      return { data: text, panels: [{ type: "text", title: "Team report", body: text }] };
    },
  },
];

/* ------------------------------------------------------------------ *
 * Confirmed actions
 * ------------------------------------------------------------------ */
export async function executeConfirmed(tool: string, args: Record<string, any>): Promise<unknown> {
  await log("confirm", { tool, args });
  switch (tool) {
    case "update_lead":
      return applyLeadUpdate(args.lead_id, args.changes);
    case "run_control": {
      const { data, error } = await portal().rpc("jarvis_run_action", { p_run: args.run_id, p_action: args.action });
      if (error) throw new Error(error.message);
      return { new_status: data };
    }
    case "start_calling_run": {
      const { data, error } = await portal().rpc("jarvis_start_list_run", { p_org: args.org_id, p_name: args.name, p_list: args.list_id, p_agent: args.agent_id });
      if (error) throw new Error(error.message);
      return { run_id: data };
    }
    case "create_crm_booking": {
      const { data, error } = await crm().from("leads").insert({
        client_name: args.client_name, client_phone: args.client_phone ?? null, address: args.address, project_needed: args.project_needed ?? null,
        appointment_start: args.appointment_start ?? null, appointment_end: args.appointment_end ?? null,
        source_name: args.source_name ?? "AI calling", notes: args.notes ?? null, sdr_name: "Jarvis", status: "booked",
      }).select("id").single();
      if (error) throw new Error(error.message);
      return { lead_id: data.id };
    }
    default:
      throw new Error(`Unknown action ${tool}`);
  }
}

async function applyLeadUpdate(lead_id: string, changes: Record<string, unknown>) {
  const { data, error } = await crm().from("leads").update({ ...changes, updated_at: new Date().toISOString() })
    .eq("id", lead_id).select("id, client_name, status, technician_id, appointment_start, follow_up_date").single();
  if (error) throw new Error(error.message);
  await log("action", { tool: "update_lead", lead_id, changes });
  return data;
}

/* ------------------------------------------------------------------ */
/** Table, plus a map whenever the rows carry coordinates. */
function autoPanels(title: string, rows: Record<string, any>[]): Panel[] {
  const geo = rows.filter((r) => Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lng)) && r.lat !== null);
  const label = (r: Record<string, any>) => [r.client_name ?? r.name ?? r.client ?? "", r.appt ?? r.t ?? r.time ?? "", r.tech ?? ""].filter(Boolean).join(" · ") || "•";
  const out: Panel[] = [];
  if (geo.length) out.push(mapPanel(title, geo.map((r) => ({ lat: Number(r.lat), lng: Number(r.lng), label: label(r), kind: r.tech === "UNASSIGNED" || r.technician_id === null ? "target" : "job" }))));
  out.push(tablePanel(title, rows.map(({ lat, lng, geom, ...rest }) => rest)));
  return out;
}

function tablePanel(title: string, rows: Record<string, unknown>[]): Panel {
  const cols = rows.length ? Object.keys(rows[0]).slice(0, 8) : [];
  return {
    type: "table", title: `${title} (${rows.length})`, columns: cols,
    rows: rows.slice(0, 100).map((r) => cols.map((c) => { const v = r[c]; return v === null || v === undefined ? null : typeof v === "object" ? JSON.stringify(v).slice(0, 80) : (v as any); })),
  };
}

function mapPanel(title: string, points: { lat: number; lng: number; label: string; kind: "target" | "anchor" | "job" | "lead" }[], lines: [number, number, number, number][] = []): Panel {
  return { type: "map", title, points: points.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)), lines };
}

export const TOOL_SPECS = TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
export const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
