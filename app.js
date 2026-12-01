import { createClient } from "https://esm.sh/@supabase/supabase-js@2.119.2";

/* ================================================================== *
 *  J.A.R.V.I.S. HUD — voice in (browser speech recognition, free),
 *  voice out (browser speech synthesis, free), Claude does the thinking.
 * ================================================================== */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmtTime = (d = new Date()) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

const state = {
  sb: null,
  token: null,
  history: JSON.parse(sessionStorage.getItem("jarvis_history") || "[]"),
  mode: "standby", // standby | listening | thinking | speaking
  muted: false,
  voiceOn: localStorage.getItem("jarvis_voice") !== "off",
  followUpUntil: 0,
  busy: false,
  pending: new Map(),
  seen: null,
  level: 0,
  spokenText: "",
  echoUntil: 0,
  ducked: 0,
  audioStart: 0,
  lastSpokeAt: 0,
  vadEcho: 0.05,
  duckTimer: null,
  wakeWord: localStorage.getItem("jarvis_wake") === "on",
  bargeIn: localStorage.getItem("jarvis_barge") !== "off",
};

/* ------------------------------ auth ------------------------------ */
async function init() {
  const cfg = await fetch("/api/config").then((r) => r.json());
  if (cfg.missing?.length) addActivity("alert", `Setup: add ${cfg.missing.join(", ")} in Vercel`);
  state.cloudVoice = !!cfg.cloudVoice;
  state.sb = createClient(cfg.crmUrl, cfg.crmAnonKey, { auth: { persistSession: true, storageKey: "jarvis-auth" } });
  const { data } = await state.sb.auth.getSession();
  state.sb.auth.onAuthStateChange((_e, session) => { state.token = session?.access_token ?? null; });
  if (data.session) { state.token = data.session.access_token; showBoot(); }
  else $("login").classList.remove("hidden");
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-err").textContent = "";
  const { data, error } = await state.sb.auth.signInWithPassword({ email: $("login-email").value.trim(), password: $("login-pass").value });
  if (error) return ($("login-err").textContent = error.message);
  state.token = data.session.access_token;
  $("login").classList.add("hidden");
  showBoot();
});

async function api(path, opts = {}) {
  const { data } = await state.sb.auth.getSession();
  state.token = data.session?.access_token ?? state.token;
  const res = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${state.token}`, "content-type": "application/json" } });
  if (res.status === 401) { $("login").classList.remove("hidden"); throw new Error("Signed out"); }
  return res;
}

function showBoot() {
  const hasSR = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  $("boot-note").textContent = hasSR ? "Click to bring Jarvis online — mic and voice start after this." : "Voice input needs Chrome or Edge. You can still type, and Jarvis will still speak.";
  $("boot").classList.remove("hidden");
}

$("boot-btn").addEventListener("click", async () => {
  $("boot").classList.add("hidden");
  speechSynthesis.getVoices();
  startMeter();
  startRecognition();
  pulse();
  setInterval(pulse, 45_000);
  const lastSeen = Number(localStorage.getItem("jarvis_last_seen") || 0);
  const away = Date.now() - lastSeen;
  if (!lastSeen || away > 20 * 60_000) {
    const since = lastSeen ? new Date(lastSeen).toISOString() : new Date(Date.now() - 24 * 3600_000).toISOString();
    ask(`I just got back${lastSeen ? ` (last here ${new Date(lastSeen).toLocaleString()})` : ""}. Give me the update: what changed and what you found since ${since} — urgent things first.`, { silentHeard: true });
  } else {
    say("Back online, sir.");
  }
  setInterval(() => localStorage.setItem("jarvis_last_seen", String(Date.now())), 60_000);
  localStorage.setItem("jarvis_last_seen", String(Date.now()));
});

/* ------------------------------ voice out ------------------------------ */
// Two engines: a natural cloud voice (when OPENAI_API_KEY is set on the server) and the browser's own voices.
// In Microsoft Edge the browser voices include free "Natural" neural voices, far less robotic than Chrome's.
let voice = null;
function pickVoice() {
  const vs = speechSynthesis.getVoices();
  const prefs = [
    /Microsoft (Ryan|Thomas|Oliver|Alfie|Elliot).*Natural.*United Kingdom/i, /Microsoft (Ryan|Thomas).*Natural/i,
    /Microsoft (Andrew|Brian|Guy|Christopher|Eric).*Natural/i, /Natural.*en-GB/i, /Natural/i,
    /^Daniel/i, /Google UK English Male/i, /Microsoft George/i, /en-GB/i,
  ];
  for (const p of prefs) { const v = vs.find((x) => p.test(`${x.name} ${x.lang}`)); if (v) return v; }
  return vs.find((v) => v.lang?.startsWith("en")) || null;
}
speechSynthesis.onvoiceschanged = () => { voice = pickVoice(); };

let speakQueue = 0, playing = false, currentAudio = null, currentEnd = null, audioCtx = null, voiceGen = 0;
const playQ = [];

function speakChunk(text) {
  text = String(text || "").replace(/[*_#`]/g, "").trim();
  if (!state.voiceOn || !text) return;
  speakQueue++;
  if (!state.ducked) setMode("speaking");
  state.spokenText = (state.spokenText + " " + text).slice(-500);
  if (state.cloudVoice) {
    // fetch right away (in parallel with earlier sentences), play in order
    const blob = api("/api/tts", { method: "POST", body: JSON.stringify({ text }) })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error("voice"))));
    blob.catch(() => {});
    playQ.push({ text, blob });
    if (!playing) playNext();
  } else {
    const g = voiceGen;
    browserSpeak(text).then(() => { if (g === voiceGen) speechDone(); });
  }
}

async function playNext() {
  const item = playQ.shift();
  if (!item) { playing = false; return; }
  playing = true;
  const g = voiceGen;
  try {
    const b = await item.blob;
    if (g !== voiceGen) return;
    const url = URL.createObjectURL(b);
    const a = new Audio(url);
    currentAudio = a;
    hookVoiceMeter(a);
    const ended = new Promise((res) => { currentEnd = res; a.onended = a.onerror = res; });
    a.onplaying = markAudioStart;
    if (!state.ducked) await a.play();
    await ended;
    URL.revokeObjectURL(url);
  } catch {
    if (g === voiceGen && state.voiceOn) await browserSpeak(item.text); // cloud voice failed: fall back
  }
  if (g !== voiceGen) return; // interrupted: a newer reply owns the queue now
  currentAudio = null; currentEnd = null;
  speechDone();
  playNext();
}

function browserSpeak(text) {
  return new Promise((res) => {
    const u = new SpeechSynthesisUtterance(text);
    u.voice = voice || pickVoice();
    const natural = /Natural|Neural/i.test(u.voice?.name || "");
    u.rate = natural ? 1.0 : 0.96;
    u.pitch = natural ? 1.0 : 0.95;
    u.onstart = markAudioStart;
    u.onend = u.onerror = () => res();
    speechSynthesis.speak(u);
  });
}

function hookVoiceMeter(a) {
  try {
    audioCtx = audioCtx || new AudioContext();
    const src = audioCtx.createMediaElementSource(a);
    const an = audioCtx.createAnalyser();
    an.fftSize = 256;
    src.connect(an); an.connect(audioCtx.destination);
    state.voiceAn = an;
  } catch { state.voiceAn = null; }
}

function markAudioStart() { if (!state.audioStart) state.audioStart = performance.now(); }
function speechDone() {
  speakQueue = Math.max(0, speakQueue - 1);
  if (speakQueue === 0 && !state.busy) afterSpeaking();
}
function afterSpeaking() {
  state.audioStart = 0;
  state.lastSpokeAt = Date.now();
  state.echoUntil = Date.now() + 2500; // late recognition of his last words
  state.followUpUntil = Date.now() + 20000; // keep the conversation going without saying "Jarvis"
  state.voiceAn = null;
  state.ducked = 0;
  clearTimeout(state.duckTimer);
  setMode("standby");
  resumeRecognition();
}
function haltVoice() {
  voiceGen++;
  playing = false;
  playQ.length = 0;
  speakQueue = 0;
  state.audioStart = 0;
  state.ducked = 0;
  clearTimeout(state.duckTimer);
  if (currentAudio) { try { currentAudio.pause(); } catch {} }
  if (currentEnd) { currentEnd(); currentEnd = null; }
  currentAudio = null;
  speechSynthesis.cancel();
}
function stopSpeaking() { haltVoice(); if (!state.busy) afterSpeaking(); }
function say(text) { $("said").textContent = text; speakChunk(text); if (!state.voiceOn) afterSpeaking(); }

/* Interrupting: the moment your voice is louder than his leak into the mic, he pauses (ducks) and listens.
   If real words from you come through, he stops for good and takes your request; if it was just a noise, he carries on. */
function duck() {
  if (state.ducked || speakQueue === 0) return;
  state.ducked = Date.now();
  if (currentAudio) { try { currentAudio.pause(); } catch {} } else speechSynthesis.pause();
  setMode("listening");
  $("heard").textContent = "…";
  clearTimeout(state.duckTimer);
  state.duckTimer = setTimeout(unduck, 1800);
}
function unduck() {
  if (!state.ducked) return;
  state.ducked = 0;
  state.vadEcho = Math.min(0.6, (state.vadEcho || 0.05) * 1.5); // that was a noise: need louder next time
  if ($("heard").textContent === "…") $("heard").textContent = "";
  if (speakQueue > 0) {
    if (currentAudio) currentAudio.play().catch(() => {}); else speechSynthesis.resume();
    setMode("speaking");
  }
}
/** You really are talking over him: he stops for good and listens to you. */
function bargeIn() {
  if (!speakQueue && !state.ducked) return;
  haltVoice();
  state.followUpUntil = Date.now() + 20000;
  state.echoUntil = Date.now() + 800;
  setMode("listening");
  addActivity("info", "Interrupted — listening");
}

// Speak streamed text sentence by sentence so Jarvis starts talking right away.
function makeSentenceSpeaker() {
  let buf = "";
  return {
    push(delta) {
      buf += delta;
      const m = buf.match(/^([\s\S]*?[.!?])(\s+)([\s\S]*)$/);
      if (m && m[1].length > 12) { speakChunk(m[1]); buf = m[3]; }
    },
    flush() { if (buf.trim()) speakChunk(buf); buf = ""; },
  };
}

/* ------------------------------ voice in ------------------------------ */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, recWanted = false, recPaused = false, recRunning = false;

function startRecognition() {
  if (!SR) { $("mic-state").textContent = "NO MIC (use Chrome/Edge)"; return; }
  rec = new SR();
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  rec.lang = "en-US";
  recWanted = true;
  rec.onstart = () => { recRunning = true; updateMicPill(); };
  // Chrome ends recognition after silences/timeouts: restart at once so nothing you say is lost.
  rec.onend = () => { recRunning = false; updateMicPill(); if (recWanted && !recPaused && !state.muted) restartRec(); };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") { $("mic-state").textContent = "MIC BLOCKED"; recWanted = false; }
  };
  rec.onresult = onSpeech;
  restartRec();
}
function restartRec() { if (recRunning) return; try { rec.start(); } catch { setTimeout(() => { try { if (!recRunning) rec.start(); } catch {} }, 120); } }

function onSpeech(e) {
  let interim = "", final = "";
  for (let i = e.resultIndex; i < e.results.length; i++) {
    const t = e.results[i][0].transcript;
    if (e.results[i].isFinal) final += t; else interim += t;
  }
  const heardNow = (final || interim).trim();
  if (!heardNow) return;
  const jarvisTalking = speakQueue > 0 || state.ducked || Date.now() < state.echoUntil;

  if (jarvisTalking) {
    // The mic also hears Jarvis: ignore anything that is just his own words coming back.
    if (isEcho(heardNow)) return;
    const n = contentWords(heardNow).length;
    const urgent = /\b(stop|wait|hold on|hang on|enough|quiet|no|actually)\b/i.test(heardNow) || !!findWake(heardNow);
    // While he's paused for you, one real word is enough. While he's still talking, need a bit more.
    if (state.ducked ? n >= 1 || urgent : urgent || n >= 2) bargeIn();
    else return;
  }

  if (interim && isAwake(interim)) { $("heard").textContent = interim; if (state.mode !== "thinking") setMode("listening"); }
  if (final) handleUtterance(final.trim());
}

const STOP = new Set("a an the and or but so to of in on at for with is are was were be it its it's i you he she we they this that these those there here what which who how do does did can could would should will just yeah yes ok okay oh um uh like me my your our".split(" "));
function words(t) { return String(t || "").toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean); }
function contentWords(t) { return words(t).filter((w) => !STOP.has(w)); }
/** True when what the mic heard is mostly words Jarvis just said (his voice leaking into the mic). */
function isEcho(heard) {
  const h = contentWords(heard);
  if (!h.length) return words(heard).length < 3; // only filler words: treat as noise unless it's a real phrase
  const spoken = new Set(contentWords(state.spokenText));
  const hits = h.filter((w) => spoken.has(w)).length;
  return hits / h.length >= 0.7;
}
// "Jarvis" as speech recognition tends to hear it. Weak sound-alikes only count at the start or after "hey/ok".
const WAKE_STRONG = "jarvis|jarviss|jervis|jarvus|jarvas|javis|jarvi|jarv";
const WAKE_WEAK = "travis|davis|garvis|charvis|service|harvis|chavis|jaivis|jarvie";
const WAKE_RE = new RegExp(`\\b(?:hey|hi|hello|ok|okay|yo|ah|oi)\\s+(?:${WAKE_STRONG}|${WAKE_WEAK})\\b[,.!?]?\\s*|\\b(?:${WAKE_STRONG})\\b[,.!?]?\\s*`, "i");
function findWake(text) { return String(text || "").match(WAKE_RE); }
function isAwake(text) {
  return !state.wakeWord || Date.now() < state.followUpUntil || !!findWake(text);
}
function pauseRecognition() { if (!rec) return; recPaused = true; try { rec.abort(); } catch {} updateMicPill(); }
function resumeRecognition() { if (!rec || state.muted) return; recPaused = false; restartRec(); updateMicPill(); }
function updateMicPill() {
  const p = $("mic-state");
  if (!SR) return;
  if (state.muted) { p.textContent = "MUTED"; p.className = "pill warn"; }
  else if (recPaused || !recRunning) { p.textContent = "MIC …"; p.className = "pill"; }
  else { p.textContent = "LISTENING"; p.className = "pill on"; }
}

const YES = /^(yes|yeah|yep|confirm(ed)?|do it|go ahead|proceed|approved?|affirmative|make it so)\b/i;
const NO = /^(no|nope|cancel|don't|do not|stop|negative|never ?mind)\b/i;

function handleUtterance(text) {
  if (!text) return;
  const wake = findWake(text);
  if (!wake && !isAwake(text)) return; // background conversation — ignore
  let cmd = wake ? text.slice(wake.index + wake[0].length).trim() : text;
  if (wake && !cmd && wake.index > 0) cmd = text.slice(0, wake.index).replace(/[,\s]+$/, "").trim(); // "what do you think, Jarvis"
  if (!wake && contentWords(cmd).length === 0 && words(cmd).length < 2) return; // "uh", "hmm"
  if (!wake && Date.now() - (state.lastSpokeAt || 0) < 6000 && isEcho(cmd)) return; // his own words, heard late
  if (state.busy && !wake && words(cmd).length < 2) return; // a stray word shouldn't cancel what he's working on
  if (/^(stop|quiet|shut up|enough|wait|hold on|hang on|never ?mind|ok that's enough)\W*$/i.test(cmd)) { cancelAsk(); return stopSpeaking(); }
  if (state.pending.size && YES.test(cmd)) return confirmLatest(true);
  if (state.pending.size && NO.test(cmd)) return confirmLatest(false);
  if (!cmd || /^(are you there|you there|you up|wake up)\W*$/i.test(cmd)) {
    if (state.busy) return;
    state.followUpUntil = Date.now() + 20000;
    $("heard").textContent = "";
    const hi = ["Yes, sir?", "Sir?", "At your service.", "I'm here.", "Go ahead."];
    say(hi[Math.floor(Math.random() * hi.length)]);
    return;
  }
  ask(cmd);
}

/* ------------------------------ mic meter: drives the core + voice interruption ------------------------------ */
async function startMeter() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } });
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    // voice band only (cuts hum and hiss)
    const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 120;
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 3800;
    ctx.createMediaStreamSource(stream).connect(hp); hp.connect(lp); lp.connect(an);
    const buf = new Uint8Array(an.fftSize);
    let last = performance.now(), over = 0, quiet = 0.03;
    state.vadEcho = 0.05;
    const tick = (now) => {
      const dt = Math.min(100, now - last); last = now;
      an.getByteTimeDomainData(buf);
      let s = 0;
      for (const v of buf) s += ((v - 128) / 128) ** 2;
      const lvl = Math.min(1, Math.sqrt(s / buf.length) * 4);
      state.level = lvl;
      const since = state.audioStart ? now - state.audioStart : -1;
      if (speakQueue > 0 && since >= 0 && since < 900) {
        // first moments of his voice: learn how loud it leaks into your mic
        state.vadEcho = Math.max(state.vadEcho * 0.92, lvl);
        over = 0;
      } else if (speakQueue > 0 && since >= 900 && !state.ducked && !state.muted && state.bargeIn) {
        // then react when your voice is clearly louder than his leak
        if (lvl < state.vadEcho * 1.5) state.vadEcho = state.vadEcho * 0.98 + lvl * 0.02;
        const thr = Math.max(quiet * 3, state.vadEcho * 2.0, 0.12);
        over = lvl > thr ? over + dt : Math.max(0, over - dt * 0.6);
        if (over > 200) { over = 0; duck(); }
      } else {
        over = 0;
        if (speakQueue === 0) quiet = quiet * 0.995 + lvl * 0.005; // room noise when nobody's talking
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  } catch { /* no mic meter; recognition may still work */ }
}

/* ------------------------------ conversation ------------------------------ */
let askGen = 0, askCtl = null;
function cancelAsk() {
  if (!state.busy) return;
  askGen++;
  try { askCtl?.abort(); } catch {}
  state.busy = false;
  // drop the unanswered question so the history stays clean
  if (state.history[state.history.length - 1]?.role === "user") state.history.pop();
}
async function ask(text, { silentHeard = false } = {}) {
  if (state.busy) cancelAsk(); // you changed your mind mid-answer: drop the old request
  const myGen = ++askGen;
  askCtl = new AbortController();
  state.busy = true;
  state.spokenText = "";
  state.followUpUntil = Date.now() + 30000; // you can correct him while he works, no wake word needed
  stopSpeakingQuiet();
  archiveTurn();
  clearStage();
  $("heard").textContent = silentHeard ? "" : `“${text}”`;
  $("said").textContent = "";
  setMode("thinking");
  state.history.push({ role: "user", content: text });
  const speaker = makeSentenceSpeaker();
  let reply = "";
  const tools = new Map();
  try {
    const res = await api("/api/chat", { method: "POST", signal: askCtl.signal, body: JSON.stringify({ messages: state.history.slice(-24) }) });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (myGen !== askGen) { try { reader.cancel(); } catch {} return; }
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (myGen !== askGen) break;
        if (ev.type === "text") { reply += ev.delta; $("said").textContent = reply; speaker.push(ev.delta); }
        else if (ev.type === "tool_start") tools.set(ev.id, addActivity("run", toolLabel(ev.name, ev.input)));
        else if (ev.type === "tool_done") finishActivity(tools.get(ev.id), ev.ok, ev.error);
        else if (ev.type === "panel") showPanel(ev.panel);
        else if (ev.type === "pending") showConfirm(ev.pending);
        else if (ev.type === "error") throw new Error(ev.error);
      }
    }
    speaker.flush();
    state.history.push({ role: "assistant", content: reply.trim() || "(done)" });
  } catch (e) {
    if (myGen !== askGen || e.name === "AbortError") return; // interrupted on purpose
    const msg = `I hit a problem: ${e.message}`;
    $("said").textContent = msg;
    speakChunk(msg);
    state.history.pop();
    addActivity("err", e.message);
  } finally {
    if (myGen !== askGen) return;
    state.busy = false;
    sessionStorage.setItem("jarvis_history", JSON.stringify(state.history.slice(-30)));
    if (speakQueue === 0) afterSpeaking();
  }
}
function archiveTurn() {
  const heard = $("heard").textContent.trim(), said = $("said").textContent.trim();
  const h = $("history");
  if (heard) h.insertAdjacentHTML("beforeend", `<div class="turn me"><span class="who">YOU</span>${esc(heard.replace(/^“|”$/g, ""))}</div>`);
  if (said) h.insertAdjacentHTML("beforeend", `<div class="turn"><span class="who">JARVIS</span>${esc(said)}</div>`);
  while (h.children.length > 4) h.firstElementChild.remove();
}
function clearStage() {
  $("stage").innerHTML = "";
  document.body.classList.remove("has-stage");
}
function stopSpeakingQuiet() { haltVoice(); }

$("cmd").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("cmd-input").value.trim();
  if (!v) return;
  $("cmd-input").value = "";
  if (state.pending.size && YES.test(v)) return confirmLatest(true);
  if (state.pending.size && NO.test(v)) return confirmLatest(false);
  ask(v);
});
$("core-wrap").addEventListener("click", () => {
  if (state.mode === "speaking") return stopSpeaking();
  state.followUpUntil = Date.now() + 10000;
  $("heard").textContent = "Listening…";
  setMode("listening");
});

const TOOL_NAMES = {
  briefing: "Running full status sweep", query_crm: "Querying CRM", query_calling: "Querying AI calling DB", find_leads: "Searching bookings",
  lead_details: "Pulling lead file", update_lead: "Updating booking", dispatch_check: "Scanning dispatch map", schedule: "Loading schedule",
  suggest_times: "Computing best slots", phone_report: "Reading phone system", training_report: "Reviewing call team", call_samples: "Studying call recordings",
  inbox: "Checking inbox", money: "Tallying balances", calling_status: "Checking AI calling runs", calling_bookings: "Collecting AI bookings",
  calling_lists: "Listing lead lists", run_control: "Preparing run control", start_calling_run: "Preparing new run", create_crm_booking: "Drafting booking",
  open_loops: "Reviewing open loops", save_loop: "Saving to memory",
  insights: "Reviewing findings", update_insight: "Updating finding", start_research: "Starting background research",
};
function toolLabel(name, input) {
  const base = TOOL_NAMES[name] || name;
  if (name === "find_leads" && input?.text) return `${base}: ${input.text}`;
  if (name === "schedule" && input?.date) return `${base} ${input.date}`;
  return base;
}

/* ------------------------------ confirmations ------------------------------ */
function showConfirm(p) {
  const id = Math.random().toString(36).slice(2);
  const el = document.createElement("div");
  el.className = "glass confirm";
  el.innerHTML = `<h4>AUTHORIZATION REQUIRED</h4><p>${esc(p.summary)}</p><div class="row"><button class="btn">Cancel</button><button class="btn amber solid">Confirm</button></div>`;
  const [no, yes] = el.querySelectorAll("button");
  no.onclick = () => resolveConfirm(id, false);
  yes.onclick = () => resolveConfirm(id, true);
  $("confirms").appendChild(el);
  state.pending.set(id, { ...p, el });
}
function confirmLatest(ok) {
  const ids = [...state.pending.keys()];
  if (ids.length) resolveConfirm(ids[ids.length - 1], ok);
}
async function resolveConfirm(id, ok) {
  const p = state.pending.get(id);
  if (!p) return;
  state.pending.delete(id);
  p.el.remove();
  if (!ok) {
    state.history.push({ role: "assistant", content: `(Ron cancelled: ${p.summary})` });
    say("Understood. Cancelled.");
    return;
  }
  const a = addActivity("run", `Executing: ${p.summary}`);
  try {
    const r = await api("/api/confirm", { method: "POST", body: JSON.stringify({ token: p.token }) }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error);
    finishActivity(a, true);
    state.history.push({ role: "assistant", content: `(Confirmed and done: ${p.summary}. Result: ${JSON.stringify(r.result)})` });
    say("Done, sir.");
    pulse();
  } catch (e) {
    finishActivity(a, false, e.message);
    state.history.push({ role: "assistant", content: `(Tried but failed: ${p.summary} — ${e.message})` });
    say(`That didn't go through. ${e.message}`);
  }
}

/* ------------------------------ panels ------------------------------ */
const panels = [];
function showPanel(p) {
  if (!p) return;
  if ((p.type === "table" && !p.rows?.length) || (p.type === "list" && !p.items?.length) || (p.type === "map" && !p.points?.length)) return;
  const el = document.createElement("div");
  el.className = "glass panel" + (p.type === "map" || p.type === "table" ? " wide" : "");
  el.innerHTML = `<h3>${esc(p.title)}</h3><button class="x" title="Close">×</button>`;
  el.querySelector(".x").onclick = () => { el.remove(); if (!$("stage").children.length) document.body.classList.remove("has-stage"); };
  const body = document.createElement("div");
  body.className = "body";
  el.appendChild(body);
  if (p.type === "stats") {
    body.className = "body tiles";
    body.innerHTML = p.items.map((i) => `<div class="tile ${i.tone || ""}"><div class="v">${esc(i.value)}</div><div class="l">${esc(i.label)}</div></div>`).join("");
  } else if (p.type === "table") {
    body.innerHTML = `<table><thead><tr>${p.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${p.rows
      .map((r) => `<tr>${r.map((c) => `<td>${esc(c ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  } else if (p.type === "list") {
    body.innerHTML = p.items.map((i) => `<div class="li ${i.tone || ""}"><div class="t">${esc(i.title)}</div>${i.sub ? `<div class="s">${esc(i.sub)}</div>` : ""}</div>`).join("");
  } else if (p.type === "text") {
    body.innerHTML = `<pre>${esc(p.body)}</pre>`;
  } else if (p.type === "map") {
    body.className = "body map";
  }
  const stage = $("stage");
  stage.prepend(el);
  document.body.classList.add("has-stage");
  panels.unshift(el);
  while (stage.children.length > 6) stage.lastElementChild.remove();
  // maps first, then tables, then the small cards
  const rank = (n) => (n.querySelector(".map") ? 0 : n.querySelector("table") ? 1 : 2);
  [...stage.children].sort((a, b) => rank(a) - rank(b)).forEach((n) => stage.appendChild(n));
  if (p.type === "map") requestAnimationFrame(() => { drawMap(body, p); $("stage").scrollTop = 0; });
}

function drawMap(el, p) {
  if (!window.L) { el.textContent = "Map library failed to load."; return; }
  const map = L.map(el, { zoomControl: true, attributionControl: true });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "© OpenStreetMap contributors", maxZoom: 19,
  }).addTo(map);
  const colors = { target: "#ffb547", anchor: "#3ef2ff", job: "#3ef2ff", lead: "#ffffff" };
  const pts = [];
  for (const pt of p.points) {
    const m = L.circleMarker([pt.lat, pt.lng], {
      radius: pt.kind === "target" ? 9 : 6, color: colors[pt.kind] || "#3ef2ff", weight: 2,
      fillColor: colors[pt.kind] || "#3ef2ff", fillOpacity: pt.kind === "target" ? 0.55 : 0.3,
    }).addTo(map);
    m.bindTooltip(esc(pt.label));
    pts.push([pt.lat, pt.lng]);
  }
  for (const [a, b, c, d] of p.lines || []) L.polyline([[a, b], [c, d]], { color: "#3ef2ff", weight: 2, dashArray: "6 6", opacity: 0.8 }).addTo(map);
  if (pts.length === 1) map.setView(pts[0], 12);
  else if (pts.length) map.fitBounds(pts, { padding: [30, 30], maxZoom: 12 });
  setTimeout(() => map.invalidateSize(), 300);
}

/* ------------------------------ activity log ------------------------------ */
function addActivity(kind, text) {
  const el = document.createElement("div");
  el.className = `act ${kind === "err" ? "err" : kind === "alert" ? "alert" : ""}`;
  const icon = kind === "run" ? "◌" : kind === "err" ? "✕" : kind === "alert" ? "!" : "•";
  el.innerHTML = `<span class="ic ${kind === "run" ? "spin" : ""}">${icon}</span><span class="tx">${esc(text)}<br><span class="tm">${fmtTime()}</span></span>`;
  $("activity").prepend(el);
  while ($("activity").children.length > 80) $("activity").lastElementChild.remove();
  return el;
}
function finishActivity(el, ok, error) {
  if (!el) return;
  const ic = el.querySelector(".ic");
  ic.classList.remove("spin");
  ic.textContent = ok ? "✓" : "✕";
  if (!ok) { el.classList.add("err"); if (error) el.querySelector(".tx").insertAdjacentHTML("beforeend", `<br>${esc(error)}`); }
}

/* ------------------------------ live pulse + alerts ------------------------------ */
async function pulse() {
  let d;
  try { d = await api("/api/pulse").then((r) => r.json()); } catch { return; }
  if (d.error) { addActivity("err", `Pulse: ${d.error}`); return; }
  const c = d.crm || {}, p = d.portal || {};
  const events = [];
  const tile = (v, l, tone, q) => `<div class="tile ${tone || ""}" data-q="${esc(q || "")}"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`;
  $("ops").innerHTML = [
    tile(c.appts_today, "Appts today", "", "Show me today's schedule on the map"),
    tile(c.booked_today, "Booked today", "ok", "What got booked today and by who?"),
    tile(c.undispatched, "Undispatched", c.undispatched > 0 ? "warn" : "", "Check the dispatch map for undispatched appointments"),
    tile(c.missed, "Missed calls", c.missed > 0 ? "bad" : "ok", "Which missed calls haven't been returned?"),
    tile(c.inbox, "Inbox replies", c.inbox > 0 ? "warn" : "", "Show me the inbox leads that need a reply"),
    tile(c.followups, "Follow-ups due", c.followups > 0 ? "warn" : "", "Which follow-ups are due?"),
  ].join("");
  $("ai").innerHTML = [
    tile(Number(p.calls_today || 0).toLocaleString(), "AI calls today", "", "How are the AI calling runs doing?"),
    tile(p.ai_booked_today, "AI booked today", "ok", "Show me what the AI agents booked today and whether it's in the CRM"),
  ].join("");
  $("runs").innerHTML = (p.runs || []).map((r) => {
    const pct = r.total_calls ? Math.round((r.done / r.total_calls) * 100) : 0;
    return `<div class="run"><div>${esc(r.name)} <span class="meta">· ${esc(r.org)} · ${esc(r.status)}</span></div><div class="bar"><i style="width:${pct}%"></i></div><div class="meta">${r.done}/${r.total_calls} · ${pct}%</div></div>`;
  }).join("") || `<div class="muted" style="margin-top:8px">No active runs</div>`;
  $("loops").innerHTML = (d.loops || []).map((l) =>
    `<div class="li ${l.priority === 1 ? "bad" : l.priority === 2 ? "warn" : ""}"><div class="t">${esc(l.title)}</div><div class="s">${esc([l.project, l.due_date && "due " + l.due_date].filter(Boolean).join(" · "))}</div></div>`).join("")
    || `<div class="muted">Nothing open yet — the chat scanner fills this.</div>`;
  $("insights").innerHTML = (d.insights || []).map((i) =>
    `<div class="li ${i.priority === 1 ? "bad" : i.priority === 2 ? "warn" : ""}" data-q="${esc("Tell me about the finding: " + i.title)}"><div class="t">${esc(i.title)}</div><div class="s">${esc([i.category, i.impact_usd ? "~$" + Math.round(i.impact_usd).toLocaleString() + "/mo" : null].filter(Boolean).join(" · "))}</div></div>`).join("")
    || `<div class="muted">Nothing yet — research runs every few hours, or say "look into…"</div>`;
  const running = (d.research || []).find((r) => r.status === "running" || r.status === "queued");
  $("research-state").textContent = running ? "researching" : "";
  $("research-state").className = "research-state" + (running ? " on" : "");
  $("research-state").title = running ? running.topic : "";
  document.querySelectorAll(".tile[data-q], .li[data-q]").forEach((t) => (t.onclick = () => t.dataset.q && ask(t.dataset.q)));
  for (const r of d.research || []) {
    if (r.status === "done" && r.finished_at && !state.seenResearch?.has(r.id)) {
      if (state.seenResearch) events.push({ id: "r" + r.id, text: `I finished looking into ${r.topic.split(/[:.]/)[0].toLowerCase()}. ${(r.summary || "").split(/(?<=[.!?])\s/)[0]}` });
    }
  }
  state.seenResearch = state.seenResearch || new Set();
  (d.research || []).forEach((r) => r.status === "done" && state.seenResearch.add(r.id));
  for (const f of d.fresh_insights || []) if (f.priority === 1) events.push({ id: "i" + f.id, text: `Urgent finding: ${f.title}.` });

  // New events → announce (skip on first load so it doesn't read out history)
  events.push(...[
    ...(c.new_web || []).map((x) => ({ id: "w" + x.id, text: `New web lead: ${x.name}${x.service ? ` for ${x.service}` : ""}${x.biz ? ` on ${x.biz}` : ""}.` })),
    ...(c.new_bookings || []).map((x) => ({ id: "b" + x.id, text: `${x.sdr || "The team"} booked ${x.name}${x.project ? ` for ${x.project}` : ""}.` })),
    ...(c.new_missed || []).map((x) => ({ id: "m" + x.id + x.last_missed_at, text: `Missed call from ${x.name}. Nobody has called back yet.` })),
    ...(p.new_ai_bookings || []).map((x) => ({ id: "a" + x.id, text: `The AI agent booked ${x.name} for ${x.org}.` })),
  ]);
  if (!state.seen) { state.seen = new Set(events.map((e) => e.id)); return; }
  const fresh = events.filter((e) => !state.seen.has(e.id));
  fresh.forEach((e) => { state.seen.add(e.id); addActivity("alert", e.text); });
  if (fresh.length && !state.busy && state.mode !== "speaking") {
    const line = fresh.length === 1 ? `Sir, ${fresh[0].text}` : `Sir, ${fresh.length} new updates. ${fresh.slice(0, 2).map((e) => e.text).join(" ")}`;
    $("said").textContent = line;
    speakChunk(line);
  }
}

/* ------------------------------ the core (arc reactor) ------------------------------ */
function setMode(m) {
  state.mode = m;
  $("core-label").textContent = { standby: "STANDBY", listening: "LISTENING", thinking: "PROCESSING", speaking: "SPEAKING" }[m] || m;
}
const cv = $("core"), cx = cv.getContext("2d");
let t0 = performance.now(), amp = 0;
function draw(now) {
  const t = (now - t0) / 1000;
  const W = cv.width, H = cv.height, C = W / 2;
  cx.clearRect(0, 0, W, H);
  let vl = null;
  if (state.mode === "speaking" && state.voiceAn) {
    const b = new Uint8Array(state.voiceAn.frequencyBinCount);
    state.voiceAn.getByteTimeDomainData(b);
    let s2 = 0; for (const v of b) s2 += ((v - 128) / 128) ** 2;
    vl = Math.min(1, Math.sqrt(s2 / b.length) * 5);
  }
  const target = state.mode === "speaking" ? (vl !== null ? 0.25 + vl * 0.75 : 0.45 + 0.35 * Math.abs(Math.sin(t * 9) * Math.sin(t * 3.3))) : state.mode === "thinking" ? 0.3 : state.mode === "listening" ? 0.15 + state.level : 0.08 + state.level * 0.5;
  amp += (target - amp) * 0.15;
  const cyan = (a) => `rgba(62,242,255,${a})`;
  const amber = (a) => `rgba(255,181,71,${a})`;
  const col = state.mode === "thinking" ? amber : cyan;

  // glow
  const g = cx.createRadialGradient(C, C, 10, C, C, 200);
  g.addColorStop(0, col(0.35 + amp * 0.4)); g.addColorStop(0.4, col(0.08)); g.addColorStop(1, "rgba(0,0,0,0)");
  cx.fillStyle = g; cx.beginPath(); cx.arc(C, C, 200, 0, Math.PI * 2); cx.fill();

  const ring = (r, w, a, start, len, speed, dash) => {
    cx.save(); cx.translate(C, C); cx.rotate(t * speed);
    cx.strokeStyle = col(a); cx.lineWidth = w; cx.setLineDash(dash || []);
    cx.beginPath(); cx.arc(0, 0, r, start, start + len); cx.stroke(); cx.restore();
  };
  ring(230, 1, 0.25, 0, Math.PI * 2, 0.02, [2, 6]);
  ring(210, 3, 0.7, 0, Math.PI * 1.2, 0.25);
  ring(210, 3, 0.4, Math.PI * 1.35, Math.PI * 0.4, 0.25);
  ring(190, 1.5, 0.5, 0, Math.PI * 2, -0.12, [14, 10]);
  ring(165, 8, 0.18 + amp * 0.3, 0, Math.PI * 2, 0, []);
  ring(150, 2, 0.8, 0, Math.PI * 0.6, state.mode === "thinking" ? 2.4 : 0.6);
  ring(150, 2, 0.8, Math.PI, Math.PI * 0.6, state.mode === "thinking" ? 2.4 : 0.6);
  ring(120, 1, 0.5, 0, Math.PI * 2, -0.4, [4, 4]);

  // tick marks
  cx.save(); cx.translate(C, C); cx.rotate(-t * 0.05);
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * Math.PI * 2, long = i % 6 === 0;
    cx.strokeStyle = col(long ? 0.7 : 0.25); cx.lineWidth = long ? 2 : 1;
    cx.beginPath(); cx.moveTo(Math.cos(a) * 240, Math.sin(a) * 240); cx.lineTo(Math.cos(a) * (long ? 252 : 246), Math.sin(a) * (long ? 252 : 246)); cx.stroke();
  }
  cx.restore();

  // voice waveform ring
  cx.save(); cx.translate(C, C); cx.beginPath();
  for (let i = 0; i <= 120; i++) {
    const a = (i / 120) * Math.PI * 2;
    const r = 100 + Math.sin(a * 6 + t * 4) * 6 * amp + Math.sin(a * 13 - t * 7) * 10 * amp;
    i ? cx.lineTo(Math.cos(a) * r, Math.sin(a) * r) : cx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  cx.closePath(); cx.strokeStyle = col(0.9); cx.lineWidth = 2; cx.shadowColor = col(1); cx.shadowBlur = 18; cx.stroke(); cx.restore();

  // core
  const cg = cx.createRadialGradient(C, C, 0, C, C, 60 + amp * 20);
  cg.addColorStop(0, "rgba(255,255,255,0.95)"); cg.addColorStop(0.3, col(0.85)); cg.addColorStop(1, col(0));
  cx.fillStyle = cg; cx.beginPath(); cx.arc(C, C, 60 + amp * 20, 0, Math.PI * 2); cx.fill();
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

/* ------------------------------ chrome ------------------------------ */
setInterval(() => {
  $("listen-hint").classList.toggle("on", state.mode === "standby" && !state.muted && !!rec && (!state.wakeWord || Date.now() < state.followUpUntil));
}, 300);
setInterval(() => {
  $("clock").textContent = new Date().toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).toUpperCase();
}, 1000);
function toggleMute() {
  state.muted = !state.muted;
  $("mute-btn").textContent = state.muted ? "UNMUTE" : "MUTE";
  if (state.muted) { try { rec?.abort(); } catch {} } else resumeRecognition();
  updateMicPill();
}
function toggleVoice() {
  state.voiceOn = !state.voiceOn;
  localStorage.setItem("jarvis_voice", state.voiceOn ? "on" : "off");
  $("voice-btn").textContent = state.voiceOn ? "VOICE ON" : "VOICE OFF";
  $("voice-btn").classList.toggle("warn", !state.voiceOn);
  if (!state.voiceOn) stopSpeaking();
}
function toggleWake() {
  state.wakeWord = !state.wakeWord;
  localStorage.setItem("jarvis_wake", state.wakeWord ? "on" : "off");
  $("wake-btn").textContent = state.wakeWord ? "WAKE WORD ON" : "WAKE WORD OFF";
  $("wake-btn").classList.toggle("on", state.wakeWord);
}
$("wake-btn").onclick = toggleWake;
$("wake-btn").textContent = state.wakeWord ? "WAKE WORD ON" : "WAKE WORD OFF";
$("mute-btn").onclick = toggleMute;
$("team-btn").onclick = async () => {
  const a = addActivity("run", "Preparing team group link");
  try {
    const r = await api("/api/telegram-setup", { method: "POST", body: JSON.stringify({ mode: "team" }) }).then((x) => x.json());
    if (r.error) throw new Error(r.error);
    finishActivity(a, true);
    showPanel({ type: "text", title: "Team group", body: `${r.paired ? "A team group is already connected — using this link moves Jarvis to the group you pick.\n\n" : ""}1. Open this link (on the phone/computer where you're in the team group).\n2. Pick the team group — Telegram adds Jarvis and connects it automatically.\n3. Jarvis says hi in the group. Link works for 30 minutes:\n${r.link}` });
    window.open(r.link, "_blank");
  } catch (e) { finishActivity(a, false, e.message); }
};
$("tg-btn").onclick = async () => {
  const a = addActivity("run", "Connecting Telegram");
  try {
    const r = await api("/api/telegram-setup", { method: "POST" }).then((x) => x.json());
    if (r.error) throw new Error(r.error);
    finishActivity(a, true);
    showPanel({ type: "text", title: "Telegram", body: `${r.paired ? "Already paired — opening the link re-pairs this phone.\n\n" : ""}Open this on your phone and press Start (link works for 30 minutes):\n${r.link}` });
    window.open(r.link, "_blank");
  } catch (e) { finishActivity(a, false, e.message); }
};
$("voice-btn").onclick = toggleVoice;
$("voice-btn").textContent = state.voiceOn ? "VOICE ON" : "VOICE OFF";
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  if (e.key === "m" || e.key === "M") toggleMute();
  else if (e.key === "v" || e.key === "V") toggleVoice();
  else if (e.key === "w" || e.key === "W") toggleWake();
  else if (e.key === "Escape") stopSpeaking();
  else if (e.key === " ") { e.preventDefault(); state.followUpUntil = Date.now() + 10000; $("heard").textContent = "Listening…"; setMode("listening"); }
});

init().catch((e) => { document.body.insertAdjacentHTML("beforeend", `<p class="err" style="position:fixed;top:60px;left:20px">${esc(e.message)}</p>`); });
