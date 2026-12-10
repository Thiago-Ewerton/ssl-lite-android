/**
 * MODO APP (Android): quando a página roda dentro do app, `window.Robot` existe
 * e substitui o servidor: Robot.command()/stop() mandam UDP direto aos robôs,
 * Robot.state() traz o feedback e Robot.gamepad() o controle USB. Sem trava de
 * GAME ON nem senha: elas moram no servidor do telemetry-ui.
 *
 * telemetry-lite — controle leve de um robô pelo navegador (celular, PC ou
 * celular preso num controle USB GameSir). Sem framework e sem build.
 *
 * Fala com o mesmo backend do telemetry-ui:
 *   GET  /stream?lite=1   estado compacto dos robôs (SSE, 10 Hz)
 *   GET  /api/config      nomes dos robôs
 *   GET  /api/auth        senha do time exigida? a nossa vale?
 *   POST /api/control     { id, vx, vy, w, active, charge, dribbler, front, chip, kickStrength }
 *
 * Regras de segurança (as mesmas do /drive e do ControlPanel):
 *   - só manda comando enquanto algo está acionado (analógico fora da zona
 *     morta, dedo num joystick da tela, carga/dribbler/chute ligados);
 *   - ao soltar tudo manda UM { active:false };
 *   - o backend repete o último comando e o descarta depois de 500 ms sem
 *     atualização, então se o celular cair o robô para sozinho;
 *   - GAME ON, replay, modo offline ou falta de senha bloqueiam;
 *   - aba escondida, janela sem foco, troca de robô e controle desconectado
 *     soltam tudo e param o robô.
 */
"use strict";

const POST_HZ = 20;
const POST_TIMEOUT_MS = 400;
const KICK_PULSE_MS = 600;   // um chute (o firmware chuta de novo enquanto a flag fica true)
const TOUCH_DEADZONE = 0.08;
const CURVE = 1.6;           // >1 = controle mais fino perto do centro
const SLOW_FACTOR = 0.35;    // LB segurado
const MAX_ROBOTS = 16;
const PREFS_KEY = "telemetry-lite.prefs";
const TOKEN_KEY = "telemetry-ui.token"; // mesma senha salva do painel completo
const NATIVE = typeof window.Robot === "object" && window.Robot ? window.Robot : null;
const NATIVE_POLL_MS = 100;
const DEFAULT_NAMES = {
  0: "Faaaa", 1: "bob esponja", 2: "bino", 3: "rampa", 4: "aqui pra tu", 5: "paixinho",
  6: "se faz de burro", 7: "wifi", 8: "dojdo", 9: "tigrinho", 10: "beijo", 11: "besta fera",
};

// Gamepad "standard mapping" (GameSir em modo X-input / Android)
const BTN = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, SELECT: 8, START: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------------------------------------------------------------- estado ----

const prefs = loadPrefs();
const S = {
  robots: {},          // id -> robô (do /stream?lite=1)
  names: NATIVE ? DEFAULT_NAMES : {},
  net: null,           // modo app: { wifi, iface, ip, tx, rx, error }
  connected: false,
  gameOn: false, replay: false, offline: false,
  auth: { required: false, ok: true },
  token: readToken(),
  robotId: null,       // robô sendo controlado (null = tela de escolha)
  focus: 0,            // índice focado na lista (navegação pelo controle)
  touch: { mx: 0, my: 0, r: 0, moveHeld: false, rotHeld: false },
  pad: { index: null, id: "", standard: true, lx: 0, ly: 0, rx: 0, slow: false, prev: [] },
  charge: false, dribbler: false, front: false, chip: false,
  link: { state: "ok", error: null, fails: 0 },
  wasEngaged: false,
  inFlight: 0,
  cmd: { vx: 0, vy: 0, w: 0 },
};
const kickTimers = { front: null, chip: null };

function loadPrefs() {
  const d = { maxLin: 1.0, maxRot: 3.0, kickStrength: 4, deadzone: 0.12 };
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    for (const k of Object.keys(d)) if (Number.isFinite(p[k])) d[k] = p[k];
  } catch { /* padrão */ }
  return d;
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* só nesta sessão */ }
}
function readToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}

const robotName = (id) => S.names?.[id] || `Robô ${id}`;
const robotIds = () => Array.from({ length: MAX_ROBOTS }, (_, i) => i);

function modeLock() {
  if (S.offline) return "ANÁLISE OFFLINE";
  if (S.replay) return "REPLAY ATIVO";
  if (S.gameOn) return "GAME ON";
  return null;
}
const canAct = () => !S.auth.required || S.auth.ok;
const isLocked = () => S.robotId === null || !!modeLock() || !canAct();

// ------------------------------------------------------------------- rede ---

async function api(url, init = {}) {
  const headers = new Headers(init.headers || undefined);
  if (S.token) headers.set("X-Telemetry-Token", S.token);
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) { S.auth = { required: true, ok: false }; render(); }
  return res;
}

async function checkAuth() {
  try {
    const r = await api("/api/auth");
    if (r.ok) { const j = await r.json(); S.auth = { required: !!j.required, ok: !!j.ok }; }
  } catch { /* mantém o último estado */ }
  render();
}

async function loadConfig() {
  try {
    const c = await (await api("/api/config")).json();
    S.names = c.names || {};
    S.offline = c.runtimeMode === "offline";
    render();
  } catch { /* tenta de novo quando o stream voltar */ }
}

async function postControl(payload) {
  if (NATIVE) {
    if (payload.active === false) NATIVE.stop(payload.id);
    else NATIVE.command(payload.id, payload.vx, payload.vy, payload.w, !!payload.charge, !!payload.dribbler,
      !!payload.front, !!payload.chip, payload.kickStrength ?? 0);
    return S.net?.wifi ? { state: "ok" } : { state: "unreachable", error: "sem Wi-Fi" };
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS);
  try {
    const res = await api("/api/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (res.ok) return { state: "ok" };
    let error = `HTTP ${res.status}`;
    try { error = (await res.json()).error || error; } catch { /* status basta */ }
    return { state: "rejected", error };
  } catch {
    return { state: "unreachable", error: "servidor inacessível" };
  } finally {
    clearTimeout(t);
  }
}

const stopRobot = (id) => { if (id !== null) postControl({ id, vx: 0, vy: 0, w: 0, charge: false, dribbler: false, front: false, chip: false, active: false }); };

/** Alertas locais (no modo app não há servidor calculando). */
function localAlerts(r) {
  const a = [];
  if (r.battery > 0 && r.battery <= 15.5) a.push({ level: "critical", message: `bateria ${r.battery.toFixed(1)} V` });
  else if (r.battery > 0 && r.battery <= 16.0) a.push({ level: "warn", message: `bateria ${r.battery.toFixed(1)} V` });
  if (r.iMax >= 32) a.push({ level: "critical", message: `corrente ${r.iMax.toFixed(1)} A` });
  else if (r.iMax >= 20) a.push({ level: "warn", message: `corrente ${r.iMax.toFixed(1)} A` });
  return a;
}

function connectNative() {
  const poll = () => {
    let st;
    try { st = JSON.parse(NATIVE.state()); } catch { return; }
    S.net = st;
    const byId = {};
    for (const r of st.robots || []) byId[r.id] = { ...r, alerts: localAlerts(r) };
    S.robots = byId;
    S.connected = !!st.wifi;
    if (isLocked()) releaseAll();
    render();
  };
  poll();
  setInterval(poll, NATIVE_POLL_MS);
}

function connectStream() {
  if (NATIVE) { connectNative(); return; }
  const es = new EventSource("/stream?lite=1");
  es.onopen = () => { S.connected = true; loadConfig(); checkAuth(); };
  es.onerror = () => { S.connected = false; render(); };
  es.onmessage = (e) => {
    let s;
    try { s = JSON.parse(e.data); } catch { return; }
    const byId = {};
    for (const r of s.robots || []) byId[r.id] = r;
    S.robots = byId;
    S.gameOn = !!s.gameOn;
    S.replay = !!s.replay;
    S.offline = s.runtimeMode === "offline";
    S.connected = true;
    if (isLocked()) releaseAll();
    render();
  };
}

// --------------------------------------------------------------- comando ----

function shape(v, dz) {
  const a = Math.abs(v);
  if (a < dz) return 0;
  return Math.sign(v) * Math.pow(Math.min(1, (a - dz) / (1 - dz)), CURVE);
}

/** Junta controle físico e joysticks da tela num comando (m/s, rad/s). */
function computeCommand() {
  const p = S.pad, t = S.touch, dz = prefs.deadzone;
  // frente = analógico pra cima (+vx); esquerda = +vy; girar pra esquerda = +w (anti-horário)
  let fwd = shape(-p.ly, dz) + shape(t.my, TOUCH_DEADZONE);
  let left = shape(-p.lx, dz) + shape(-t.mx, TOUCH_DEADZONE);
  let ccw = shape(-p.rx, dz) + shape(-t.r, TOUCH_DEADZONE);
  const m = Math.hypot(fwd, left);
  if (m > 1) { fwd /= m; left /= m; }
  ccw = clamp(ccw, -1, 1);
  const k = p.slow ? SLOW_FACTOR : 1;
  return { vx: fwd * prefs.maxLin * k, vy: left * prefs.maxLin * k, w: ccw * prefs.maxRot * k };
}

function isEngaged() {
  const c = S.cmd;
  return c.vx !== 0 || c.vy !== 0 || c.w !== 0 || S.touch.moveHeld || S.touch.rotHeld ||
    S.charge || S.dribbler || S.front || S.chip;
}

/** Laço de envio: 20 Hz enquanto acionado, um STOP quando para. */
function sendTick() {
  pollGamepad(); // também aqui: requestAnimationFrame pode ser pausado pelo navegador
  S.cmd = computeCommand();
  const engaged = isEngaged() && !isLocked();
  if (engaged) {
    if (S.inFlight < 2) send();
  } else if (S.wasEngaged) {
    stopRobot(S.robotId);
  }
  S.wasEngaged = engaged;
  renderDrive();
}

function send() {
  const id = S.robotId;
  if (id === null) return;
  S.inFlight++;
  postControl({
    id, active: true, ...S.cmd,
    charge: S.charge, dribbler: S.dribbler, front: S.front, chip: S.chip,
    kickStrength: prefs.kickStrength,
  }).then((r) => {
    S.inFlight--;
    S.link.fails = r.state === "ok" ? 0 : S.link.fails + 1;
    if (r.state === "ok" || S.link.fails >= 2) { S.link.state = r.state; S.link.error = r.error || null; }
  });
}

/** Solta tudo (toggles, chutes, joysticks da tela). O próximo tick manda o STOP. */
function releaseAll() {
  for (const k of Object.keys(kickTimers)) { clearTimeout(kickTimers[k]); kickTimers[k] = null; }
  S.charge = S.dribbler = S.front = S.chip = false;
  Object.assign(S.touch, { mx: 0, my: 0, r: 0, moveHeld: false, rotHeld: false });
  sticks.forEach((s) => s.reset());
}

function emergencyStop() {
  releaseAll();
  stopRobot(S.robotId);
  rumble(120, 1);
}

function toggle(key) {
  if (isLocked()) return;
  S[key] = !S[key];
  if (S[key] || S.wasEngaged) send(); // não espera o próximo tick
}

function kick(key) {
  if (isLocked()) return;
  clearTimeout(kickTimers[key]);
  S[key] = true;
  send();
  rumble(60, 0.5);
  kickTimers[key] = setTimeout(() => { kickTimers[key] = null; S[key] = false; }, KICK_PULSE_MS);
}

// ----------------------------------------------------------- navegação -----

function goPick() { location.hash = "#/"; }
function goDrive(id) { location.hash = `#/${id}`; }

function onRoute() {
  const m = location.hash.match(/^#\/(\d+)$/);
  const next = m && Number(m[1]) < MAX_ROBOTS ? Number(m[1]) : null;
  if (next !== S.robotId) {
    const old = S.robotId;
    releaseAll();
    if (old !== null) stopRobot(old);
    S.wasEngaged = false;
    S.robotId = next;
    S.link = { state: "ok", error: null, fails: 0 };
    if (next !== null) S.focus = next;
  }
  $("sheet").classList.add("hidden");
  render();
}

/** Próximo/anterior robô online (ou qualquer um, se nenhum estiver online). */
function cycleRobot(dir) {
  const online = robotIds().filter((id) => S.robots[id]?.online);
  const pool = online.length ? online : robotIds();
  const cur = S.robotId ?? -1;
  const i = pool.indexOf(cur);
  const next = i < 0 ? pool[0] : pool[(i + dir + pool.length) % pool.length];
  if (next !== undefined && next !== cur) goDrive(next);
}

// -------------------------------------------------------- joysticks tela ---

function makeStick(el, axis, onChange) {
  const knob = el.querySelector(".knob");
  let pointer = null;
  const draw = (px, py) => { knob.style.transform = `translate(calc(-50% + ${px}px), calc(-50% + ${py}px))`; };
  const update = (e) => {
    const r = el.getBoundingClientRect();
    const radius = (axis === "x" ? r.width : Math.min(r.width, r.height)) / 2 - 28;
    let dx = (e.clientX - (r.left + r.width / 2)) / radius;
    let dy = axis === "x" ? 0 : -(e.clientY - (r.top + r.height / 2)) / radius;
    const m = Math.hypot(dx, dy);
    if (m > 1) { dx /= m; dy /= m; }
    draw(dx * radius, -dy * radius);
    onChange(dx, dy, true);
  };
  const reset = () => {
    pointer = null;
    el.classList.remove("held");
    draw(0, 0);
  };
  const release = (e) => {
    if (pointer !== e.pointerId) return;
    reset();
    onChange(0, 0, false);
  };
  el.addEventListener("pointerdown", (e) => {
    if (isLocked() || pointer !== null) return;
    e.preventDefault();
    pointer = e.pointerId;
    el.setPointerCapture(e.pointerId);
    el.classList.add("held");
    update(e);
  });
  el.addEventListener("pointermove", (e) => { if (pointer === e.pointerId) update(e); });
  el.addEventListener("pointerup", release);
  el.addEventListener("pointercancel", release);
  el.addEventListener("lostpointercapture", release);
  return { reset };
}

const sticks = [
  makeStick($("stickMove"), "both", (x, y, held) => Object.assign(S.touch, { mx: x, my: y, moveHeld: held })),
  makeStick($("stickRot"), "x", (x, _y, held) => Object.assign(S.touch, { r: x, rotHeld: held })),
];

// --------------------------------------------------------------- gamepad ---

const hasGamepadApi = !!NATIVE || typeof navigator.getGamepads === "function";

function rumble(ms, strength) {
  if (NATIVE) { NATIVE.rumble(ms); return; }
  if (S.pad.index === null) return;
  const gp = navigator.getGamepads()[S.pad.index];
  gp?.vibrationActuator?.playEffect?.("dual-rumble", { duration: ms, strongMagnitude: strength, weakMagnitude: strength })?.catch?.(() => {});
}

function pickGamepad() {
  if (NATIVE) {
    let g = null;
    try { g = JSON.parse(NATIVE.gamepad()); } catch { /* sem controle */ }
    return g && { index: 0, id: g.id, mapping: "standard", axes: g.axes, buttons: g.buttons.map((p) => ({ pressed: p })) };
  }
  const list = hasGamepadApi ? Array.from(navigator.getGamepads()).filter(Boolean) : [];
  // prefere um com mapeamento padrão (X-input); senão o primeiro
  return list.find((g) => g.mapping === "standard") || list[0] || null;
}

function pollGamepad() {
  const gp = pickGamepad();
  const p = S.pad;
  if (!gp) {
    if (p.index !== null) { // desconectou: para tudo
      Object.assign(p, { index: null, id: "", lx: 0, ly: 0, rx: 0, slow: false, prev: [] });
      releaseAll();
      render();
    }
    return;
  }
  if (p.index !== gp.index) {
    Object.assign(p, { index: gp.index, id: gp.id, standard: gp.mapping === "standard", prev: gp.buttons.map((b) => b.pressed) });
    rumble(150, 0.6);
    render();
    return; // ignora botões já apertados no momento em que conectou
  }
  const pressed = gp.buttons.map((b) => b.pressed);
  const prev = p.prev;
  const edge = (i) => pressed[i] && !prev[i]; // acabou de apertar
  p.prev = pressed;

  const sheetOpen = !$("sheet").classList.contains("hidden");
  if (edge(BTN.SELECT)) toggleSheet();

  if (S.robotId === null) {
    // tela de escolha: direcional/analógico navega, A ou Start entra
    p.lx = p.ly = p.rx = 0;
    p.slow = false;
    const cols = gridColumns();
    const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
    const stickDir = navRepeat(ax, ay);
    let d = 0;
    if (edge(BTN.LEFT) || stickDir === "left") d = -1;
    if (edge(BTN.RIGHT) || stickDir === "right") d = 1;
    if (edge(BTN.UP) || stickDir === "up") d = -cols;
    if (edge(BTN.DOWN) || stickDir === "down") d = cols;
    if (d) { S.focus = clamp(S.focus + d, 0, MAX_ROBOTS - 1); renderPick(true); }
    if (edge(BTN.A) || edge(BTN.START)) goDrive(S.focus);
    return;
  }

  // dirigindo
  p.lx = gp.axes[0] || 0;
  p.ly = gp.axes[1] || 0;
  p.rx = gp.axes[2] || 0;
  p.slow = !!pressed[BTN.LB];
  if (edge(BTN.B)) emergencyStop();
  if (sheetOpen) return; // com ajustes abertos só PARAR e Select funcionam
  if (edge(BTN.A)) kick("front");
  if (edge(BTN.Y)) kick("chip");
  if (edge(BTN.X)) toggle("dribbler");
  if (edge(BTN.RB)) toggle("charge");
  if (edge(BTN.UP)) setPref("maxLin", Math.round((prefs.maxLin + 0.1) * 10) / 10);
  if (edge(BTN.DOWN)) setPref("maxLin", Math.round((prefs.maxLin - 0.1) * 10) / 10);
  if (edge(BTN.START)) goPick();
  if (!isEngaged()) { // trocar de robô só parado
    if (edge(BTN.LEFT)) cycleRobot(-1);
    if (edge(BTN.RIGHT)) cycleRobot(1);
  }
}

// analógico na lista: um passo ao inclinar, repete a cada 250 ms segurando
let navLast = { dir: null, t: 0 };
function navRepeat(ax, ay) {
  let dir = null;
  if (Math.abs(ax) > 0.6 || Math.abs(ay) > 0.6) dir = Math.abs(ax) > Math.abs(ay) ? (ax > 0 ? "right" : "left") : (ay > 0 ? "down" : "up");
  const now = performance.now();
  if (!dir) { navLast = { dir: null, t: 0 }; return null; }
  if (dir !== navLast.dir || now - navLast.t > 250) { navLast = { dir, t: now }; return dir; }
  return null;
}

function gridColumns() {
  const grid = $("robotGrid");
  const cols = getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length;
  return Math.max(1, cols);
}

function gamepadLoop() {
  pollGamepad();
  requestAnimationFrame(gamepadLoop);
}

// --------------------------------------------------------------- ajustes ---

function setPref(key, value) {
  const el = { maxLin: $("pLin"), maxRot: $("pRot"), kickStrength: $("pKick"), deadzone: $("pDead") }[key];
  prefs[key] = clamp(value, Number(el.min), Number(el.max));
  savePrefs();
  renderPrefs();
}

function renderPrefs() {
  $("pLin").value = prefs.maxLin; $("vLin").textContent = `${prefs.maxLin.toFixed(1)} m/s`;
  $("pRot").value = prefs.maxRot; $("vRot").textContent = `${prefs.maxRot.toFixed(1)} rad/s`;
  $("pKick").value = prefs.kickStrength; $("vKick").textContent = `${prefs.kickStrength.toFixed(1)} ms`;
  $("pDead").value = prefs.deadzone; $("vDead").textContent = prefs.deadzone.toFixed(2);
}

function toggleSheet(force) {
  const sheet = $("sheet");
  const open = force ?? sheet.classList.contains("hidden");
  sheet.classList.toggle("hidden", !open);
}

$("pLin").addEventListener("input", (e) => setPref("maxLin", Number(e.target.value)));
$("pRot").addEventListener("input", (e) => setPref("maxRot", Number(e.target.value)));
$("pKick").addEventListener("input", (e) => setPref("kickStrength", Number(e.target.value)));
$("pDead").addEventListener("input", (e) => setPref("deadzone", Number(e.target.value)));
$("btnGear").addEventListener("click", () => toggleSheet());
$("btnBack").addEventListener("click", goPick);
$("btnStop").addEventListener("click", emergencyStop);
$("btnFs").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else {
      await document.documentElement.requestFullscreen({ navigationUI: "hide" });
      await screen.orientation?.lock?.("landscape").catch(() => {});
    }
  } catch { /* navegador sem tela cheia (iPhone): use "Adicionar à tela inicial" */ }
});
document.querySelectorAll(".act").forEach((b) => b.addEventListener("click", () => {
  const a = b.dataset.act;
  if (a === "front" || a === "chip") kick(a); else toggle(a);
}));
$("robotGrid").addEventListener("click", (e) => {
  const card = e.target.closest("[data-id]");
  if (card) goDrive(Number(card.dataset.id));
});
$("unlockForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const t = $("pwd").value.trim();
  S.token = t;
  try { localStorage.setItem(TOKEN_KEY, t); } catch { /* só nesta aba */ }
  await checkAuth();
  $("pwdErr").textContent = S.auth.ok ? "" : "Senha incorreta";
  if (S.auth.ok) { $("pwd").value = ""; toggleSheet(false); }
});

// ------------------------------------------------------------------ tela ---

function batteryClass(v) { return v == null ? "" : v <= 15.5 ? "bad" : v <= 16.0 ? "warn" : "good"; }
function batteryPct(v) { return clamp(((v ?? 0) - 14.0) / (16.8 - 14.0), 0, 1) * 100; }
function capClass(v) { return v == null ? "" : v >= 80 ? "bad" : v >= 65 ? "good" : "warn"; }
const f2 = (n) => (n >= 0 ? "+" : "") + n.toFixed(2);

let lastPickHtml = "";
function renderPick(scroll) {
  const html = robotIds().map((id, i) => {
    const r = S.robots[id];
    const on = !!r?.online;
    const bat = r?.battery;
    const alerts = r?.alerts?.length ?? 0;
    return `<button type="button" class="robot ${on ? "" : "off"} ${i === S.focus ? "focus" : ""}" data-id="${id}">
      <div class="row"><span class="id">#${id}</span><span class="dot ${on ? "good" : ""}">${on ? "● online" : "○ offline"}</span></div>
      <span class="name">${escapeHtml(robotName(id))}</span>
      <div class="row"><span class="${batteryClass(on ? bat : null)}">${on && bat != null ? bat.toFixed(1) + " V" : "—"}</span>
        <span class="${alerts ? "warn" : ""}">${alerts ? "⚠ " + alerts : ""}</span></div>
      <div class="bar"><i class="${batteryClass(bat)}" style="width:${on ? batteryPct(bat) : 0}%"></i></div>
    </button>`;
  }).join("");
  if (html !== lastPickHtml) { $("robotGrid").innerHTML = html; lastPickHtml = html; }
  if (scroll) $("robotGrid").querySelector(".focus")?.scrollIntoView({ block: "nearest" });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function setText(id, text, cls) {
  const el = $(id);
  if (el.textContent !== text) el.textContent = text;
  if (cls !== undefined && el.className !== cls) el.className = cls;
}

function renderDrive() {
  if (S.robotId === null) return;
  const r = S.robots[S.robotId];
  const on = !!r?.online;
  setText("sOnline", on ? "ONLINE" : S.connected ? "OFFLINE" : NATIVE ? "SEM WI-FI" : "SEM SERVIDOR", on ? "good" : "bad");
  setText("sBat", `🔋 ${on ? r.battery.toFixed(1) + " V" : "—"}`, on ? batteryClass(r.battery) : "");
  setText("sCap", `⚡ ${on ? r.kickLoad.toFixed(0) + " %" : "—"}`, on ? capClass(r.kickLoad) : "");
  setText("sBall", `● bola ${on ? (r.irBall ? "sim" : "não") : "—"}`, on && r.irBall ? "good" : "");
  setText("sAmp", `${on ? r.iMax.toFixed(1) : "—"} A`, on && r.iMax >= 32 ? "bad" : on && r.iMax >= 20 ? "warn" : "");
  setText("sSpeed", `${on ? Math.hypot(r.vx, r.vy).toFixed(2) : "—"} m/s`);

  const c = S.cmd;
  setText("rCmd", `${f2(c.vx)} ${f2(c.vy)} ${f2(c.w)}`);
  setText("rReal", on ? `${f2(r.vx)} ${f2(r.vy)} ${f2(r.w)}` : "—");
  setText("rMax", `${prefs.maxLin.toFixed(1)} m/s · ${prefs.maxRot.toFixed(1)} rad/s${S.pad.slow ? " · LENTO" : ""}`);

  const locked = isLocked();
  document.querySelectorAll(".act").forEach((b) => {
    b.disabled = locked;
    b.classList.toggle("on", !!S[b.dataset.act]);
  });
  $("stickMove").classList.toggle("disabled", locked);
  $("stickRot").classList.toggle("disabled", locked);

  const engaged = isEngaged() && !locked;
  const linkBad = engaged && S.link.state !== "ok";
  const [txt, cls] = locked ? ["BLOQUEADO", "locked"]
    : linkBad ? [S.link.state === "rejected" ? "RECUSADO" : "SEM LINK", "error"]
    : engaged ? ["DIRIGINDO", "driving"] : ["PRONTO", "idle"];
  setText("pill", txt, `pill ${cls}`);
}

function renderBanners() {
  const b = [];
  if (!S.connected) b.push(["bad", NATIVE
    ? "Sem Wi-Fi: conecte o celular no Wi-Fi dos robôs."
    : "Sem conexão com o servidor do telemetry-ui. Tentando de novo…"]);
  else if (NATIVE && S.robotId === null && !Object.values(S.robots).some((r) => r.online)) {
    b.push(["info", "Nenhum robô respondendo neste Wi-Fi. Os Raspberries estão ligados e na mesma rede?"]);
  }
  const lock = modeLock();
  if (lock && S.robotId !== null) b.push(["warn", `🔒 ${lock}: controle bloqueado`]);
  if (!canAct()) b.push(["warn", "🔒 Precisa da senha do time: toque em ⚙ para desbloquear"]);
  if (S.robotId !== null && S.wasEngaged && S.link.state !== "ok") b.push(["bad", `⚠ comandos não chegam: ${S.link.error}`]);
  if (!hasGamepadApi) {
    b.push(["info", window.isSecureContext
      ? "Este navegador não suporta controle USB."
      : "Controle USB bloqueado em HTTP neste navegador. Veja “Controle GameSir” no README do telemetry-ui."]);
  } else if (S.pad.index !== null && !S.pad.standard) {
    b.push(["info", "Controle com mapeamento não padrão: coloque o GameSir em modo X-input/Android."]);
  }
  const r = S.robotId !== null ? S.robots[S.robotId] : null;
  if (r?.online && r.alerts?.length) b.push([r.alerts.some((a) => a.level === "critical") ? "bad" : "warn", "⚠ " + r.alerts.map((a) => a.message).join(" · ")]);
  const html = b.map(([k, t]) => `<div class="b-${k}">${escapeHtml(t)}</div>`).join("");
  if ($("banners").innerHTML !== html) $("banners").innerHTML = html;
}

function render() {
  const picking = S.robotId === null;
  $("viewPick").classList.toggle("hidden", !picking);
  $("viewDrive").classList.toggle("hidden", picking);
  $("btnBack").style.visibility = picking ? "hidden" : "visible";
  setText("title", picking ? "Escolha o robô" : `#${S.robotId} ${robotName(S.robotId)}`);
  const online = robotIds().filter((id) => S.robots[id]?.online).length;
  setText("subtitle", S.connected ? `${online} online${S.pad.index !== null ? " · controle conectado" : ""}` : NATIVE ? "sem Wi-Fi" : "sem servidor");
  if (NATIVE) {
    const n = S.net || {};
    setText("netInfo", `Rede: ${n.iface || "—"} ${n.ip || ""} · enviados ${n.tx ?? 0} · recebidos ${n.rx ?? 0}${n.error ? " · " + n.error : ""}`);
  }
  $("pad").classList.toggle("off", S.pad.index === null);
  $("pad").title = S.pad.index !== null ? S.pad.id : "Nenhum controle (aperte um botão)";
  $("padInfo").textContent = S.pad.index !== null ? `Controle: ${S.pad.id}` : "Nenhum controle detectado. Conecte e aperte qualquer botão.";
  $("unlockForm").classList.toggle("hidden", canAct());
  if (picking) { renderPick(false); setText("pill", "—", "pill idle"); } else renderDrive();
  renderBanners();
}

// ------------------------------------------------------ ciclo de vida -------

// celular bloqueado, troca de app, janela sem foco: solta tudo e para
document.addEventListener("visibilitychange", () => { if (document.hidden) releaseAll(); });
window.addEventListener("blur", releaseAll);
window.addEventListener("pagehide", () => { releaseAll(); stopRobot(S.robotId); });
window.addEventListener("hashchange", onRoute);
window.addEventListener("gamepadconnected", () => pollGamepad());
window.addEventListener("gamepaddisconnected", () => pollGamepad());

// tela acesa enquanto o app está aberto (só HTTPS/localhost; ignora se não der)
async function keepAwake() {
  try { if (!document.hidden) await navigator.wakeLock?.request("screen"); } catch { /* sem wake lock */ }
}
document.addEventListener("visibilitychange", keepAwake);

// modo app: some com o que só faz sentido no navegador
if (NATIVE) {
  $("btnFs").classList.add("hidden");
  document.querySelector(".full")?.classList.add("hidden");
  $("netInfo").classList.remove("hidden");
  $("pickHint").textContent = "App direto (sem PC): não tem trava de GAME ON. Não use durante o jogo.";
  try { $("appVersion").textContent = "versão " + NATIVE.version(); } catch { /* opcional */ }
}
// botão "voltar" do Android: fecha ajustes / volta à lista; false = sair do app
window.onNativeBack = () => {
  if (!$("sheet").classList.contains("hidden")) { toggleSheet(false); return true; }
  if (S.robotId !== null) { goPick(); return true; }
  return false;
};

renderPrefs();
onRoute();
connectStream();
keepAwake();
setInterval(sendTick, Math.round(1000 / POST_HZ));
setInterval(renderBanners, 500);
requestAnimationFrame(gamepadLoop);
