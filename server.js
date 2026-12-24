'use strict';
// Lower third maker — local app. Serves the tool at http://localhost:5155 and talks to the ATEM switcher.
// Detailed transfer logging (Start (debug log).bat sets LT_DEBUG=1); must be set before atem-connection loads
if (process.env.LT_DEBUG) process.env.DEBUG = 'atem-connection:data-transfer*,atem-connection:atem';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { exec, execFile, spawn } = require('child_process');
const { Worker } = require('worker_threads');
require('./atem-retry-fix'); // uploads while ATEM Software Control is open
const { holdClip, releaseClip } = require('./clip-hold');
const { Atem, Enums, Util } = require('atem-connection');

const { version: VERSION } = require('./package.json'); // the only place the version is written
const PORT = 5155;
const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const DIR = {
  assets: path.join(ROOT, 'assets'),
  fonts: path.join(ROOT, 'fonts'),
  exports: path.join(ROOT, 'exports'),
  cache: path.join(ROOT, '.cache'),
};
for (const d of Object.values(DIR)) fs.mkdirSync(d, { recursive: true });

const CFG_FILE = path.join(ROOT, 'config.json');
let cfg = { ip: '192.168.10.240', dsk: 1, mp: 1, keepClip: true, clips: null };
try { Object.assign(cfg, JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'))); } catch (e) { /* first run */ }
const saveCfg = () => fsp.writeFile(CFG_FILE, JSON.stringify(cfg, null, 2)).catch(() => {});

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ ATEM */
let atem = null;
const conn = { state: 'disconnected', error: '' };
const xfer = { at: 0, preparing: false, turn: false, busyAt: 0, freeSince: 0, resends: 0, errors: {} }; // at = when the switcher last took a frame, busyAt = last said "retry", turn = it gave us the clip

async function connect(ip) {
  if (atem) {
    const old = atem;
    atem = null;
    old.removeAllListeners();
    await letGo(old);
    await old.disconnect().catch(() => {});
    await old.destroy().catch(() => {});
  }
  const a = new Atem();
  atem = a;
  conn.state = 'connecting';
  conn.error = '';
  a.on('connected', () => { if (atem === a) { conn.state = 'connected'; conn.error = ''; log('ATEM connected', ip, info().model); if (cfg.keepClip) hold(a); } });
  a.on('disconnected', () => { if (atem === a) { conn.state = 'connecting'; log('ATEM disconnected, retrying'); } });
  a.on('error', (e) => { if (atem === a) conn.error = String(e && e.message || e); });
  // kept for the upload log: tells a network problem from a switcher problem
  a.on('info', (m) => { if (/^(Resending|Packet timed out)/.test(m)) xfer.resends++; });
  a.on('receivedCommands', (cs) => { for (const c of cs)
    if (c.constructor.name === 'DataTransferErrorCommand') { const k = c.properties.errorCode; xfer.errors[k] = (xfer.errors[k] || 0) + 1; if (k === 1) xfer.busyAt = Date.now(); }
    else if (c.constructor.name === 'LockStateUpdateCommand' && c.properties.index === 1) xfer.freeSince = c.properties.locked ? 0 : Date.now(); });
  a.connect(ip).catch((e) => { if (atem === a) { conn.state = 'error'; conn.error = String(e && e.message || e); } });
}

// Clip 1 stays ours while connected, so ATEM Software Control can stay open (see clip-hold.js)
function hold(a) {
  const t0 = Date.now();
  try { holdClip(a).then(() => log(`clip 1 reserved${Date.now() - t0 > 3000 ? ` after ${Math.round((Date.now() - t0) / 1000)}s` : ''}`), () => {}); }
  catch (e) { log('could not reserve clip 1:', e.message); }
}
async function letGo(a) {
  try { releaseClip(a); } catch (e) { return; }
  await sleep(150); // let the message out before the connection closes
}

function fpsOf(modeName) {
  // e.g. N4KHDp2997, N1080p25, N1080i5994
  const m = /([pi])(\d+)$/.exec(modeName || '');
  if (!m) return null;
  const d = m[2];
  let f = d.length > 2 ? Number(d) / 100 : Number(d);
  if (f === 23.98) f = 24000 / 1001;
  if (f === 29.97) f = 30000 / 1001;
  if (f === 59.94) f = 60000 / 1001;
  if (m[1] === 'i') f /= 2; // interlaced: frames, not fields
  return f;
}

function info() {
  const s = atem && atem.state;
  if (!s) return {};
  const vm = s.settings && s.settings.videoMode;
  const name = Enums.VideoMode[vm] || '';
  const mi = Util.getVideoModeInfo(vm);
  const fps = fpsOf(name);
  const pool = s.settings && s.settings.mediaPool;
  const capacity = pool ? pool.maxFrames.reduce((a, b) => a + b, 0) + pool.unassignedFrames : null;
  return {
    model: s.info && s.info.productIdentifier,
    video: mi && fps ? { width: mi.width, height: mi.height, fps, label: `${mi.height}${name.includes('i') && !name.includes('4K') ? 'i' : 'p'}${Math.round(fps * 100) / 100}` } : null,
    pool: pool ? { maxFrames: pool.maxFrames, unassigned: pool.unassignedFrames, capacity } : null,
    clipCount: s.info && s.info.mediaPool && s.info.mediaPool.clipCount,
  };
}

function clipsReady() {
  const c = cfg.clips;
  if (!c || !c.total || !atem || !atem.state) return null;
  const pool = atem.state.media && atem.state.media.clipPool;
  const ok = pool && pool[0] && pool[0].isUsed && pool[0].name === c.tag;
  return { ...c, ready: !!ok };
}

/* ---------------------------------------------------------------- upload */
const job = { state: 'idle', done: 0, total: 0, error: '', at: 0, secs: 0, attempt: 0, waitingSince: 0, waitAir: false, firstAt: 0 };
let pending = null; // {total, parts:[intro, pad, outro], w, h, got: frames received so far, last: when}

// The page sends the frames while the upload is already running
async function frameArrived(p, i) {
  while (!p.got.has(i)) {
    if (p !== pending) throw new Error('بدأ رفع ثاني');
    if (Date.now() - p.last > 30000) throw Object.assign(new Error('وقف تجهيز الفريمات. خل النافذة مفتوحة لين يخلص الرفع'), { final: true });
    await sleep(50);
  }
  return path.join(DIR.cache, `c0_${i}.png`);
}

// The switcher takes one frame at a time and needs over a second for each, so the next frames are prepared
// meanwhile in the background. Two workers keep up easily and leave the CPU free for OBS etc.
const WORKERS = 2;
const AHEAD = 8; // frames kept ready

function encoder(w, h) {
  const waiting = new Map(); // id -> {ok, no}
  let failed = null;
  const fail = (e) => { failed = failed || e; for (const j of waiting.values()) j.no(failed); waiting.clear(); };
  const pool = Array.from({ length: WORKERS }, () => {
    const wk = new Worker(path.join(ROOT, 'encode-worker.js'));
    wk.on('message', (m) => {
      const j = waiting.get(m.id);
      if (!j) return;
      waiting.delete(m.id);
      if (m.error) j.no(new Error(m.error));
      else j.ok({ encodedData: Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength), rawDataLength: m.rawDataLength, isRleEncoded: true, hash: m.hash });
    });
    wk.on('error', fail);
    return wk;
  });
  return {
    encode(id, file) {
      const p = new Promise((ok, no) => {
        if (failed) return no(failed);
        waiting.set(id, { ok, no });
        pool[id % pool.length].postMessage({ id, file, w, h });
      });
      p.catch(() => {}); // reported when the frame is taken, not before
      return p;
    },
    close() { fail(new Error('upload stopped')); for (const wk of pool) wk.terminate(); },
  };
}

async function* clipFrames(n, w, h) {
  // the first frame is only asked for once the switcher has locked the clip for us
  xfer.turn = true; xfer.at = Date.now(); job.waitingSince = 0;
  const enc = encoder(w, h), from = pending;
  const ready = [];
  let next = 0, prep = 0, asked = Date.now();
  const t0 = asked;
  try {
    for (let i = 0; i < n; i++) {
      while (next < n && next < i + AHEAD) { const id = next++, r = frameArrived(from, id).then((file) => enc.encode(id, file)); r.catch(() => {}); ready.push(r); }
      xfer.preparing = true;
      const frame = await ready.shift();
      xfer.preparing = false; xfer.at = Date.now();
      if (!i) job.firstAt = xfer.at;
      prep += Date.now() - asked;
      job.done = i + 1;
      if (i % 10 === 0 || i === n - 1) log(`  clip 1: frame ${i + 1}/${n}`);
      yield frame;
      xfer.at = asked = Date.now(); // the switcher has taken that frame
    }
    log(`  waited ${(prep / 1000).toFixed(1)}s for frames, ${((Date.now() - t0 - prep) / 1000).toFixed(1)}s for the switcher`);
  } finally { xfer.preparing = false; enc.close(); }
}

const UPLOAD_TRIES = 5;
const LOCK_WAIT = 15 * 60000;
const xferNote = () => `resends ${xfer.resends}, switcher errors ${JSON.stringify(xfer.errors)}`; // error 1 = busy, retry

// uploadClip() can wait forever when the switcher stops answering, so watch the frames as well:
// a frame normally takes 1-2 seconds
async function sendClip(total, w, h, tag) {
  const start = xfer.at = Date.now();
  let first = 0, told = false;
  xfer.turn = xfer.preparing = false;
  xfer.resends = 0; xfer.errors = {}; xfer.busyAt = 0;
  const sending = atem.uploadClip(0, clipFrames(total, w, h), tag);
  sending.catch(() => {}); // may still fail later, once the connection is replaced
  let timer;
  const stuck = new Promise((_, no) => {
    timer = setInterval(() => {
      const quiet = Date.now() - xfer.at;
      if (!xfer.turn) {
        // Another program (ATEM Software Control reading the clip) holds it. Reconnecting would only lose our place in the queue.
        if (quiet > 3000 && !told) { told = true; job.waitingSince = start; log('clip 1 is in use by another program — waiting for our turn'); }
        if (xfer.freeSince > start && Date.now() - xfer.freeSince > 10000) no(new Error('Clip 1 فضى بس المكسر ما عطانا الدور')); // our request got lost: ask again
        if (quiet > LOCK_WAIT) no(new Error('Clip 1 محجوز من برنامج ثاني. سكّر ATEM Software Control في كل الأجهزة وجرّب مرة ثانية'));
        return;
      }
      if (xfer.preparing) return; // waiting for us, not for the switcher
      first = first || xfer.at;
      const busy = Date.now() - xfer.busyAt < 3000; // serving another program: be more patient
      if (quiet > (busy ? 90000 : xfer.at === first ? 40000 : 12000)) no(new Error(`المكسر وقف عن الرد ${Math.round(quiet / 1000)} ثانية`));
    }, 1000);
  });
  try { await Promise.race([sending, stuck]); } finally { clearInterval(timer); job.waitingSince = 0; }
}

// Only if Clip 1 is held by ATEM Software Control on this computer when an upload starts, and the person asks for it:
// close it, and open it again after the upload. The switcher itself keeps running.
const APP_EXE = 'ATEM Software Control';
let appToReopen = '';
function switcherApp() {
  if (process.platform !== 'win32') return Promise.resolve('');
  return new Promise((ok) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-Process -Name '${APP_EXE}' -ErrorAction SilentlyContinue | Select-Object -First 1).Path`],
  { windowsHide: true, timeout: 15000 }, (e, out) => ok(String(out || '').trim())));
}
async function closeSwitcherApp() {
  const exe = await switcherApp();
  if (!exe) return;
  log('closing', APP_EXE, 'for the upload');
  // asks it to close, as its own X button does; never forced
  await new Promise((ok) => execFile('taskkill.exe', ['/IM', APP_EXE + '.exe'], { windowsHide: true }, () => ok()));
  appToReopen = exe;
  for (let i = 0; i < 10; i++) { await sleep(1000); if (!await switcherApp()) return; }
  appToReopen = '';
  log(APP_EXE, 'did not close — uploading anyway');
}
function reopenSwitcherApp() {
  if (!appToReopen) return;
  const exe = appToReopen;
  appToReopen = '';
  log('opening', APP_EXE, 'again');
  const c = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
  c.on('error', (e) => log('could not open it:', e.message));
  c.unref();
}

// The whole lower third goes in Clip 1 only (Clip 2 does not accept uploads on this switcher in UHD):
// [intro][a few identical full frames][outro]. The player pauses on one of the full frames for the hold.
async function upload(name) {
  if (!pending) throw new Error('no frames');
  if (conn.state !== 'connected') throw new Error('المكسر مو متصل');
  const { total, parts, w, h } = pending;
  const inf = info();
  if (inf.video && (inf.video.width !== w || inf.video.height !== h)) throw new Error('فورمات المكسر تغيّر، ارفع من جديد');
  const pool = inf.pool;
  job.state = 'running'; job.done = 0; job.total = total; job.error = ''; job.attempt = 0; job.firstAt = 0;
  let t0 = Date.now();
  try {
    if (live.phase !== 'idle') {
      log('upload waits for the lower third to go off air');
      job.waitAir = true;
      while (live.phase !== 'idle') { pending.last = Math.max(pending.last, Date.now() - 20000); await sleep(200); }
      job.waitAir = false;
      t0 = Date.now();
    }
    await freePlayers();
    if (pool) {
      if (total > pool.capacity) throw new Error(`يحتاج ${total} فريم والمكسر يتسع ${pool.capacity}`);
      if (pool.maxFrames[0] < total) {
        const want = pool.maxFrames.map(() => 0);
        want[0] = total;
        want[1] = pool.capacity - total;
        log('resizing media pool: clip 1 =', total, 'frames, clip 2 =', want[1]);
        await atem.setMediaPoolSettings({ maxFrames: want });
        for (let i = 0; i < 40; i++) {
          const mp = atem.state.settings.mediaPool;
          if (mp && mp.maxFrames[0] >= total) break;
          await sleep(250);
        }
        await sleep(3000);
        const now = atem.state.settings.mediaPool;
        if (now && now.maxFrames[0] < total) throw new Error(`المكسر ما قبل يكبّر Clip 1 إلى ${total} فريم (صار ${now.maxFrames[0]}). كبّره من ATEM Software Control في Media Pool`);
      }
    }
    const tag = 'LT ' + Date.now().toString(36).slice(-4);
    for (let attempt = 1; ; attempt++) {
      job.attempt = attempt; job.done = 0;
      log(`uploading clip 1 (${total} frames: ${parts.join(' + ')}), attempt ${attempt}`);
      try {
        await sendClip(total, w, h, tag);
        log(`  ${xferNote()}`);
        break;
      } catch (e) {
        log(`attempt ${attempt} failed at frame ${job.done}: ${e && e.message || e} (${xferNote()})`);
        if (attempt >= UPLOAD_TRIES || (e && e.final)) { await connect(cfg.ip); throw e; } // a new connection, so it can't carry on unnoticed
        // once a transfer hangs, the switcher stays stuck for this whole connection: start a new one
        log('reconnecting before the next attempt');
        await connect(cfg.ip);
        for (let i = 0; i < 60 && conn.state !== 'connected'; i++) await sleep(500);
        if (conn.state !== 'connected') throw new Error('انقطع الاتصال بالمكسر');
        await sleep(4000);
      }
    }
    cfg.clips = { tag, name, total, n1: parts[0], pad: parts[1], n2: parts[2], fps: inf.video ? inf.video.fps : null, w, h };
    saveCfg();
    job.state = 'done'; job.secs = (Date.now() - t0) / 1000; job.at = Date.now();
    log('uploaded', name, total, 'frames', `${job.secs.toFixed(1)}s`);
    await primePlayer().catch(() => {});
  } catch (e) {
    job.state = 'error'; job.error = String(e && e.message || e); job.at = Date.now();
    log('upload failed', job.error, `(${job.done}/${job.total} frames sent)`);
  } finally { job.waitAir = false; reopenSwitcherApp(); }
}

// A media player that still has one of our clips loaded can block writing that clip:
// park it on a still first (never one whose output is on Program right now)
async function freePlayers() {
  const players = (atem.state.media && atem.state.media.players) || [];
  const onProgram = new Set(atem.listVisibleInputs ? atem.listVisibleInputs('program') : []);
  for (let mp = 0; mp < players.length; mp++) {
    const pl = players[mp];
    if (!pl || pl.sourceType !== Enums.MediaSourceType.Clip) continue;
    if (onProgram.has(MP_FILL(mp + 1))) throw new Error(`Media Player ${mp + 1} شغال على البرنامج بكلب، طلّعه من البرنامج أول`);
    log(`parking media player ${mp + 1} on still 1 before upload`);
    await atem.setMediaPlayerSettings({ playing: false }, mp).catch(() => {});
    await atem.setMediaPlayerSource({ sourceType: Enums.MediaSourceType.Still, stillIndex: 0 }, mp);
  }
  await sleep(500);
}

/* --------------------------------------------------------------- playout */
// Clip 1 = [intro][pad: identical full frames][outro]. Play from 0, pause in the middle of the pad
// (all full frames, so a few ms of timing error is invisible), resume for the outro.
const live = { phase: 'idle', since: 0, outAt: 0 };
let timers = [];
const later = (ms, fn) => { const t = setTimeout(() => { timers = timers.filter((x) => x !== t); fn(); }, ms); timers.push(t); };
const mpIndex = () => cfg.mp - 1;
const dskIndex = () => cfg.dsk - 1;
const MP_FILL = (mp) => 3000 + mp * 10; // MP1 = 3010
const MP_KEY = (mp) => 3001 + mp * 10; // MP1 Key = 3011

async function primePlayer() {
  const mp = mpIndex();
  await atem.setMediaPlayerSource({ sourceType: Enums.MediaSourceType.Clip, clipIndex: 0 }, mp);
  await atem.setMediaPlayerSettings({ loop: false, playing: false, atBeginning: true }, mp);
}

const fpsC = () => (cfg.clips && cfg.clips.fps) || 25;
const holdFrame = () => { const c = cfg.clips; return c.n1 + Math.floor(c.pad / 2); };
function introMs() { return ((holdFrame() + 0.5) / fpsC()) * 1000; }
function outroMs() { const c = cfg.clips; return ((c.total - holdFrame()) / fpsC()) * 1000; }

async function take(holdSec) {
  if (conn.state !== 'connected') throw new Error('المكسر مو متصل');
  const c = clipsReady();
  if (!c || !c.ready) throw new Error('ارفع اللور ثيرد للمكسر أول');
  if (live.phase !== 'idle') throw new Error('اللور ثيرد شغال أصلاً');
  if (job.state === 'running') throw new Error('فيه رفع للمكسر، انتظر لين يخلص');
  const mp = mpIndex(), k = dskIndex();
  live.phase = 'in';
  try {
    await primePlayer();
    await atem.setDownstreamKeyFillSource(MP_FILL(cfg.mp), k);
    await atem.setDownstreamKeyCutSource(MP_KEY(cfg.mp), k);
    await atem.setDownstreamKeyGeneralProperties({ preMultiply: true }, k);
    await sleep(150);
    await atem.setDownstreamKeyOnAir(true, k);
    await atem.setMediaPlayerSettings({ playing: true }, mp);
  } catch (e) { live.phase = 'idle'; throw e; }
  live.since = Date.now();
  log('ON AIR', c.name, 'hold', holdSec);
  // stop on a full frame in the middle of the pad
  later(introMs(), () => {
    if (live.phase !== 'in') return;
    atem.setMediaPlayerSettings({ playing: false, clipFrame: holdFrame() }, mp).catch((e) => log('pause failed', e.message));
    live.phase = 'hold';
  });
  const hold = Math.max(0, Number(holdSec) || 0);
  live.outAt = live.since + introMs() + hold * 1000;
  later(introMs() + 120 + hold * 1000, () => out().catch((e) => log('out failed', e.message)));
}

async function out() {
  if (live.phase === 'idle' || live.phase === 'out') return;
  const wait = live.since + introMs() + 120 - Date.now();
  if (wait > 0) { live.outAt = Date.now() + wait; await sleep(wait); }
  if (live.phase === 'idle' || live.phase === 'out') return;
  live.phase = 'out';
  const mp = mpIndex(), k = dskIndex();
  await atem.setMediaPlayerSettings({ playing: true }, mp);
  log('OUT');
  await sleep(outroMs() + 300);
  await atem.setDownstreamKeyOnAir(false, k).catch(() => {});
  await primePlayer().catch(() => {});
  live.phase = 'idle';
  log('OFF AIR');
}

/* ----------------------------------------------------------------- timer */
// One repeating timer: shows the lower third every `every` minutes for `hold` seconds, until stopped.
let timer = null; // {every, hold, base: when the current countdown began, next, miss: why the last run was skipped}
const TIMER_GRACE = 10000; // how late a run may start; later than that, skip to the next one

function setTimer(every, hold) {
  const ms = every * 60000;
  if (!(every > 0) || every > 1440) throw new Error('اكتب كل كم دقيقة يطلع');
  if (cfg.clips && introMs() + hold * 1000 + outroMs() + 2000 > ms) throw new Error('لازم وقت التكرار يكون أطول من مدة الثبات');
  const now = Date.now();
  if (!timer) timer = { every, hold, base: now, next: now + ms, miss: '' };
  else {
    if (every !== timer.every) {
      timer.next = timer.base + ms;
      if (timer.next < now + TIMER_GRACE) { timer.base = now; timer.next = now + ms; } // never jump on air by surprise
    }
    timer.every = every; timer.hold = hold;
  }
  log('timer: every', every, 'min, hold', hold);
}
function restartCountdown(from) {
  timer.base = from;
  timer.next = from + timer.every * 60000;
  if (timer.next <= Date.now()) { timer.base = Date.now(); timer.next = timer.base + timer.every * 60000; } // e.g. after the PC slept
}
setInterval(() => {
  const now = Date.now(), t = timer;
  if (!t || now < t.next) return;
  const busy = conn.state !== 'connected' ? 'المكسر مو متصل' : job.state === 'running' ? 'كان فيه رفع للمكسر' : live.phase !== 'idle' ? 'اللور ثيرد كان ظاهر' : '';
  const late = now - t.next > TIMER_GRACE;
  if (busy && !late) return;
  restartCountdown(t.next);
  if (busy || late) { t.miss = busy || 'فات وقته'; log('timer run skipped:', t.miss); return; }
  take(t.hold).then(() => { t.miss = ''; }).catch((e) => { t.miss = e.message; log('timer run failed', e.message); });
}, 250);

/* ------------------------------------------------------------------ http */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.json': 'application/json', '.svg': 'image/svg+xml', '.webm': 'video/webm', '.zip': 'application/zip' };
const safe = (s) => String(s || '').replace(/[^\p{L}\p{N}._ -]+/gu, '_').replace(/^\.+/, '').slice(0, 120);
function readBody(req, limit = 400 * 1024 * 1024) {
  return new Promise((ok, no) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { no(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', no);
  });
}
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
async function sendFile(res, file) {
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  } catch (e) { res.writeHead(404); res.end('not found'); }
}
const inside = (base, p) => { const r = path.resolve(base, p); return r === base || r.startsWith(base + path.sep) ? r : null; };

function fontList() {
  return fs.readdirSync(DIR.fonts).filter((f) => /\.(ttf|otf|woff2?)$/i.test(f)).map((f) => {
    const m = /^(name|title)__(.+)$/.exec(f);
    const label = (m ? m[2] : f).replace(/\.[^.]+$/, '');
    const which = m ? m[1] : (/bold|bd|black|heavy/i.test(f) ? 'title' : 'name');
    return { which, label, url: '/fonts/' + encodeURIComponent(f) };
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(u.pathname);
  const q = (k) => u.searchParams.get(k);
  try {
    if (req.method === 'GET' && p === '/') return sendFile(res, path.join(PUB, 'index.html'));
    if (req.method === 'GET' && p.startsWith('/lib/')) { const f = inside(PUB, p.slice(1)); return f ? sendFile(res, f) : json(res, 404, {}); }
    if (req.method === 'GET' && p.startsWith('/fonts/')) { const f = inside(DIR.fonts, p.slice(7)); return f ? sendFile(res, f) : json(res, 404, {}); }
    if (req.method === 'GET' && p === '/assets/logo.png') return sendFile(res, path.join(DIR.assets, 'logo.png'));

    if (p === '/api/fonts') return json(res, 200, fontList());
    if (p === '/api/font' && req.method === 'POST') {
      const which = q('which') === 'title' ? 'title' : 'name';
      for (const f of fs.readdirSync(DIR.fonts)) if (f.startsWith(which + '__')) fs.unlinkSync(path.join(DIR.fonts, f));
      const ext = '.ttf';
      await fsp.writeFile(path.join(DIR.fonts, `${which}__${safe(q('name')) || which}${ext}`), await readBody(req));
      return json(res, 200, { ok: true });
    }
    if (p === '/api/logo' && req.method === 'GET') {
      if (!fs.existsSync(path.join(DIR.assets, 'logo.png'))) return json(res, 404, {});
      let meta = { mode: 'frame', label: 'logo.png' };
      try { meta = { ...meta, ...JSON.parse(fs.readFileSync(path.join(DIR.assets, 'logo.json'), 'utf8')) }; } catch (e) {}
      return json(res, 200, { url: '/assets/logo.png?v=' + fs.statSync(path.join(DIR.assets, 'logo.png')).mtimeMs, ...meta });
    }
    if (p === '/api/logo' && req.method === 'POST') {
      await fsp.writeFile(path.join(DIR.assets, 'logo.png'), await readBody(req));
      await fsp.writeFile(path.join(DIR.assets, 'logo.json'), JSON.stringify({ mode: q('mode') === 'fit' ? 'fit' : 'frame', label: safe(q('label')) || 'logo.png' }));
      return json(res, 200, { ok: true });
    }

    if (p === '/api/save' && req.method === 'POST') {
      const sub = safe(q('dir'));
      const dir = sub ? path.join(DIR.exports, sub) : DIR.exports;
      await fsp.mkdir(dir, { recursive: true });
      const file = path.join(dir, safe(q('name')) || 'file.bin');
      await fsp.writeFile(file, await readBody(req));
      return json(res, 200, { path: file });
    }
    if (p === '/api/clear' && req.method === 'POST') {
      const sub = safe(q('dir'));
      if (sub) await fsp.rm(path.join(DIR.exports, sub), { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/open' && req.method === 'POST') {
      const sub = safe(q('dir'));
      const dir = sub ? path.join(DIR.exports, sub) : DIR.exports;
      if (process.platform === 'win32') exec(`explorer "${dir}"`);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/quit' && req.method === 'POST') {
      json(res, 200, { ok: true });
      quit();
      return;
    }
    // Every open window holds this stream, so we know when the last one is gone
    if (p === '/api/alive' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(': ok\n\n');
      windows.add(res);
      res.on('close', () => windows.delete(res));
      cancelAsk(); // reloaded or reopened: no need to ask any more
      return;
    }
    // Sent by a window as it closes (or reloads)
    if (p === '/api/bye' && req.method === 'POST') {
      json(res, 200, { ok: true });
      clearTimeout(byeTimer);
      byeTimer = setTimeout(askQuit, 2500); // a reload is back well before this
      return;
    }

    // ---- ATEM
    if (p === '/api/atem/status') {
      const k = dskIndex();
      const dsk = atem && atem.state && atem.state.video && atem.state.video.downstreamKeyers && atem.state.video.downstreamKeyers[k];
      return json(res, 200, {
        version: VERSION, conn: conn.state, error: conn.error, ...info(), clips: clipsReady(), job, phase: live.phase,
        onAir: !!(dsk && dsk.onAir), outAt: live.outAt, timer, keepClip: cfg.keepClip,
      });
    }
    if (req.method !== 'POST' && p.startsWith('/api/atem/')) return json(res, 405, { error: 'POST only' });
    if (p === '/api/atem/frame') {
      const ci = q('clip') === '1' ? 1 : 0, i = Math.max(0, parseInt(q('i'), 10) || 0);
      const file = path.join(DIR.cache, `c${ci}_${i}.png`), to = pending;
      await fsp.writeFile(file, await readBody(req));
      if (to && !ci) { to.got.add(i); to.last = Date.now(); }
      return json(res, 200, { ok: true });
    }
    const body = p.startsWith('/api/atem/') ? JSON.parse((await readBody(req, 1e6)).toString() || '{}') : {};
    if (p === '/api/atem/connect') {
      cfg.ip = String(body.ip || cfg.ip).trim();
      if (body.dsk) cfg.dsk = body.dsk === 2 ? 2 : 1;
      if (body.mp) cfg.mp = body.mp === 2 ? 2 : 1;
      saveCfg();
      await connect(cfg.ip);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/atem/config') {
      if (live.phase !== 'idle') return json(res, 409, { error: 'غيّر الإعدادات بعد ما يطلع اللور ثيرد' });
      if (body.dsk) cfg.dsk = body.dsk === 2 ? 2 : 1;
      if (body.mp) cfg.mp = body.mp === 2 ? 2 : 1;
      saveCfg();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/atem/begin') {
      if (job.state === 'running') return json(res, 409, { error: 'فيه رفع شغال' });
      const parts = (body.parts || []).map((x) => Math.max(0, x | 0));
      if (parts.length !== 3 || !parts[0] || !parts[2]) return json(res, 400, { error: 'bad plan' });
      for (const f of fs.readdirSync(DIR.cache)) fs.unlinkSync(path.join(DIR.cache, f));
      pending = { total: parts[0] + parts[1] + parts[2], parts, w: body.w | 0, h: body.h | 0, got: new Set(), last: Date.now() };
      return json(res, 200, { ok: true });
    }
    if (p === '/api/atem/upload') {
      if (job.state === 'running') return json(res, 409, { error: 'فيه رفع شغال' });
      upload(String(body.name || 'LT').slice(0, 40)).catch((e) => { job.state = 'error'; job.error = e.message; job.at = Date.now(); });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/atem/free-clip') { // close ATEM Software Control because it holds the clip we are waiting for
      if (!job.waitingSince) return json(res, 200, { running: true });
      const running = !!await switcherApp();
      if (running) closeSwitcherApp().then(() => { if (job.state !== 'running') reopenSwitcherApp(); });
      return json(res, 200, { running });
    }
    if (p === '/api/atem/keep-clip') {
      cfg.keepClip = body.on !== false;
      saveCfg();
      if (atem && conn.state === 'connected') { if (cfg.keepClip) hold(atem); else { releaseClip(atem); log('clip 1 released'); } }
      return json(res, 200, { ok: true });
    }
    if (p === '/api/atem/take') { await take(body.hold); if (timer) restartCountdown(Date.now()); return json(res, 200, { ok: true }); }
    if (p === '/api/atem/out') { out().catch((e) => log('out failed', e.message)); return json(res, 200, { ok: true }); }
    if (p === '/api/atem/timer') {
      if (body.on === false) { if (timer) log('timer stopped'); timer = null; }
      else setTimer(Number(body.every), Math.min(7200, Math.max(0, Number(body.hold) || 0)));
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    log('error', p, e.message);
    return json(res, 500, { error: e.message });
  }
});

/* ------------------------------------------------- closing with the X button */
const windows = new Set();
let byeTimer = null, asking = null, quitting = false;

function cancelAsk() {
  clearTimeout(byeTimer);
  if (asking) { const c = asking; asking = null; c.kill(); }
}

// Last window closed: ask "quit?" in a Windows message box. Nothing stops until the answer is Yes.
function askQuit() {
  if (windows.size || asking || quitting || process.platform !== 'win32') return;
  log('window closed — asking to quit');
  const args = [path.join(ROOT, 'confirm-close.vbs'), timer ? '1' : '0', live.phase !== 'idle' ? '1' : '0', job.state === 'running' ? '1' : '0'];
  const c = spawn('wscript.exe', args, { stdio: 'ignore' });
  asking = c;
  const done = (code) => {
    if (asking !== c) return; // cancelled, or already handled
    asking = null;
    if (code === 6) return quit(); // vbYes
    log(code === 7 ? 'quit declined — reopening window' : `quit question failed (${code}) — staying open`);
    openWindow();
  };
  c.on('error', (e) => done(e.message));
  c.on('exit', done);
}

async function quit() {
  if (quitting) return;
  quitting = true;
  cancelAsk();
  timer = null;
  log('quit requested');
  reopenSwitcherApp();
  setTimeout(() => process.exit(0), 20000); // never hang on the switcher
  await sleep(300);
  // never leave the lower third stuck on Program
  if (live.phase !== 'idle' && conn.state === 'connected') {
    await out().catch((e) => log('out failed', e.message));
    while (live.phase !== 'idle' && conn.state === 'connected') await sleep(100);
  }
  if (atem) { await letGo(atem); await atem.disconnect().catch(() => {}); }
  process.exit(0);
}

function openWindow() {
  const url = `http://localhost:${PORT}`;
  if (process.platform !== 'win32') return log('open', url);
  // app-style window (no tabs) in Edge; falls back to the default browser
  exec(`start "" msedge --app=${url} --window-size=1400,950`, (err) => { if (err) exec(`start "" ${url}`); });
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { log('already running — opening window'); openWindow(); setTimeout(() => process.exit(0), 500); }
  else { console.error(e); process.exit(1); }
});
server.listen(PORT, '127.0.0.1', () => {
  log(`Lower third app v${VERSION} on http://localhost:${PORT}`);
  if (!process.argv.includes('--no-open')) openWindow();
  if (cfg.ip && !process.argv.includes('--no-atem')) connect(cfg.ip);
});
