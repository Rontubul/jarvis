# J.A.R.V.I.S.

Ron's voice operations HUD over the **dispatch CRM** (Supabase `dispatch-crm`) and the **AI calling portal** (Supabase `ai-calling-portal`).

- **Screen**: Iron Man–style HUD with an arc-reactor core, live panels (ops, AI calling runs, open loops), activity log, and holographic result cards (tables, lists, maps).
- **Voice**: free. Chrome/Edge speech recognition listens continuously for "Jarvis …" (no wake word needed for ~9 s after he answers). The browser's own speech synthesis talks back (prefers "Google UK English Male"). No per-minute fees; only Claude tokens per request.
- **Brain**: Claude (`claude-sonnet-5-5`, override with `JARVIS_MODEL`) with 22 tools: briefing, bookings search/update, dispatch matcher, schedule map, slot suggestions, phones & missed calls, call-team training and call samples, inbox, money owed, AI calling status/bookings/lists, run pause/resume/cancel/start, CRM booking creation, open loops.
- **Safety**: reads and small edits run immediately. Assigning techs, moving appointments, money fields, AI-run control and new bookings come back as a signed pending action that needs Confirm (button or "Jarvis, confirm"). It never emails or texts customers and never deletes.
- **Telegram**: the same brain over Telegram, paired to Ron's chat only, with Confirm/Cancel buttons.
- **Context from Claude chats**: the scheduled task "Jarvis chat scanner" (6×/day) reads Ron's recent Claude chats and memory, then writes open loops to `jarvis_items` and a summary to `jarvis_digest`. Jarvis reads both.

## Deploy (Vercel)
Import this repo as a new Vercel project (Framework preset: **Other**, no build command). Environment variables:

| Key | Value |
|---|---|
| `ANTHROPIC_API_KEY` | console.anthropic.com → API keys |
| `CRM_SERVICE_ROLE_KEY` | Supabase → dispatch-crm → Project Settings → API keys → `service_role` (secret) |
| `PORTAL_SERVICE_ROLE_KEY` | Supabase → ai-calling-portal → same place |
| `TELEGRAM_BOT_TOKEN` | optional: from @BotFather |
| `JARVIS_OWNER_EMAILS` | optional, default `rontubul@gmail.com` |

Sign in with your dispatch-CRM login. Click **TELEGRAM** in the top bar to connect the bot.

## Database pieces (already applied)
- Both projects: `jarvis_query(q, max_rows)` is read-only SQL for the service role only. It runs SELECT/WITH only in a read-only transaction with an 8 s timeout, and secret columns are blocked.
- Portal: `jarvis_run_action(run, action)` and `jarvis_start_list_run(org, name, list, agent)` are service-role-only wrappers around the portal's own `set_run_state` / `start_run_for_list` that act as the org owner.
- CRM: `jarvis_dispatch_matches(days, radius_miles)`, plus the tables `jarvis_items`, `jarvis_digest`, `jarvis_log`, `jarvis_settings`, `jarvis_pending`, `jarvis_tg_messages` (RLS on, service role only).
