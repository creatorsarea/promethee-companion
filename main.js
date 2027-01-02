'use strict';
// Promethee Companion: a small mascot above the taskbar that shows the live session
// state (switches, switch penalty, focus score computed like Promethee) and warns on an
// app switch. Clicking it opens Card Studio (end-of-session card generator).
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen, powerMonitor, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { resolve } = require('./lib/paths');
const { readAll, fmtDur, fmtSession } = require('./lib/db');
const { loadToken } = require('./lib/token');
const fr = require('./lib/fr');
const social = require('./lib/social');
const stats = require('./lib/stats');
const update = require('./lib/update');
const { loadSceneIcons } = require('./lib/icons');
const { findAnonKey, isAnon } = require('./lib/anonkey');
const { setAnonKey } = require('./lib/api');
// Public anon key: read from the installed Promethee (cached per app version in config.json).
function ensureAnon(paths) {
  const cfg = readConfig();
  if (cfg.anonKey && cfg.anonKeyFor === paths.appVersion && isAnon(cfg.anonKey)) return setAnonKey(cfg.anonKey);
  let k = null;
  try { k = findAnonKey(paths.asarPath); } catch {}
  if (!k && cfg.anonKey && isAnon(cfg.anonKey)) k = cfg.anonKey; // keep the previous one if the new bundle cannot be read
  if (k) { setAnonKey(k); patchConfig({ anonKey: k, anonKeyFor: paths.appVersion }); }
}
const FR_FILE = path.join(app.getPath('userData'), 'fr-history.json');
async function snapFr() { try { const _p = resolve(); ensureAnon(_p); const { token } = loadToken(_p); const st = await fr.fetchFrState(token); if (st) { fr.record(FR_FILE, st); return st; } } catch {} return null; }
const { fetchMyPosts } = require('./lib/api');
const { publishOrEdit } = require('./lib/publish');
const { Worker } = require('worker_threads');
const { computeIdle, createSampler } = require('./lib/idle');
const { computeView } = require('./lib/companion-view');
const { assess: assessBoard } = require('./lib/board');
const foreground = require('./lib/foreground');
const macLoginItem = require('./lib/login-item-mac');
const macNotch = require('./lib/notch-mac');

const IS_MAC = process.platform === 'darwin';

const APP_TITLE = 'Promethee Companion';
app.setName('promethee-companion');
app.setAppUserModelId('fr.creatorsarea.promethee-companion');

// ---------------- config ----------------
const CONFIG = path.join(app.getPath('userData'), 'config.json');
const OLD_CONFIG = path.join(app.getPath('appData'), 'promethee-card-studio', 'config.json');
const readConfig = () => {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch {}
  try { return JSON.parse(fs.readFileSync(OLD_CONFIG, 'utf8')); } catch {}   // keep Card Studio prefs
  return {};
};
const writeConfig = o => { try { fs.mkdirSync(path.dirname(CONFIG), { recursive: true }); fs.writeFileSync(CONFIG, JSON.stringify(o, null, 2)); } catch {} };
const patchConfig = p => { const c = { ...readConfig(), ...p }; writeConfig(c); return c; };
const toDataURL = (file, mime) => `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;

// ---------------- single instance ----------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => openStudio());
  app.whenReady().then(boot);
}

// ======================================================================
// Card Studio window (unchanged feature set: build + publish the session card)
// ======================================================================
const TIERS = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'legend'];
let studioWin = null;

function openStudio() {
  if (studioWin && !studioWin.isDestroyed()) {
    if (studioWin.isMinimized()) studioWin.restore();
    studioWin.show(); studioWin.focus();
    return;
  }
  studioWin = new BrowserWindow({
    width: 1320, height: 940, minWidth: 900, minHeight: 640, backgroundColor: '#0a0807', title: APP_TITLE,
    icon: trayIcon(64),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  studioWin.setMenuBarVisibility(false);
  studioWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  studioWin.on('closed', () => { studioWin = null; if (IS_MAC && app.dock) app.dock.hide(); });
  // macOS: the companion runs without a Dock icon (see boot); Card Studio is a normal window, so
  // it gets one while it is open, to be found again with the Dock or Cmd-Tab.
  if (IS_MAC && app.dock) app.dock.show().catch(() => {});
}

ipcMain.handle('studio:init', async () => {
  const paths = resolve();
  ensureAnon(paths);
  const { profile, sessions } = await readAll(paths, 30);
  const fontFile = n => path.join(paths.fontsDir, n);
  const fonts = {
    prometheeCondensed: toDataURL(fontFile('PrometheeCondensed.ttf'), 'font/ttf'),
    dmSans: toDataURL(fontFile('DMSans.ttf'), 'font/ttf'),
    dmMono: toDataURL(fontFile('DMMono-Medium.ttf'), 'font/ttf'),
  };
  const availableTiers = TIERS.filter(t => fs.existsSync(path.join(paths.tiersDir, t + '.png')));
  const cfg = readConfig();

  let posts = {}, tokenWarning = null;
  try { const { token, uid } = loadToken(paths); posts = await fetchMyPosts(token, uid); }
  catch (e) { tokenWarning = e.message; }
  const frNow = await snapFr();
  const frHistory = fr.loadHistory(FR_FILE);
  const seasonStart = frNow ? frNow.seasonStartedAt : null;
  for (const s of sessions) s.frGain = fr.gainFor(frHistory, s.startedAt, s.endedAt, seasonStart);

  return {
    ok: true, appVersion: paths.appVersion, profile, sessions, posts, fonts, icons: loadSceneIcons(paths), availableTiers, tokenWarning, frNow,
    defaultTier: cfg.lastTier && availableTiers.includes(cfg.lastTier) ? cfg.lastTier : (availableTiers.includes('diamond') ? 'diamond' : availableTiers[0] || 'diamond'),
    handle: cfg.handle || ('@' + String(profile.displayName || 'user').toLowerCase().replace(/\s+/g, '')),
    audience: ['everyone', 'friends', 'only_me'].includes(cfg.lastAudience) ? cfg.lastAudience : 'only_me',
    cardStyle: cfg.cardStyle === 'centre' ? 'center' : (['companion', 'center'].includes(cfg.cardStyle) ? cfg.cardStyle : 'classic'), // 'centre' = legacy value
  };
});

// Running session (from the cache the companion refreshes every 2 s): shaped like a finished
// session so the card preview can use it, flagged live. null when nothing is running.
ipcMain.handle('studio:live', async () => {
  const st = db;
  if (!st || !st.active) return null;
  const tracked = st.trackedSeconds + (st.paused ? 0 : (Date.now() - dbReadAt) / 1000);
  const hours = Math.max(tracked / 3600, 1 / 60), sw = Number(st.appSwitchCount) || 0;
  const penalty = Math.min(35, (sw / hours) * 2), d = fmtDur(tracked);
  return {
    live: true, sessionId: st.sessionId, task: st.task || null, startedAt: st.startedAt, endedAt: null, paused: !!st.paused,
    durMin: d.durMin, durLabel: d.label, xp: '+0', session: fmtSession(st.startedAt, Date.now()),
    companion: { switches: sw, focus: Math.round(100 - penalty), penalty: Math.round(penalty), trackedSeconds: Math.round(tracked), idleSeconds: 0, bonusXp: null },
    board: liveBoard({ ...st, trackedSeconds: tracked }),
  };
});
// Standing after the latest session (league, place, places, FR earned), polled by Card Studio right
// after a session ends: Promethee rescores a little after the end, not at the exact moment.
// beforeScore = last score seen before the session started, so the renderer can tell whether the
// delta already covers this session.
ipcMain.handle('studio:frDelta', async (_e, opts) => {
  try {
    const startedAt = Number(opts && opts.startedAt) || 0;
    const paths = resolve(); ensureAnon(paths);
    const { token } = loadToken(paths);
    const [st, delta] = await Promise.all([fr.fetchFrState(token).catch(() => null), fr.fetchRankDelta(token)]);
    // when Promethee last rescored (normally right after the session ended)
    const updatedAt = (delta && delta.updatedAt) || (st && st.updatedAt) || null;
    // FR earned = score now - last score we saw before that rescore (the companion snapshots it every
    // 10 min and when a session starts), i.e. what the Promethee end screen shows
    const hist = fr.loadHistory(FR_FILE);
    // only a snapshot of the same season counts: the score restarts from zero each season
    const before = updatedAt && st ? [...hist].reverse().find(s => s.ts < updatedAt && s.score != null && fr.sameSeason(s, st, st.seasonStartedAt)) || null : null;
    if (st) fr.record(FR_FILE, st);
    const gain = st && st.score != null && before ? Math.max(0, Math.round(st.score - before.score)) : null;
    return { ok: true, delta, updatedAt, score: st ? st.score : null, gain, sessionStart: startedAt };
  } catch (e) { return { ok: false, error: e.message }; }
});
// Same data as studio:init for the session list, refreshed after a session ends
ipcMain.handle('studio:sessions', async () => {
  try {
    const paths = resolve(); ensureAnon(paths);
    const { sessions } = await readAll(paths, 30);
    let posts = {}; try { const { token, uid } = loadToken(paths); posts = await fetchMyPosts(token, uid); } catch {}
    const frNow = await snapFr();
    const h = fr.loadHistory(FR_FILE);
    for (const s of sessions) s.frGain = fr.gainFor(h, s.startedAt, s.endedAt, frNow ? frNow.seasonStartedAt : null);
    return { ok: true, sessions, posts, frNow };
  } catch (e) { return { ok: false, error: e.message }; }
});
// Update notice: checked a little after startup, then every 6 hours; shown in the tray menu and the
// Card Studio header. Opening is limited to links into this repository.
let updateInfo = null;
async function refreshUpdate() {
  updateInfo = await update.checkForUpdate(app.getVersion());
  if (tray) buildTrayMenu();
}
ipcMain.handle('studio:updateInfo', () => updateInfo);
// Restart the whole app (companion + Card Studio): a clean process, a fresh DB worker, fresh state.
// relaunch() starts the new instance once this one has exited, so the single-instance lock is free.
function restartApp() { app.isQuitting = true; app.relaunch(); app.quit(); }
ipcMain.handle('studio:restart', () => { setTimeout(restartApp, 50); });
ipcMain.handle('studio:openUpdate', () => { if (updateInfo && update.isOwnUrl(updateInfo.url)) shell.openExternal(updateInfo.url); });

// Stats section: local numbers (no network) and an on-demand comparison with other people
ipcMain.handle('studio:stats', async () => {
  try { return { ok: true, stats: await stats.localStats(resolve()) }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('studio:compare', async (_e, { mode, force } = {}) => {
  try {
    const paths = resolve(); ensureAnon(paths); const { token, uid } = loadToken(paths);
    return { ok: true, data: await stats.compare(token, uid, mode === 'following' ? 'following' : 'global', !!force) };
  } catch (e) { return { ok: false, error: e.message }; }
});
// Optional "follow the author" button (explicit click only)
ipcMain.handle('studio:followState', async () => {
  try { const paths = resolve(); ensureAnon(paths); const { token, uid } = loadToken(paths); return { ok: true, state: await social.followState(token, uid), handle: social.AUTHOR.handle }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('studio:follow', async () => {
  try { const paths = resolve(); ensureAnon(paths); const { token, uid } = loadToken(paths); await social.follow(token); return { ok: true, state: await social.followState(token, uid) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('studio:tierImage', async (_e, tier) => {
  try { const paths = resolve(); const f = path.join(paths.tiersDir, tier + '.png'); return fs.existsSync(f) ? toDataURL(f, 'image/png') : null; }
  catch { return null; }
});

ipcMain.handle('studio:publish', async (_e, payload) => {
  try {
    const paths = resolve();
    ensureAnon(paths);
    const { token, uid, secondsLeft } = loadToken(paths);
    const posts = await fetchMyPosts(token, uid);
    const existing = posts[payload.sessionId] || null;
    const toFrame = f => (typeof f === 'string' ? Buffer.from(f, 'base64') : { buffer: Buffer.from(f.data, 'base64'), x: f.x, y: f.y });
    const frames = payload.frames.map(toFrame);
    const displayFrames = Array.isArray(payload.displayFrames) && payload.displayFrames.length ? payload.displayFrames.map(toFrame) : null;
    const res = await publishOrEdit({
      token, uid, sessionId: payload.sessionId,
      eventId: existing ? existing.eventId : null,
      body: payload.body || null, title: null, clientVersion: paths.appVersion,
      frames, displayFrames, delayMs: payload.delayMs,
      audience: ['everyone', 'friends', 'only_me'].includes(payload.audience) ? payload.audience : 'only_me',
      currentAudience: existing ? (existing.audience || (existing.hidden ? 'only_me' : 'everyone')) : null,
    });
    patchConfig({ lastTier: payload.tier, handle: payload.handle, lastAudience: res.audience, ...(payload.cardStyle ? { cardStyle: payload.cardStyle } : {}) });
    return { ok: true, tokenMinutes: Math.round(secondsLeft / 60), ...res };
  } catch (err) { return { ok: false, error: err.message }; }
});

// ---- "companion" card variant: rendered frame by frame in an offscreen window ----
// The scene (renderer/scene) runs the real companion renderer on a virtual clock; we step it
// one frame at a time and capture the pixels. Card Studio encodes each frame to WebP.
let sceneWin = null;
ipcMain.handle('studio:sceneBegin', async (_e, data) => {
  try {
    if (sceneWin && !sceneWin.isDestroyed()) sceneWin.destroy();
    sceneWin = new BrowserWindow({
      show: false, width: 1920, height: 1024, useContentSize: true, frame: false,
      webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    // recent Electron versions clamp an offscreen window to the screen size at creation: force the real size
    sceneWin.setContentSize(1920, 1024);
    sceneWin.webContents.setFrameRate(60);
    await sceneWin.loadFile(path.join(__dirname, 'renderer', 'scene', 'scene.html'), { query: { capture: '1' } });
    await sceneWin.webContents.executeJavaScript(`window.__scene.setup(${JSON.stringify(data)})`);
    const frames = await sceneWin.webContents.executeJavaScript('window.__scene.frames()');
    const fps = await sceneWin.webContents.executeJavaScript('window.__scene.FPS');
    return { ok: true, frames, fps };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('studio:sceneFrame', async (_e, i) => {
  if (!sceneWin || sceneWin.isDestroyed()) throw new Error('scene not started');
  await sceneWin.webContents.executeJavaScript(`window.__scene.frame(${Number(i) | 0})`);
  const img = await sceneWin.webContents.capturePage({ x: 0, y: 0, width: 1920, height: 1024 });
  const { width, height } = img.getSize();
  return { width, height, bgra: img.toBitmap() };
});
ipcMain.handle('studio:sceneEnd', () => { if (sceneWin && !sceneWin.isDestroyed()) sceneWin.destroy(); sceneWin = null; return true; });
ipcMain.handle('studio:saveConfig', (_e, p) => { patchConfig(p || {}); return true; });

// ======================================================================
// Companion window
// ======================================================================
const SIZES = { S: 130, M: 165, L: 200 };   // mascot size in px
let compWin = null, tray = null, dragTimer = null;

function compSize() { return SIZES[readConfig().companionSize] || SIZES.M; }
// macOS: the companion lives in the MacBook notch (the macOS counterpart of "sitting on the
// taskbar"). It stays hidden there while you focus and slides down, angry, when you leave your app
// (the alert), or when you hover the notch. The bottom-right corner stays available from the menu.
const notchMode = () => IS_MAC && readConfig().macPlacement !== 'corner';
// The notch size comes from AppKit (lib/notch-mac.js). If that fails, a built-in display whose
// menu bar (bounds minus work area) is 32 pt or more is taken as notched (37-38 pt there, 24-25 pt
// elsewhere), with boringNotch's default width. With a notch, the window starts at the very top of
// the screen and the shape grows out of the notch; without one, it starts under the menu bar and
// grows out of its bottom edge. "notchWidth" in config.json overrides the width.
const NOTCH_MENU_BAR_MIN = 32, NOTCH_DEFAULT_WIDTH = 185;
let notchCache = null;
function notchGeometry() {
  const disp = screen.getPrimaryDisplay(), b = disp.bounds, wa = disp.workArea;
  const key = [b.x, b.y, b.width, b.height, wa.y].join(',');
  if (!notchCache || notchCache.key !== key) notchCache = { key, real: macNotch.measureNotch() };
  const menuBar = Math.max(0, wa.y - b.y), real = notchCache.real;
  const attached = real ? true : !!disp.internal && menuBar >= NOTCH_MENU_BAR_MIN;
  const width = Number(readConfig().notchWidth) || (real ? real.width : NOTCH_DEFAULT_WIDTH);
  return { disp, attached, top: attached ? b.y : wa.y, topPad: attached ? (real ? real.height : menuBar) : 0, width };
}
function compBounds(m) {
  // notch: room for the open shape (mascot + box) under the notch, its spring overshoot and its
  // shadow, plus room under it for hover notes and the "+XP" drop (companion.css, html.notch);
  // the rest of the window is transparent and click-through
  if (notchMode()) return { width: Math.round(m * 2.6), height: Math.round(notchGeometry().topPad + m * 1.15 + m * 0.75) };
  // mascot + headroom for the alert flames + room for the box in front of it
  return { width: Math.round(m * 1.6), height: Math.round(m * 1.5) };
}
function notchPlacement(w) {
  const g = notchGeometry(), b = g.disp.bounds;
  return { x: b.x + Math.round((b.width - w) / 2), y: g.top };
}
// "Docked" height: like BongoCat, the box in front of the mascot sits ON the taskbar
// (top of the stats box = top of the taskbar). The companion can be placed higher on
// the screen, never lower. dockOffset = stats box height, measured by the renderer.
const SNAP_PX = 28;
let dockOffset = null;
function getDockOffset() { return dockOffset != null ? dockOffset : (readConfig().dockOffset || Math.round(compSize() * 0.36)); }
// macOS has no taskbar under the screen corner: the Dock can sit on any edge, be short, or hide
// itself. The work area (visible frame) already excludes the menu bar and a visible Dock, so the
// companion docks on its bottom edge, fully inside it. With an auto-hidden Dock that is the
// bottom of the screen, and the Dock slides in under the companion (which stays on top).
function dockY(disp, h) {
  const wa = disp.workArea, b = disp.bounds;
  const dip = IS_MAC ? 0 : getDockOffset();
  return Math.min(wa.y + wa.height - h + dip, b.y + b.height - h);  // never below the screen
}
function defaultPos(w, h) {
  const disp = screen.getPrimaryDisplay(), wa = disp.workArea;
  return { x: wa.x + wa.width - w - 24, y: dockY(disp, h) };
}
function placeWindow(x, y, w, h) {
  const disp = screen.getDisplayNearestPoint({ x: Math.round(x + w / 2), y: Math.round(y + h / 2) }), d = disp.workArea;
  const dy = dockY(disp, h);
  const docked = y >= dy - SNAP_PX;
  return {
    x: Math.min(Math.max(x, d.x - Math.round(w * 0.3)), d.x + d.width - Math.round(w * 0.7)),
    y: docked ? dy : Math.max(y, d.y),
    docked,
  };
}

function createCompanion() {
  const m = compSize(), { width, height } = compBounds(m);
  const cfg = readConfig();
  const pos = notchMode() ? notchPlacement(width) : cfg.companionPos ? placeWindow(cfg.companionPos.x, cfg.companionPos.docked !== false ? 1e6 : cfg.companionPos.y, width, height) : defaultPos(width, height);
  compWin = new BrowserWindow({
    width, height, x: pos.x, y: pos.y,
    frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, show: false,
    // never takes the focus: Promethee must keep seeing your real app in the foreground
    focusable: false,
    backgroundColor: '#00000000', title: APP_TITLE,
    // macOS: focusable:false alone still activates the app on click/drag (Promethee would then see
    // Electron in the foreground). A non-activating panel never takes the focus, like Windows.
    ...(IS_MAC ? { type: 'panel' } : {}),
    // macOS pushes windows below the menu bar; the notch window must start at the top of the screen
    ...(IS_MAC ? { enableLargerThanScreen: true } : {}),
    webPreferences: { preload: path.join(__dirname, 'preload-companion.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  compWin.setAlwaysOnTop(true, 'screen-saver');
  // macOS: follow the user across Spaces and over full-screen apps, like the Windows overlay
  if (IS_MAC) compWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  compWin.setIgnoreMouseEvents(true, { forward: true });
  compWin.loadFile(path.join(__dirname, 'companion', 'index.html'));
  compWin.once('ready-to-show', () => { if (!readConfig().companionHidden) compWin.showInactive(); pushView(true); });
  compWin.on('closed', () => { compWin = null; });
}

function rebuildCompanion() {
  if (compWin && !compWin.isDestroyed()) compWin.destroy();
  createCompanion();
}

ipcMain.handle('companion:init', () => {
  let fonts = null;
  try {
    const p = resolve(), f = n => path.join(p.fontsDir, n);
    fonts = {
      display: toDataURL(f('PrometheeCondensed.ttf'), 'font/ttf'),
      mono: toDataURL(f('DMMono-Medium.ttf'), 'font/ttf'),
      sans: toDataURL(f('DMSans.ttf'), 'font/ttf'),
    };
  } catch {}
  let notch = null;
  if (notchMode()) { const g = notchGeometry(); notch = { attached: g.attached, topPad: g.topPad, width: g.width }; }
  return { fonts, size: compSize(), notch };
});
ipcMain.on('companion:hover', (_e, over) => { if (compWin) compWin.setIgnoreMouseEvents(!over, { forward: true }); });
ipcMain.on('companion:click', () => openStudio());
// stats box height (renderer) -> docking line; re-dock if we are docked
ipcMain.on('companion:boxH', (_e, h) => {
  if (notchMode()) return;   // fixed place in the notch: no docking line
  h = Math.round(Number(h) || 0);
  if (h < 20 || h > 200 || h === getDockOffset()) return;
  dockOffset = h; patchConfig({ dockOffset: h });
  const cfg = readConfig();
  if (compWin && (!cfg.companionPos || cfg.companionPos.docked !== false)) {
    const b = compWin.getBounds(), p = placeWindow(b.x, 1e6, b.width, b.height);
    compWin.setBounds({ x: p.x, y: p.y, width: b.width, height: b.height });
  }
});
ipcMain.on('companion:dragStart', () => {
  if (!compWin || notchMode()) return;   // the notch place is fixed
  const c = screen.getCursorScreenPoint(), b = compWin.getBounds();
  const off = { x: c.x - b.x, y: c.y - b.y }, size = compBounds(compSize());
  let last = '';
  clearInterval(dragTimer);
  dragTimer = setInterval(() => {
    if (!compWin) return clearInterval(dragTimer);
    const p = screen.getCursorScreenPoint();
    const pos = placeWindow(p.x - off.x, p.y - off.y, size.width, size.height);
    const k = pos.x + ',' + pos.y;
    if (k === last) return;
    last = k;
    // setBounds with a fixed size: setPosition alone can make the window creep in size on scaled displays
    compWin.setBounds({ x: pos.x, y: pos.y, width: size.width, height: size.height });
  }, 16);
});
ipcMain.on('companion:dragEnd', () => {
  clearInterval(dragTimer); dragTimer = null;
  if (compWin && !notchMode()) {
    const b = compWin.getBounds(), p = placeWindow(b.x, b.y, b.width, b.height);
    patchConfig({ companionPos: { x: b.x, y: b.y, docked: p.docked } });
  }
});

// ---------------- live data loop ----------------
// sql.js never gives back the memory of a closed database: each read of the (50 MB+) Promethee DB
// leaves ~0.1 MB behind in the worker. During a session the DB changes every few seconds, so after a
// day or two the worker runs out of memory and every read fails, which left the companion on "zzz".
// The worker is therefore replaced every WORKER_MAX_READS reads, after a failed read, and when a read
// takes longer than READ_TIMEOUT_MS (a worker that died without an error no longer hangs the loop).
const WORKER_MAX_READS = 400, READ_TIMEOUT_MS = 20000;
let worker = null, workerReads = 0, reqId = 0;
const pendingReq = new Map();
function failPending(e) { for (const r of pendingReq.values()) r.reject(e); pendingReq.clear(); }
function dropWorker() {
  const w = worker; worker = null; workerReads = 0;
  failPending(new Error('live worker replaced'));
  if (w) w.terminate().catch(() => {});
}
function liveStatusAsync(p) {
  if (worker && workerReads >= WORKER_MAX_READS) dropWorker();
  if (!worker) {
    const w = worker = new Worker(path.join(__dirname, 'lib', 'live-worker.js'));
    w.on('message', m => { const r = pendingReq.get(m.id); if (!r) return; pendingReq.delete(m.id); m.ok ? r.resolve(m.result) : r.reject(new Error(m.error)); });
    w.on('error', e => { if (worker === w) { worker = null; workerReads = 0; failPending(e); } });
    w.on('exit', () => { if (worker === w) { worker = null; workerReads = 0; failPending(new Error('live worker exited')); } });
  }
  workerReads++;
  const id = ++reqId, w = worker;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (pendingReq.delete(id)) { reject(new Error('live read timed out')); if (worker === w) dropWorker(); } }, READ_TIMEOUT_MS);
    pendingReq.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
    w.postMessage({ id, paths: p });
  });
}

let paths = null, db = null, dbReadAt = 0, dbStamp = '', reading = false, lastSent = '';
let sampler = null;

function statStamp() {
  try {
    const a = fs.statSync(paths.dbPath), w = fs.existsSync(paths.walPath) ? fs.statSync(paths.walPath) : null;
    return `${a.mtimeMs}:${a.size}:${w ? w.mtimeMs + ':' + w.size : '-'}`;
  } catch { return ''; }
}

// Reading the DB is costly (it is big), so only re-read when the DB or its WAL changed,
// or every 30s as a safety net.
let lastLiveId = null;
async function pollDb() {
  if (reading) return;
  reading = true;
  try {
    if (!paths) paths = resolve();
    const stamp = statStamp();
    if (stamp && stamp === dbStamp && Date.now() - dbReadAt < 30000) return;
    const st = await liveStatusAsync(paths);
    // Focus Rate snapshot when a session starts: Card Studio compares it with the standing Promethee
    // shows after the session, to know that standing already covers this session
    if (st && st.active && st.sessionId && st.sessionId !== lastLiveId) snapFr();
    lastLiveId = st && st.active ? st.sessionId : null;
    db = st; dbReadAt = Date.now(); dbStamp = stamp;
    sampler.follow(st);
  } catch (e) {
    dropWorker();                       // a worker that failed once (out of memory) keeps failing
    paths = null;                       // Promethee updated / moved: re-resolve next time
    db = { active: false, error: e.message }; dbReadAt = Date.now();
    sampler.follow(null);
  } finally { reading = false; }
}

function currentView() {
  const now = Date.now();
  let live = db;
  if (live && live.active) {
    // keep the session clock running between DB reads (the penalty drops as time passes)
    const elapsed = live.paused ? 0 : (now - dbReadAt) / 1000;
    live = { ...live, trackedSeconds: live.trackedSeconds + elapsed };
  }
  let idleSeconds = 0;
  if (live && live.active) {
    idleSeconds = computeIdle({ startedAtMs: live.startedAt, endedAtMs: now, trackedSeconds: live.trackedSeconds, samples: sampler.samples(), callIntervals: live.callIntervals || [] }).idleSeconds;
  }
  return computeView({ db: live, fg: foreground.getForeground(), now, idleSeconds, samplerSince: sampler.since(), board: liveBoard(live, now) });
}
// Would the running session count for the board if it ended now? (lib/board.js, Promethee's rules)
function liveBoard(live, now = Date.now()) {
  if (!live || !live.active) return null;
  try {
    return assessBoard({
      startedAtMs: live.startedAt, durationSeconds: live.trackedSeconds, appSwitchCount: Number(live.appSwitchCount) || 0,
      systemSamples: sampler.samples(), deviceSamples: sampler.deviceSamples(), live: true,
      partial: sampler.since() - Number(live.startedAt) > 60e3,   // the companion started after the session
    });
  } catch { return null; }
}

function pushView(force) {
  if (!compWin || compWin.isDestroyed()) return;
  const v = currentView();
  const key = JSON.stringify(v);
  if (!force && key === lastSent) return;
  lastSent = key;
  compWin.webContents.send('companion:view', v);
}

// ---------------- tray + auto-launch ----------------
function trayIcon(size) {
  const img = nativeImage.createFromPath(path.join(__dirname, 'companion', 'assets', 'focus', 'body.png'));
  if (img.isEmpty()) return img;
  return img.crop({ x: 96, y: 98, width: 342, height: 352 }).resize({ width: size, height: size, quality: 'best' });
}
// macOS menu bar: an 18 pt template image (only its alpha is used), drawn by macOS in the menu
// bar's color so it stays readable in light and dark mode, @2x for Retina screens.
function menuBarIcon() {
  const img = nativeImage.createFromBuffer(trayIcon(36).toPNG(), { scaleFactor: 2 });
  img.setTemplateImage(true);
  return img;
}

const loginArgs = () => (app.isPackaged ? [] : [app.getAppPath()]);
// macOS from source: a LaunchAgent (see lib/login-item-mac.js); packaged builds and Windows:
// the system login item.
const macLaunchAgent = () => IS_MAC && !app.isPackaged;
function setAutoLaunch(on) {
  if (macLaunchAgent()) macLoginItem.setEnabled(on, [process.execPath, app.getAppPath()]);
  else app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: loginArgs() });
  patchConfig({ autoLaunch: on });
}
function isAutoLaunch() {
  try {
    if (macLaunchAgent()) return macLoginItem.isEnabled();
    return app.getLoginItemSettings({ path: process.execPath, args: loginArgs() }).openAtLogin;
  } catch { return !!readConfig().autoLaunch; }
}

function buildTrayMenu() {
  const cfg = readConfig();
  const visible = compWin && compWin.isVisible();
  const size = cfg.companionSize || 'M';
  tray.setContextMenu(Menu.buildFromTemplate([
    ...(updateInfo ? [{ label: `Update available: v${updateInfo.latest} (open)`, click: () => shell.openExternal(updateInfo.url) }] : []),
    { label: 'Open Card Studio', click: openStudio },
    { type: 'separator' },
    { label: visible ? 'Hide companion' : 'Show companion', click: () => toggleCompanion() },
    { label: 'Size', submenu: [['S', 'Small'], ['M', 'Medium'], ['L', 'Large']].map(([k, l]) => ({
      label: l, type: 'radio', checked: size === k,
      click: () => { patchConfig({ companionSize: k, companionPos: null }); rebuildCompanion(); buildTrayMenu(); },
    })) },
    ...(IS_MAC ? [{ label: 'Position', submenu: [['notch', 'In the notch (pops out on a switch)'], ['corner', 'Bottom right (always visible)']].map(([k, l]) => ({
      label: l, type: 'radio', checked: (cfg.macPlacement === 'corner' ? 'corner' : 'notch') === k,
      click: () => { patchConfig({ macPlacement: k, companionPos: null }); rebuildCompanion(); buildTrayMenu(); },
    })) }] : []),
    ...(notchMode() ? [] : [{ label: 'Reset position (bottom right)', click: () => { patchConfig({ companionPos: null }); rebuildCompanion(); } }]),
    { type: 'separator' },
    { label: IS_MAC ? 'Open at login' : 'Launch at Windows startup', type: 'checkbox', checked: isAutoLaunch(), click: i => setAutoLaunch(i.checked) },
    { type: 'separator' },
    { label: 'Restart companion', click: restartApp },
    { label: 'Quit', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

function toggleCompanion(force) {
  if (!compWin) return;
  const show = typeof force === 'boolean' ? force : !compWin.isVisible();
  if (show) { compWin.showInactive(); compWin.setAlwaysOnTop(true, 'screen-saver'); } else compWin.hide();
  patchConfig({ companionHidden: !show });
  buildTrayMenu();
}

// ---------------- boot ----------------
function boot() {
  // macOS: the companion is a menu bar utility. Without this, a Dock icon and a Cmd-Tab entry
  // would stay for a window that never takes the focus. Card Studio brings the icon back while open.
  if (IS_MAC && app.dock) app.dock.hide();
  let inputClock = null;
  try { inputClock = require('./lib/inputclock').loadInputClock(resolve(), app.getPath('userData')); } catch {}
  sampler = createSampler(() => powerMonitor.getSystemIdleTime(), inputClock);
  foreground.start();
  createCompanion();

  tray = new Tray(IS_MAC ? menuBarIcon() : trayIcon(32));
  tray.setToolTip(APP_TITLE);
  // macOS opens the menu on click (the menu has Show/Hide and Open Card Studio)
  if (!IS_MAC) {
    tray.on('click', () => toggleCompanion());
    tray.on('double-click', openStudio);
  }
  buildTrayMenu();

  const cfg = readConfig();
  // first run: start with Windows. macOS: opt-in from the menu, login items there are expected to
  // be the user's choice (and macOS announces each new one with a "Background item" notification).
  if (cfg.autoLaunch === undefined && !IS_MAC) setAutoLaunch(true);

  pollDb().then(() => pushView(true));
  setInterval(pollDb, 2000);
  setTimeout(snapFr, 20000); setInterval(snapFr, 10 * 60e3);
  setTimeout(refreshUpdate, 15000); setInterval(refreshUpdate, 6 * 3600e3);
  setInterval(() => pushView(false), 250);
  // keep it above the taskbar (Windows sometimes drops topmost after fullscreen apps)
  setInterval(() => { if (compWin && compWin.isVisible()) compWin.setAlwaysOnTop(true, 'screen-saver'); }, 30000);
  screen.on('display-metrics-changed', () => { if (notchMode() || !readConfig().companionPos) rebuildCompanion(); });
  powerMonitor.on('resume', () => { if (compWin && compWin.isVisible()) compWin.setAlwaysOnTop(true, 'screen-saver'); });
}

// the companion lives in the tray: closing Card Studio must not quit the app
app.on('window-all-closed', () => {});
app.on('before-quit', () => { foreground.stop(); if (sampler) sampler.stop(); if (worker) worker.terminate(); });
