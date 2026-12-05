/* DynoCheck Pro – PWA für den DYNO-PRO-C3 (ESP32-C3 + HX711).
   Android: WebUSB (USB-CDC direkt), PC: Web Serial.
   Protokoll wie Firmware esp.ino / main.py:
     Messbetrieb:  $ID;Status;Masse_kg;MaxHW_kg;Drehmoment_Nm*CS
     Service:      #WELCOME;SN;Modell;Arm_mm;K;Trigger_Nm*CS     (alle 500 ms)
     Befehle:      #TARA  #RST  #SET_ALL;arm;k;trig  #EXIT        ('\n'-terminiert)
     Antwort:      #ACK_SAVE / #NAK_SAVE (Werte abgelehnt) */
'use strict';

const SLUG = 'dynocheck';
const G = 9.81;
const BAUD = 115200;
const COLORS = ['#00ffff', '#ff00ff', '#ffff00', '#ffffff', '#ffaa00', '#0088ff'];
const $ = id => document.getElementById(id);

/* ---------- Einstellungen (localStorage, Schlüssel mit Slug) ---------- */
const settings = Object.assign({ arm: 125, autoThr: 0.05, view: 'all', unit: 'kg' }, readJSON(SLUG + '.settings'));
function readJSON(key) { try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; } }
function saveSettings() { try { localStorage.setItem(SLUG + '.settings', JSON.stringify(settings)); } catch { /* privat/voll */ } }

/** Zahl aus Eingabe, Komma oder Punkt; NaN bei Unsinn */
function num(v) {
  if (typeof v === 'number') return v;
  const s = String(v ?? '').trim().replace(',', '.');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return NaN;
  return parseFloat(s);
}
const fmt = (x, d = 2) => x.toFixed(d).replace(/^-(0\.?0*)$/, '$1');   // nie "-0.00"
const fmtDe = (x, d) => fmt(x, d).replace('.', ',');
const nm = kg => kg * G * settings.arm / 1000;

/* ---------- Mess-Zustand ---------- */
const S = {
  filterBuf: [0, 0, 0, 0, 0],
  live: 0, peak: 0, hwPeak: NaN,
  recording: false, autoArmed: false, startTime: 0, timeOffset: 0,
  xs: [], ys: [], unsaved: false,
  overlays: [],                // {name, color, xs, ys, visible, xmin, xmax}
  samples: 0, rate: 0,
};
let uiDirty = true, chartDirty = true;

/* ---------- Verbindung: WebUSB (Android) oder Web Serial (PC) ---------- */
const IS_ANDROID = /android/i.test(navigator.userAgent);
const HAS_USB = 'usb' in navigator, HAS_SERIAL = 'serial' in navigator;
// Android: WebUSB (Web Serial kann dort USB erst ab Android 17). PC: Web Serial, weil Windows den CDC-Treiber selbst belegt.
const USE_USB = HAS_USB && (IS_ANDROID || !HAS_SERIAL);
const USB_FILTERS = [{ vendorId: 0x303a }, { classCode: 0x02 }, { classCode: 0x0a }];   // Espressif + allg. CDC

class LineSplitter {
  constructor(onLine) { this.dec = new TextDecoder(); this.buf = ''; this.onLine = onLine; }
  push(u8) {
    this.buf += this.dec.decode(u8, { stream: true });
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (line) this.onLine(line);
    }
    if (this.buf.length > 4096) this.buf = '';          // Müll ohne Zeilenende verwerfen
  }
}

/** Web Serial (Chrome/Edge am PC) */
class SerialLink {
  constructor(port) { this.dev = port; this.closing = false; this.reader = null; }
  async open(onData, onLost) {
    const port = this.dev;
    await port.open({ baudRate: BAUD, bufferSize: 4096 });
    this.loop = (async () => {
      while (port.readable && !this.closing) {
        const r = port.readable.getReader(); this.reader = r;
        try { for (;;) { const { value, done } = await r.read(); if (done) break; onData(value); } }
        catch (e) { console.warn('Lesefehler:', e); }       // Framing/Overflow: neuer Stream folgt
        finally { r.releaseLock(); this.reader = null; }
      }
      if (!this.closing) { try { await port.close(); } catch { /* egal */ } onLost(); }
    })();
  }
  async write(u8) { const w = this.dev.writable.getWriter(); try { await w.write(u8); } finally { w.releaseLock(); } }
  async close() {
    this.closing = true;
    try { if (this.reader) await this.reader.cancel(); } catch { /* egal */ }
    try { await this.loop; } catch { /* egal */ }
    try { await this.dev.close(); } catch { /* egal */ }
  }
}

/** USB-CDC über WebUSB (Chrome auf Android). Für ESP32-C3/S3 mit nativem USB und CDC-Wandler wie CH9102.
    CH340/CP2102 sprechen kein CDC und werden hier nicht unterstützt. */
class UsbLink {
  constructor(device) { this.dev = device; this.closing = false; }
  async open(onData, onLost) {
    const d = this.dev;
    await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    let ctrl = null, data = null;
    for (const itf of d.configuration.interfaces) {
      const alt = itf.alternate || itf.alternates[0];
      if (alt.interfaceClass === 0x02 && ctrl === null) ctrl = itf.interfaceNumber;
      if (alt.interfaceClass === 0x0a && !data) data = { num: itf.interfaceNumber, alt };
    }
    this.epIn = data && data.alt.endpoints.find(e => e.direction === 'in' && e.type === 'bulk');
    this.epOut = data && data.alt.endpoints.find(e => e.direction === 'out' && e.type === 'bulk');
    if (!this.epIn || !this.epOut) { try { await d.close(); } catch { /* egal */ } throw new Error('NOCDC'); }
    if (ctrl !== null) { try { await d.claimInterface(ctrl); } catch (e) { console.warn('Steuer-Interface:', e); } }
    await d.claimInterface(data.num);
    const idx = ctrl ?? data.num;
    const lc = new DataView(new ArrayBuffer(7));        // 115200 Baud, 1 Stoppbit, keine Parität, 8 Bit
    lc.setUint32(0, BAUD, true); lc.setUint8(4, 0); lc.setUint8(5, 0); lc.setUint8(6, 8);
    try { await d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: idx }, lc.buffer); }
    catch (e) { console.warn('SET_LINE_CODING:', e); }
    // DTR und RTS in EINEM Befehl setzen (wie pyserial). Getrennt gesetzt kann der ESP dabei neu starten.
    try { await d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x22, value: 0x03, index: idx }); }
    catch (e) { console.warn('SET_CONTROL_LINE_STATE:', e); }

    const ep = this.epIn.endpointNumber, size = Math.max(64, this.epIn.packetSize || 64) * 16;
    this.loop = (async () => {
      while (!this.closing) {
        try {
          const r = await d.transferIn(ep, size);
          if (r.status === 'stall') { await d.clearHalt('in', ep); continue; }
          if (r.data && r.data.byteLength) onData(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength));
        } catch (e) {
          if (!this.closing) { console.warn('USB-Lesefehler:', e); onLost(); }
          return;
        }
      }
    })();
  }
  async write(u8) { await this.dev.transferOut(this.epOut.endpointNumber, u8); }
  async close() {
    this.closing = true;
    try { await this.dev.close(); } catch { /* egal */ }   // bricht ein hängendes transferIn ab
    try { await this.loop; } catch { /* egal */ }
  }
}

const conn = {
  source: null,     // 'usb' | 'serial' | 'demo' | null
  link: null,
  mode: null,       // 'measure' | 'service' | null
  lastLineAt: 0,
};
let statusState = '';
function setStatus(state, text) {
  const led = $('led');
  if (statusState !== state) { led.className = 'led ' + state; statusState = state; }
  if ($('status').textContent !== text) $('status').textContent = text;
}
function updateConnButtons() {
  const on = !!conn.source;
  $('btnConnect').hidden = on;
  $('btnDisconnect').hidden = !on;
  $('btnDemo').textContent = conn.source === 'demo' ? 'Demo beenden' : 'Demo';
  $('btnConnect').disabled = !(HAS_USB || HAS_SERIAL);
  const hw = conn.source && conn.mode === 'measure';
  $('btnTara').disabled = !hw; $('btnRst').disabled = !hw;
}

async function openLink(link) {
  if (conn.source) await disconnect();
  setStatus('orange', 'Verbinde …');
  const split = new LineSplitter(handleLine);
  try {
    await link.open(u8 => split.push(u8), () => onLost(link));
  } catch (e) {
    console.warn(e);
    setStatus('red', e.message === 'NOCDC'
      ? 'Gerät hat keine USB-CDC-Schnittstelle (CH340/CP2102 nicht unterstützt)'
      : 'Gerät nicht verfügbar (von anderer App oder anderem Programm belegt?)');
    return false;
  }
  conn.link = link; conn.source = link instanceof UsbLink ? 'usb' : 'serial'; conn.mode = null;
  conn.lastLineAt = performance.now();
  setStatus('orange', 'Verbunden – warte auf Daten …');
  updateConnButtons();
  return true;
}

function onLost(link) {
  if (conn.link !== link) return;
  link.closing = true;
  conn.link = null; conn.source = null; conn.mode = null;
  setStatus('red', 'Verbindung verloren – warte auf Gerät …');
  updateConnButtons();
}

async function disconnect() {
  if (conn.source === 'demo') stopDemo();
  else if (conn.link) { const l = conn.link; conn.link = null; await l.close(); }
  conn.source = null; conn.mode = null;
  setStatus('', 'Nicht verbunden');
  updateConnButtons();
}

let sendChain = Promise.resolve();
function send(cmd) {
  sendChain = sendChain.then(() => sendNow(cmd));
  return sendChain;
}
async function sendNow(cmd) {
  if (conn.source === 'demo') { demoCommand(cmd); return true; }
  if (!conn.link) { toast('Nicht verbunden'); return false; }
  try { await conn.link.write(new TextEncoder().encode(cmd + '\n')); return true; }
  catch (e) { console.warn(e); toast('Senden fehlgeschlagen'); return false; }
}

/** Freigegebene Geräte nacheinander probieren; bleibt beim ersten, das Prüfstandsdaten liefert.
    Geöffnet werden nur Geräte, die der Nutzer dieser App selbst freigegeben hat. */
async function autoConnect(links) {
  for (const l of links) {
    if (conn.source) return;
    if (!(await openLink(l))) continue;
    const t0 = performance.now();
    while (performance.now() - t0 < 3500 && conn.link === l && !conn.mode) await sleep(100);
    if (conn.mode) return;
    if (links.length > 1) await disconnect();
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- Zeilen auswerten ---------- */
let serviceOpen = false, serviceSuppressUntil = 0, ackWaiter = null, svcDeviceArm = NaN;

function handleLine(raw) {
  conn.lastLineAt = performance.now();
  const line = raw.replace(/\*[0-9A-Fa-f]{0,2}$/, '');      // Prüfsummen-Anhang *00 abschneiden
  if (line[0] === '$') {
    const p = line.split(';');
    if (p.length < 5) return;
    const cur = parseFloat(p[2]), hw = parseFloat(p[3]);
    if (!Number.isFinite(cur)) return;
    if (conn.mode !== 'measure') { conn.mode = 'measure'; updateConnButtons(); }
    setStatus('green', conn.source === 'demo' ? 'Demo-Modus (simulierte Daten)' : 'Messbetrieb');
    onSample(cur, hw);
  } else if (line.startsWith('#WELCOME')) {
    if (conn.mode !== 'service') { conn.mode = 'service'; updateConnButtons(); }
    setStatus('blue', 'Service-Modus');
    if (!serviceOpen && performance.now() > serviceSuppressUntil) openService(line);
  } else if (line.startsWith('#ACK_SAVE')) {
    if (ackWaiter) { ackWaiter('ack'); ackWaiter = null; }
  } else if (line.startsWith('#NAK_SAVE')) {
    if (ackWaiter) { ackWaiter('nak'); ackWaiter = null; }
  }
}

function onSample(cur, hw) {
  S.samples++;
  // Median über 5 Werte gegen EMV-Spitzen (wie main.py)
  S.filterBuf.push(cur); S.filterBuf.shift();
  const sorted = [...S.filterBuf].sort((a, b) => a - b);
  let v = sorted[2];
  if (Math.abs(v) < 0.02) v = 0;
  S.live = v;
  if (Number.isFinite(hw)) S.hwPeak = hw;
  if (Math.abs(v) > Math.abs(S.peak)) S.peak = v;              // Peak aus gefilterten Werten

  if (S.autoArmed && !S.recording && Math.abs(v) > settings.autoThr) {
    setAuto(false);
    startRec();
  }
  if (S.recording) {
    const t = (performance.now() - S.startTime) / 1000 + S.timeOffset;
    S.xs.push(t); S.ys.push(v);
    S.unsaved = true;
    chartDirty = true;
  }
  uiDirty = true;
}

/* ---------- Recorder ---------- */
function startRec() {
  if (S.recording) return;
  S.recording = true;
  S.startTime = performance.now();
  S.timeOffset = S.xs.length ? S.xs[S.xs.length - 1] : 0;
  wakeLock(true);
  updateRecButtons();
}
function pauseRec() {
  S.recording = false;
  wakeLock(false);
  updateRecButtons();
}
function newMeasurement() {
  if (S.recording) return;
  if (S.unsaved && S.xs.length && !confirm('Die aktuelle Messung ist nicht gespeichert. Trotzdem verwerfen?')) return false;
  S.xs = []; S.ys = []; S.timeOffset = 0; S.peak = 0; S.unsaved = false;
  if (conn.mode === 'measure') send('#RST');                  // HW-Peak mit zurücksetzen
  chartDirty = uiDirty = true;
  updateRecButtons();
  return true;
}
function setAuto(on) {
  S.autoArmed = on;
  const b = $('btnAuto');
  b.classList.toggle('armed', on);
  b.textContent = on ? `⏳ Wartet auf Last > ${fmtDe(settings.autoThr, 2)} kg …` : `⚡ Auto-Start (> ${fmtDe(settings.autoThr, 2)} kg)`;
}
function updateRecButtons() {
  $('btnStart').disabled = S.recording;
  $('btnStart').textContent = S.xs.length ? '▶ Weiter' : '▶ Start';
  $('btnPause').disabled = !S.recording;
  $('btnNew').disabled = S.recording;
  $('btnAuto').disabled = S.recording;
  const has = S.xs.length > 0;
  $('btnCsv').disabled = !has; $('btnPng').disabled = !has && !S.overlays.length;
}

let wl = null;
async function wakeLock(on) {
  try {
    if (on && 'wakeLock' in navigator && !wl) { wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', () => { wl = null; }); }
    if (!on && wl) { await wl.release(); wl = null; }
  } catch { /* nicht unterstützt */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.recording) wakeLock(true); });

/* ---------- Anzeige ---------- */
function renderUI() {
  $('liveKg').textContent = fmt(S.live);
  $('liveNm').textContent = fmt(nm(S.live));
  $('peakKg').textContent = fmt(S.peak);
  $('peakNm').textContent = fmt(nm(S.peak));
  $('hwPeak').textContent = 'HW-Peak (roh): ' + (Number.isFinite(S.hwPeak) ? fmt(S.hwPeak) + ' kg' : '–');
  const n = S.xs.length;
  $('recInfo').textContent = n ? `${n} Werte · ${fmt(S.xs[n - 1], 1)} s${S.recording ? ' · ● REC' : ''}` : (S.autoArmed ? 'Auto-Start bereit' : '');
}

/* ---------- Diagramm ---------- */
const cv = $('chart'), ctx = cv.getContext('2d');
let hoverPx = null;

function resizeCanvas() {
  const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  cv.width = Math.max(1, Math.round(r.width * dpr));
  cv.height = Math.max(1, Math.round(r.height * dpr));
  chartDirty = true;
}
new ResizeObserver(resizeCanvas).observe($('chartWrap'));

function niceStep(range, target) {
  const raw = range / Math.max(1, target), mag = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}
function lowerBound(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; }

function drawChart(c, W, H, opt = {}) {
  const k = settings.unit === 'Nm' ? G * settings.arm / 1000 : 1;
  const unitLbl = settings.unit === 'Nm' ? 'Drehmoment [Nm]' : 'Last [kg]';
  c.fillStyle = '#000'; c.fillRect(0, 0, W, H);

  const series = [];
  for (const o of S.overlays) if (o.visible) series.push({ xs: o.xs, ys: o.ys, color: o.color, dash: true, w: 1.4 });
  series.push({ xs: S.xs, ys: S.ys, color: '#00ff00', dash: false, w: 2.4, main: true });

  // X-Bereich
  let x0 = Infinity, x1 = -Infinity;
  if (settings.view === 'win' && S.xs.length) { x1 = Math.max(10, S.xs[S.xs.length - 1]); x0 = x1 - 10; }
  else {
    for (const s of series) if (s.xs.length) { x0 = Math.min(x0, s.xs[0]); x1 = Math.max(x1, s.xs[s.xs.length - 1]); }
    if (!Number.isFinite(x0)) { x0 = 0; x1 = 10; }
    if (x1 - x0 < 1) x1 = x0 + 1;
  }
  // Y-Bereich über sichtbare Punkte
  let y0 = 0, y1 = 0;
  for (const s of series) {
    const i0 = lowerBound(s.xs, x0), i1 = lowerBound(s.xs, x1 + 1e-9);
    for (let i = Math.max(0, i0 - 1); i < Math.min(s.ys.length, i1 + 1); i++) { const v = s.ys[i] * k; if (v < y0) y0 = v; if (v > y1) y1 = v; }
  }
  if (y1 - y0 < 0.1) { y1 = Math.max(y1, 0.1); }
  const pad = (y1 - y0) * 0.08; y1 += pad; if (y0 < 0) y0 -= pad;

  const L = 58, R = 14, T = opt.title ? 34 : 12, B = 38;
  const pw = W - L - R, ph = H - T - B;
  const X = x => L + (x - x0) / (x1 - x0) * pw;
  const Y = y => T + ph - (y - y0) / (y1 - y0) * ph;

  if (opt.title) { c.fillStyle = '#ddd'; c.font = 'bold 15px system-ui, sans-serif'; c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillText(opt.title, L, 17); }

  // Raster + Achsen
  c.font = '11px system-ui, sans-serif'; c.lineWidth = 1;
  const xs = niceStep(x1 - x0, pw / 90), ys = niceStep(y1 - y0, ph / 50);
  c.strokeStyle = 'rgba(255,255,255,0.12)'; c.fillStyle = '#9a9a9a';
  c.textAlign = 'center'; c.textBaseline = 'top';
  for (let v = Math.ceil(x0 / xs) * xs; v <= x1 + 1e-9; v += xs) {
    const px = Math.round(X(v)) + 0.5; c.beginPath(); c.moveTo(px, T); c.lineTo(px, T + ph); c.stroke();
    c.fillText(+v.toFixed(6) + '', px, T + ph + 5);
  }
  c.textAlign = 'right'; c.textBaseline = 'middle';
  for (let v = Math.ceil(y0 / ys) * ys; v <= y1 + 1e-9; v += ys) {
    const py = Math.round(Y(v)) + 0.5; c.beginPath(); c.moveTo(L, py); c.lineTo(L + pw, py); c.stroke();
    c.fillText((+v.toFixed(6)).toString().replace('.', ','), L - 6, py);
  }
  if (y0 < 0) { c.strokeStyle = 'rgba(255,255,255,0.35)'; const py = Math.round(Y(0)) + 0.5; c.beginPath(); c.moveTo(L, py); c.lineTo(L + pw, py); c.stroke(); }
  c.fillStyle = '#bbb'; c.textAlign = 'center'; c.textBaseline = 'bottom'; c.fillText('Zeit [s]', L + pw / 2, H - 3);
  c.save(); c.translate(13, T + ph / 2); c.rotate(-Math.PI / 2); c.textBaseline = 'middle'; c.fillText(unitLbl, 0, 0); c.restore();

  // Kurven
  c.save(); c.beginPath(); c.rect(L, T, pw, ph); c.clip();
  for (const s of series) {
    const n = s.xs.length; if (!n) continue;
    const i0 = Math.max(0, lowerBound(s.xs, x0) - 1), i1 = Math.min(n, lowerBound(s.xs, x1) + 1);
    c.strokeStyle = s.color; c.lineWidth = s.w; c.setLineDash(s.dash ? [6, 4] : []); c.lineJoin = 'round';
    c.beginPath();
    if (i1 - i0 < pw * 3) {
      for (let i = i0; i < i1; i++) { const px = X(s.xs[i]), py = Y(s.ys[i] * k); i === i0 ? c.moveTo(px, py) : c.lineTo(px, py); }
    } else {                                           // Min/Max je Pixelspalte
      let col = null, mn = 0, mx = 0, first = true;
      const flush = () => { const a = Y(mn * k), b = Y(mx * k); if (first) { c.moveTo(col, a); first = false; } else c.lineTo(col, a); c.lineTo(col, b); };
      for (let i = i0; i < i1; i++) {
        const px = Math.floor(X(s.xs[i])), v = s.ys[i];
        if (px !== col) { if (col !== null) flush(); col = px; mn = mx = v; } else { if (v < mn) mn = v; if (v > mx) mx = v; }
      }
      if (col !== null) flush();
    }
    c.stroke();
  }
  c.setLineDash([]); c.restore();

  if (!S.xs.length && !S.overlays.length) {
    c.fillStyle = '#555'; c.font = '14px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(S.autoArmed ? 'Auto-Start bereit – Last aufbringen …' : 'Start drücken oder Auto-Start aktivieren', L + pw / 2, T + ph / 2);
  }

  // Fadenkreuz
  if (!opt.title && hoverPx !== null && S.xs.length && hoverPx >= L && hoverPx <= L + pw) {
    const t = x0 + (hoverPx - L) / pw * (x1 - x0);
    let i = lowerBound(S.xs, t); if (i >= S.xs.length) i = S.xs.length - 1;
    if (i > 0 && Math.abs(S.xs[i - 1] - t) < Math.abs(S.xs[i] - t)) i--;
    const px = X(S.xs[i]), py = Y(S.ys[i] * k);
    c.strokeStyle = 'rgba(255,255,255,0.4)'; c.beginPath(); c.moveTo(px, T); c.lineTo(px, T + ph); c.stroke();
    c.fillStyle = '#00ff00'; c.beginPath(); c.arc(px, py, 4, 0, Math.PI * 2); c.fill();
    const txt = `${fmtDe(S.xs[i], 2)} s  ·  ${fmtDe(S.ys[i], 3)} kg  ·  ${fmtDe(nm(S.ys[i]), 3)} Nm`;
    c.font = '12px system-ui, sans-serif'; const tw = c.measureText(txt).width + 14;
    const bx = Math.min(Math.max(px - tw / 2, L), L + pw - tw);
    c.fillStyle = 'rgba(30,30,30,0.92)'; c.fillRect(bx, T + 4, tw, 22);
    c.fillStyle = '#eee'; c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillText(txt, bx + 7, T + 15);
  }
}

function renderChart() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawChart(ctx, cv.width / dpr, cv.height / dpr);
}
cv.addEventListener('pointermove', e => { const r = cv.getBoundingClientRect(); hoverPx = e.clientX - r.left; chartDirty = true; });
cv.addEventListener('pointerleave', () => { hoverPx = null; chartDirty = true; });

function frame() {
  if (uiDirty) { renderUI(); uiDirty = false; }
  if (chartDirty) { renderChart(); chartDirty = false; }
  requestAnimationFrame(frame);
}

/* ---------- Dateien ---------- */
function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
async function saveBlob(blob, name, desc, ext, mime) {
  if (window.showSaveFilePicker) {
    try {
      const h = await showSaveFilePicker({ suggestedName: name, types: [{ description: desc, accept: { [mime]: [ext] } }] });
      const w = await h.createWritable(); await w.write(blob); await w.close();
      return true;
    } catch (e) { if (e.name === 'AbortError') return false; console.warn(e); }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return true;
}

/** CSV wie main.py: Semikolon, Dezimalkomma (jetzt auch in der Zeitspalte), UTF-8 mit BOM für Excel */
function buildCsv() {
  let s = 'Zeit [s];Last [kg];Drehmoment [Nm]\r\n';
  for (let i = 0; i < S.xs.length; i++) s += `${fmtDe(S.xs[i], 4)};${fmtDe(S.ys[i], 4)};${fmtDe(nm(S.ys[i]), 4)}\r\n`;
  return '﻿' + s;
}
async function exportCsv() {
  if (!S.xs.length) return;
  const ok = await saveBlob(new Blob([buildCsv()], { type: 'text/csv;charset=utf-8' }), `Dyno_${stamp()}.csv`, 'CSV-Datei', '.csv', 'text/csv');
  if (ok) { S.unsaved = false; toast('CSV gespeichert'); }
}
async function exportPng() {
  const W = 1600, H = 900, c = document.createElement('canvas'); c.width = W; c.height = H;
  const title = `DynoCheck · ${new Date().toLocaleString('de-DE')} · Peak ${fmtDe(S.peak, 2)} kg / ${fmtDe(nm(S.peak), 2)} Nm · Hebelarm ${fmtDe(settings.arm, 1)} mm`;
  drawChart(c.getContext('2d'), W, H, { title });
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  if (await saveBlob(blob, `Dyno_${stamp()}.png`, 'PNG-Bild', '.png', 'image/png')) toast('PNG gespeichert');
}
async function exportJson() {
  const data = {
    app: SLUG, format: 1, gespeichert: new Date().toISOString(),
    einstellungen: { hebelarm_mm: settings.arm, autostart_kg: settings.autoThr },
    messung: { peak_kg: S.peak, zeit_s: S.xs, last_kg: S.ys },
    vergleich: S.overlays.map(o => ({ name: o.name, zeit_s: o.xs, last_kg: o.ys })),
  };
  if (await saveBlob(new Blob([JSON.stringify(data)], { type: 'application/json' }), `Dyno_Sitzung_${stamp()}.json`, 'JSON-Sitzung', '.json', 'application/json')) {
    S.unsaved = false; toast('Sitzung gespeichert');
  }
}

function parseCsv(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const xs = [], ys = [];
  for (let i = 1; i < lines.length; i++) {                     // Kopfzeile überspringen (wie main.py)
    const c = lines[i].split(';');
    if (c.length < 2) continue;
    const t = num(c[0]), v = num(c[1]);
    if (Number.isFinite(t) && Number.isFinite(v)) { xs.push(t); ys.push(v); }
  }
  return { xs, ys };
}
function addOverlay(name, xs, ys) {
  if (!xs.length) { toast(`${name}: keine Messwerte gefunden`); return; }
  // nach Zeit sortieren, falls nötig (Diagramm nutzt binäre Suche)
  if (xs.some((x, i) => i && x < xs[i - 1])) {
    const idx = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
    xs = idx.map(i => xs[i]); ys = idx.map(i => ys[i]);
  }
  const color = COLORS[S.overlays.length % COLORS.length];
  S.overlays.push({ name, color, xs, ys, visible: true });
  renderOverlayList(); chartDirty = true; updateRecButtons();
}
async function loadFiles(files) {
  for (const f of files) {
    try {
      const text = await f.text();
      if (/\.json$/i.test(f.name) || text.trim().startsWith('{')) loadSession(JSON.parse(text), f.name);
      else { const { xs, ys } = parseCsv(text); addOverlay(f.name, xs, ys); }
    } catch (e) { console.warn(e); toast(`${f.name}: Datei nicht lesbar`); }
  }
}
function loadSession(d, fname) {
  if (!d || d.app !== SLUG || !d.messung) { toast(`${fname}: keine DynoCheck-Sitzung`); return; }
  if (S.recording) { toast('Erst die laufende Aufnahme pausieren'); return; }
  if (S.unsaved && S.xs.length && !confirm('Aktuelle Messung durch die geladene Sitzung ersetzen?')) return;
  const e = d.einstellungen || {};
  if (Number.isFinite(e.hebelarm_mm) && e.hebelarm_mm > 0) settings.arm = e.hebelarm_mm;
  if (Number.isFinite(e.autostart_kg) && e.autostart_kg >= 0) settings.autoThr = e.autostart_kg;
  saveSettings(); syncInputs();
  S.xs = (d.messung.zeit_s || []).map(Number); S.ys = (d.messung.last_kg || []).map(Number);
  S.peak = S.ys.reduce((p, v) => Math.abs(v) > Math.abs(p) ? v : p, 0);
  S.overlays = [];
  for (const o of d.vergleich || []) addOverlay(o.name || 'Vergleich', (o.zeit_s || []).map(Number), (o.last_kg || []).map(Number));
  S.unsaved = false;
  renderOverlayList(); updateRecButtons(); chartDirty = uiDirty = true;
  toast('Sitzung geladen');
}
function renderOverlayList() {
  const ul = $('overlayList'); ul.innerHTML = '';
  if (!S.overlays.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'keine – CSV laden oder ablegen'; ul.appendChild(li); return; }
  S.overlays.forEach((o, idx) => {
    const li = document.createElement('li');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = o.visible;
    cb.addEventListener('change', () => { o.visible = cb.checked; chartDirty = true; });
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = o.color;
    const n = document.createElement('span'); n.className = 'nm'; n.textContent = o.name; n.title = o.name; n.style.color = o.color;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '×'; x.title = 'Entfernen';
    x.addEventListener('click', () => { S.overlays.splice(idx, 1); renderOverlayList(); chartDirty = true; updateRecButtons(); });
    li.append(cb, sw, n, x); ul.appendChild(li);
  });
}

/* ---------- Service-Menü ---------- */
const svc = $('svc');
function openService(line) {
  serviceOpen = true;
  const p = line.split(';');
  $('svcSn').textContent = p[1] || '?';
  $('svcModel').textContent = p[2] || '?';
  $('svcArm').value = p[3] ?? '125.0';
  svcDeviceArm = num(p[3]);
  $('svcK').value = p[4] ?? '100000.0';
  $('svcTrig').value = p[5] ?? '0.20';
  for (const id of ['svcArm', 'svcK', 'svcTrig']) $(id).classList.remove('bad');
  svcMsg('', '');
  $('svcSave').disabled = $('svcCancel').disabled = false;
  svc.showModal();
}
function svcMsg(text, cls) { const m = $('svcMsg'); m.textContent = text; m.className = cls; }
function closeService(adoptArm) {
  if ($('svcAdopt').checked && Number.isFinite(adoptArm) && adoptArm > 0) {
    settings.arm = adoptArm; saveSettings(); syncInputs(); uiDirty = chartDirty = true;
  }
  serviceSuppressUntil = performance.now() + 4000;   // gepufferte #WELCOME-Zeilen nicht erneut öffnen
  serviceOpen = false;
  conn.mode = null;
  if (svc.open) svc.close();
  setStatus('orange', 'ESP startet neu …');
  updateConnButtons();
}
async function serviceSave() {
  const arm = num($('svcArm').value), k = num($('svcK').value), trig = num($('svcTrig').value);
  const bad = { svcArm: !(arm > 0 && arm <= 2000), svcK: !(k > 1), svcTrig: !(trig >= 0 && trig < 1000) };
  for (const id in bad) $(id).classList.toggle('bad', bad[id]);
  if (Object.values(bad).some(Boolean)) {
    svcMsg('Ungültige Werte: Hebellänge 0–2000 mm, K größer als 1 (sonst verwirft der ESP alles), Trigger ≥ 0.', 'err');
    return;
  }
  $('svcSave').disabled = $('svcCancel').disabled = true;
  svcMsg('Speichere …', '');
  const ack = new Promise(r => { ackWaiter = r; setTimeout(() => r('timeout'), 2500); });
  await send(`#SET_ALL;${arm};${k};${trig}`);
  const res = await ack;
  if (res !== 'ack') {
    ackWaiter = null;
    svcMsg(res === 'nak' ? 'Der ESP hat die Werte abgelehnt. Nichts gespeichert.'
      : 'Keine Bestätigung vom ESP. Wahrscheinlich nichts gespeichert – nochmal versuchen oder abbrechen.', 'err');
    $('svcSave').disabled = $('svcCancel').disabled = false;
    return;
  }
  svcMsg('Im Flash gespeichert ✓ – Neustart …', 'ok');
  await send('#EXIT');
  await sleep(600);
  closeService(arm);
  toast('Kalibrierung gespeichert, ESP startet neu');
}
async function serviceCancel() {
  await send('#EXIT');
  closeService(svcDeviceArm);                         // im Gerät gespeicherter Wert
}
$('svcSave').addEventListener('click', serviceSave);
$('svcCancel').addEventListener('click', serviceCancel);
svc.addEventListener('cancel', e => { e.preventDefault(); serviceCancel(); });   // Esc

/* ---------- Demo (simulierter Prüfstand) ---------- */
let demoTimer = null;
const demo = { t0: 0, tare: 0, raw: 0, hw: 0, id: 0, pending: [] };
async function startDemo() {
  if (conn.source) await disconnect();
  conn.source = 'demo'; conn.mode = null;
  Object.assign(demo, { t0: performance.now(), tare: 0, raw: 0, hw: 0, id: 0 });
  demoTimer = setInterval(() => {
    const t = (performance.now() - demo.t0) / 1000, c = t % 12;
    let kg = 0;
    if (c > 2 && c < 8) { const u = (c - 2) / 6; kg = 1.6 * Math.sin(u * Math.PI / 2) * (1 - 0.15 * u) + 0.05 * Math.sin(c * 30); }
    else if (c >= 8 && c < 8.5) kg = 1.4 * (1 - (c - 8) / 0.5);
    kg += (Math.random() - 0.5) * 0.012;
    if (Math.random() < 0.01) kg += 2.2;                                         // EMV-Spitze
    demo.raw = kg;
    let v = kg - demo.tare; if (Math.abs(v) < 0.005) v = 0;
    if (Math.abs(v) > Math.abs(demo.hw)) demo.hw = v;
    handleLine(`$${demo.id++ & 255};0;${v.toFixed(3)};${demo.hw.toFixed(3)};${(v * G * 0.125).toFixed(2)}*00`);
  }, 25);
  updateConnButtons();
}
function stopDemo() { clearInterval(demoTimer); demoTimer = null; }
function demoCommand(cmd) {
  if (cmd === '#RST') demo.hw = 0;
  else if (cmd === '#TARA') demo.tare = demo.raw;
  else if (cmd.startsWith('#SET_ALL;')) setTimeout(() => handleLine('#ACK_SAVE'), 150);
}

/* ---------- Eingaben ---------- */
function syncInputs() {
  $('inpArm').value = fmtDe(settings.arm, 1);
  $('inpThr').value = fmtDe(settings.autoThr, 2);
  for (const b of $('segView').children) b.classList.toggle('on', b.dataset.v === settings.view);
  for (const b of $('segUnit').children) b.classList.toggle('on', b.dataset.v === settings.unit);
  setAuto(S.autoArmed);
}
function bindNumber(id, key, ok) {
  const el = $(id);
  el.addEventListener('input', () => {
    const v = num(el.value), good = ok(v);
    el.classList.toggle('bad', !good);
    if (good) { settings[key] = v; saveSettings(); uiDirty = chartDirty = true; if (key === 'autoThr') setAuto(S.autoArmed); }
  });
  el.addEventListener('blur', () => { el.classList.remove('bad'); syncInputs(); });
}
bindNumber('inpArm', 'arm', v => v > 0 && v <= 2000);
bindNumber('inpThr', 'autoThr', v => v >= 0 && v < 100);
for (const [seg, key] of [['segView', 'view'], ['segUnit', 'unit']]) {
  $(seg).addEventListener('click', e => { const v = e.target.dataset.v; if (!v) return; settings[key] = v; saveSettings(); syncInputs(); chartDirty = true; });
}

$('btnStart').addEventListener('click', startRec);
$('btnPause').addEventListener('click', pauseRec);
$('btnNew').addEventListener('click', newMeasurement);
$('btnAuto').addEventListener('click', () => {
  if (S.autoArmed) { setAuto(false); chartDirty = true; return; }
  if (newMeasurement() === false) return;
  setAuto(true); chartDirty = true;
});
$('btnCsv').addEventListener('click', exportCsv);
$('btnPng').addEventListener('click', exportPng);
$('btnJson').addEventListener('click', exportJson);
$('btnLoad').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', e => { loadFiles([...e.target.files]); e.target.value = ''; });
$('btnClearOv').addEventListener('click', () => { S.overlays = []; renderOverlayList(); chartDirty = true; updateRecButtons(); });
$('btnTara').addEventListener('click', () => send('#TARA'));
$('btnRst').addEventListener('click', () => { S.peak = 0; uiDirty = true; send('#RST'); });
$('btnDisconnect').addEventListener('click', disconnect);
$('btnDemo').addEventListener('click', () => conn.source === 'demo' ? disconnect() : startDemo());
$('btnConnect').addEventListener('click', async () => {
  try {
    if (USE_USB) await openLink(new UsbLink(await navigator.usb.requestDevice({ filters: USB_FILTERS })));
    else await openLink(new SerialLink(await navigator.serial.requestPort()));
  } catch (e) { if (e.name !== 'NotFoundError') { console.warn(e); toast('Verbindung fehlgeschlagen'); } }   // NotFoundError = Auswahl abgebrochen
});

// Drag & Drop auf das Diagramm
const wrap = $('chartWrap');
wrap.addEventListener('dragover', e => { e.preventDefault(); wrap.classList.add('drag'); });
wrap.addEventListener('dragleave', () => wrap.classList.remove('drag'));
wrap.addEventListener('drop', e => { e.preventDefault(); wrap.classList.remove('drag'); loadFiles([...e.dataTransfer.files]); });

window.addEventListener('beforeunload', e => { if (S.unsaved && S.xs.length) { e.preventDefault(); e.returnValue = ''; } });

let toastTimer = null;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

/* ---------- Wächter: Datenrate, Funkstille ---------- */
setInterval(() => {
  S.rate = S.samples; S.samples = 0;
  $('rate').textContent = conn.source && conn.mode === 'measure' ? `${S.rate} Hz` : '';
  if ((conn.source === 'serial' || conn.source === 'usb') && performance.now() - conn.lastLineAt > 2500) {
    setStatus('orange', conn.mode ? 'Keine Daten mehr – Kabel/ESP prüfen' : 'Verbunden – keine Prüfstandsdaten an diesem Port');
  }
}, 1000);

/* ---------- Start ---------- */
(function init() {
  syncInputs(); renderOverlayList(); updateRecButtons(); updateConnButtons(); resizeCanvas();
  requestAnimationFrame(frame);

  const banner = $('banner');
  if (USE_USB) {
    navigator.usb.addEventListener('connect', e => { if (!conn.source) autoConnect([new UsbLink(e.device)]); });
    navigator.usb.addEventListener('disconnect', e => { if (conn.link && conn.link.dev === e.device) onLost(conn.link); });
    navigator.usb.getDevices().then(ds => { if (ds.length && !conn.source) autoConnect(ds.map(d => new UsbLink(d))); });
  } else if (HAS_SERIAL) {
    navigator.serial.addEventListener('connect', e => { if (!conn.source) autoConnect([new SerialLink(e.target)]); });
    navigator.serial.getPorts().then(ps => { if (ps.length && !conn.source) autoConnect(ps.map(p => new SerialLink(p))); });
  } else {
    banner.textContent = 'Dieser Browser kann keine USB-Geräte ansprechen. Für den Prüfstand Chrome auf Android (oder Chrome/Edge am PC) verwenden. Demo, Auswertung und CSV/JSON-Laden funktionieren trotzdem.';
    banner.classList.add('show');
  }

  const sicher = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
  if ('serviceWorker' in navigator && sicher) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }
})();
