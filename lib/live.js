'use strict';
// Live in-progress-session tracker.
// Reads window_events for the currently running session (ended_at IS NULL) via the
// same sql.js + WAL overlay reader as db.js, and reproduces Promethee's own scoring
// logic byte-for-byte so the switch counter matches what the app will record:
//   - each window_event sample counts for a FIXED 10s (QA), not the wall-clock gap
//   - a "durable" segment needs >= 20s (MIN_DWELL, $D) i.e. >= 2 consecutive samples
//   - appSwitchCount = durableSegments.length - 1   (the penalising count)
//   - focus score (0..100): 100 - idlePenalty - switchPenalty   (YXe)
//       switchPenalty = min(35, (appSwitchCount / hours) * 2)
// Source: Promethee main bundle fns Uie/qXe/Wo/UF/YXe, constants QA=10 $D=20 Fz=100.
// openDb (sql.js) is required lazily inside liveStatus so the pure scoring helpers
// can be imported/tested without the native-free WASM dep present.

const { callIntervals } = require('./calls');
const SAMPLE_SECONDS = 10;   // QA (scoring weight per sample)
const MIN_DWELL = 20;        // $D (durable segment threshold, >= 2 samples)
const FZ = 100;              // Fz
// Real window-capture cadence while a session is active (Promethee: Urt() -> Crt = 1e4).
// A pending segment (1 sample) locks into a switch at its 2nd capture tick, i.e.
// ~CAPTURE_INTERVAL_MS after its first sample. That is the real grace window.
const CAPTURE_INTERVAL_MS = 10000;
const IS_WIN = process.platform === 'win32';

// Windows system executables Promethee excludes from segments (W6e).
const EXCLUDED_EXE = new Set([
  'explorer.exe', 'shellexperiencehost.exe', 'shellhost.exe', 'sihost.exe',
  'searchhost.exe', 'searchapp.exe', 'searchui.exe', 'startmenuexperiencehost.exe',
  'windows start experience host.exe', 'textinputhost.exe', 'lockapp.exe',
  'systemsettings.exe', 'widgets.exe', 'dwm.exe', 'ctfmon.exe',
]);
// App names Promethee excludes (1.3.36) - mostly macOS, kept for parity.
const EXCLUDED_APP = new Set([
  'loginwindow', 'windowserver', 'dock', 'system settings', 'systemsettings',
  'system preferences', 'control center', 'controlcenter', 'notification center',
  'notificationcenter', 'spotlight', 'screensaverengine', 'software update',
  'systemuiserver', 'windowmanager', 'coreservicesuiagent', 'talagent',
  'textinputmenuagent', 'airplayuiagent', 'universalcontrol', 'softwareupdated',
  'login', 'assistantd', 'pkd', 'coreaudiod', 'wallpaper', 'finder', 'rize',
  'duetexperienced', 'studentd', 'usereventagent', 'secinitd', 'trustd',
  'usernotificationcenter', 'securityagent', 'coreautha', 'captive network assistant', 'device hub',
]);
// Window / app names Promethee adds to that list on Windows (1.3.36).
if (IS_WIN) for (const n of [
  'windows shell experience host', 'shellexperiencehost', 'windows explorer', 'explorer', 'search',
  'searchhost', 'searchapp', 'start', 'startmenuexperiencehost', 'textinputhost', 'lockapp',
  'windows default lock screen', 'systemsettings', 'nvidia overlay', 'widgets', 'file picker ui host',
  'credential manager ui host', 'application frame host', 'applicationframehost',
]) EXCLUDED_APP.add(n);

// UF: basename of an exe path, lowercased.
function exeBasename(p) {
  const t = typeof p === 'string' ? p.trim() : '';
  return t ? (t.split(/[\\/]/).pop() || '').toLowerCase() : '';
}
// Wo: should this app/exe be counted as a real foreground app?
function isTrackedApp(appName, exeName) {
  const n = typeof appName === 'string' ? appName.trim() : '';
  if (!n) return false;
  const r = exeBasename(exeName);
  if (r && EXCLUDED_EXE.has(r)) return false;
  let s = n.toLowerCase();
  if (IS_WIN && s.endsWith('.exe')) s = s.slice(0, -4);
  return !EXCLUDED_APP.has(s);
}

// Reproduces qXe: build raw segments then durable (>=20s) segments.
function buildSegments(events) {
  const sorted = events
    .filter(e => e.app_name)
    .sort((a, b) => Number(a.recorded_at || 0) - Number(b.recorded_at || 0));

  const segments = [];
  let rawSwitches = 0, prevKey = null;
  for (const e of sorted) {
    const app = (String(e.app_name || 'Unknown').trim()) || 'Unknown';
    const bundle = e.bundle_id || null;
    const key = bundle ? `${app}::${bundle}` : app;
    if (prevKey && prevKey !== key) rawSwitches += 1;
    prevKey = key;                           // updated even for filtered apps (matches qXe)
    if (!isTrackedApp(app, e.exe_name)) continue;
    const last = segments[segments.length - 1];
    if (last && last.key === key) {
      last.samples += 1; last.seconds += SAMPLE_SECONDS; last.lastAt = Number(e.recorded_at || 0);
    } else {
      segments.push({ key, app, exe: exeBasename(e.exe_name), samples: 1, seconds: SAMPLE_SECONDS, startAt: Number(e.recorded_at || 0), lastAt: Number(e.recorded_at || 0) });
    }
  }

  const durable = [];
  for (const s of segments) {
    if (s.seconds < MIN_DWELL) continue;
    const last = durable[durable.length - 1];
    if (last && last.key === s.key) { last.samples += s.samples; last.seconds += s.seconds; }
    else durable.push({ key: s.key, app: s.app, exe: s.exe, samples: s.samples, seconds: s.seconds });
  }

  return {
    segments, durable,
    appSwitchCount: Math.max(0, durable.length - 1),
    rawAppSwitchCount: rawSwitches,
  };
}

// Sum durable-segment time per app (for a deduped "top apps" display).
function aggregateByApp(durable) {
  const m = new Map();
  for (const s of durable) m.set(s.key, { app: s.app, seconds: (m.get(s.key)?.seconds || 0) + s.seconds });
  return [...m.values()].sort((a, b) => b.seconds - a.seconds);
}

// Promethee >= 1.3.34 drops the window events recorded during a pause ("break_log") before
// computing app switches, top apps and call time (session signal builder). break_log is a
// JSON list of [startMs, endMs] pairs; this mirrors its parser (numbers floored, invalid or
// empty pairs skipped, overlapping pairs merged, at most 500 pairs kept, the longest ones).
const BREAK_LOG_MAX_PAIRS = 500;
const BREAK_LOG_MAX_MS = 41024448e5;
function parseBreakLog(v) {
  if (v == null || v === '') return [];
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  if (!Array.isArray(v)) return [];
  const num = x => { const n = Number(x); return !Number.isFinite(n) || n < 0 || n > BREAK_LOG_MAX_MS ? null : Math.floor(n); };
  const pairs = [];
  for (const r of v) {
    if (!Array.isArray(r) || r.length !== 2) continue;
    const a = num(r[0]), b = num(r[1]);
    if (a === null || b === null || b <= a) continue;
    pairs.push([a, b]);
  }
  pairs.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged = [];
  for (const [a, b] of pairs) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]);
  }
  if (merged.length <= BREAK_LOG_MAX_PAIRS) return merged;
  return merged.sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]) || x[0] - y[0]).slice(0, BREAK_LOG_MAX_PAIRS).sort((x, y) => x[0] - y[0]);
}
// events recorded inside a break are ignored: recorded_at in [start, end)
function dropBreakEvents(events, breaks) {
  if (!breaks || !breaks.length) return events;
  return events.filter(ev => {
    const t = Number(ev.recorded_at ?? ev.recordedAt);
    return Number.isFinite(t) ? !breaks.some(([a, b]) => t >= a && t < b) : true;
  });
}

// YXe: focus score 0..100. idleSeconds optional (unknown live -> 0, score is then "hors idle").
function focusScore({ trackedSeconds, idleSeconds = 0, appSwitchCount }) {
  if (!trackedSeconds) return { score: 0, switchPenalty: 0, idlePenalty: 0 };
  const idleFrac = Math.max(0, Math.min(1, idleSeconds / trackedSeconds));
  const hours = Math.max(trackedSeconds / 3600, 1 / 60);
  const switchesPerHour = appSwitchCount / hours;
  const idlePenalty = idleFrac * 50;
  const switchPenalty = Math.min(35, switchesPerHour * 2);
  const score = Math.round(Math.max(0, Math.min(FZ, FZ - idlePenalty - switchPenalty)));
  return { score, switchPenalty: Number(switchPenalty.toFixed(1)), idlePenalty: Number(idlePenalty.toFixed(1)), switchesPerHour: Number(switchesPerHour.toFixed(2)) };
}

function activeSession(db) {
  // in-progress session = no ended_at, not deleted, most recent. Newer columns are tried
  // first and dropped one by one if this Promethee version doesn't have them yet.
  const tryExec = sql => { try { const r = db.exec(sql); return r.length ? r[0] : null; } catch { return null; } };
  const variants = [
    'IFNULL(total_pause_ms,0),pause_started_at,IFNULL(resumed_gap_ms,0),break_log',
    'IFNULL(total_pause_ms,0),pause_started_at,IFNULL(resumed_gap_ms,0),NULL',
    'IFNULL(total_pause_ms,0),pause_started_at,0,NULL',
    '0,NULL,0,NULL',
  ];
  for (const cols of variants) {
    const res = tryExec(`SELECT id,started_at,task,${cols} FROM sessions WHERE ended_at IS NULL AND IFNULL(deleted,0)=0 ORDER BY started_at DESC LIMIT 1`);
    if (!res) continue;
    const v = res.values[0];
    return v ? { id: v[0], startedAt: Number(v[1]), task: v[2] || null, totalPauseMs: Number(v[3] || 0), pauseStartedAt: v[4] != null ? Number(v[4]) : null, resumedGapMs: Number(v[5] || 0), breakLog: v[6] ?? null } : null;
  }
  return null;
}

// Promethee's "stay X more minutes" bonus challenges: rows of `tasks` with source='bonus'
// for this session. bonus_target_seconds is compared to the credited session time.
function bonusChallenges(db, sessionId) {
  try {
    const st = db.prepare("SELECT id,text,xp_reward,bonus_target_seconds,IFNULL(bonus_accepted,0),IFNULL(completed,0),IFNULL(deleted,0),created_at FROM tasks WHERE session_id=:sid AND source='bonus' ORDER BY created_at ASC");
    st.bind({ ':sid': sessionId });
    const out = [];
    while (st.step()) {
      const [id, text, xp, target, accepted, completed, deleted, createdAt] = st.get();
      out.push({ id, text, xp: Number(xp) || 0, targetSec: Number(target) || 0, accepted: !!accepted, completed: !!completed, deleted: !!deleted, createdAt: Number(createdAt) });
    }
    st.free();
    return out;
  } catch { return []; }
}

// When will Promethee offer the next "stay X more minutes" challenge? (Promethee 1.3.37, main process)
// Every 30 s it checks, with `e` = credited minutes (floor): no offer while paused, idle >= 120 s, or
// while an offered/accepted challenge is unresolved; otherwise one when e >= 10 and e - last >= 30,
// `last` being the minute of the previous offer this session (in memory: -inf after a restart).
// Reward: 150 XP "set new record" if the longest session ever is less than 15 min away, else 100 XP
// while that record is under 30 min, else 200 XP. The deep ladder (60/90/120 min) sits behind a
// remote flag and never fired in our data, so it is not predicted.
const BONUS_FIRST_MIN = 10, BONUS_GAP_MIN = 30, BONUS_TICK_SEC = 30;
function offerMinute(b, trackedSeconds, now) {
  // workhorse targets are exactly offer minute + 10 or 15 min
  if (b.xp === 200 && b.targetSec >= 900 && b.targetSec % 60 === 0) return (b.targetSec - 900) / 60;
  if (b.xp === 100 && b.targetSec >= 600 && b.targetSec % 60 === 0) return (b.targetSec - 600) / 60;
  return Math.max(0, Math.floor((trackedSeconds - (now - b.createdAt) / 1000) / 60));   // approx (ignores later pauses)
}
function nextBonus(bonuses, trackedSeconds, longestSec, now, enabled = true) {
  if (!enabled) return null;
  if (bonuses.some(b => !b.deleted && !b.completed)) return null;   // one is offered or running
  const last = bonuses.length ? offerMinute(bonuses[bonuses.length - 1], trackedSeconds, now) : -Infinity;
  const atMin = Math.max(BONUS_FIRST_MIN, last + BONUS_GAP_MIN);
  const atSec = atMin * 60;
  const left = longestSec > 0 ? longestSec - atSec : 0;
  const xp = left > 0 && left <= 900 ? 150 : longestSec < 1800 ? 100 : 200;
  return { atSec, xp, tickSec: BONUS_TICK_SEC };
}
function bonusesEnabled(paths) {
  try {
    const f = require('path').join(require('path').dirname(paths.dbPath), 'bonus-challenges.json');
    return JSON.parse(require('fs').readFileSync(f, 'utf8')).enabled !== false;
  } catch { return true; }   // no file = Promethee's default (on)
}

function longestSessionSec(db) {
  try { const r = db.exec('SELECT MAX(duration_seconds) FROM sessions WHERE ended_at IS NOT NULL AND IFNULL(deleted,0)=0'); return Number(r[0].values[0][0]) || 0; } catch { return 0; }
}

async function liveStatus(paths) {
  const { openDb } = require('./db');
  const db = await openDb(paths);
  try {
    const sess = activeSession(db);
    if (!sess) return { active: false };

    const stmt = db.prepare('SELECT app_name,bundle_id,exe_name,window_title,recorded_at FROM window_events WHERE session_id=:sid ORDER BY recorded_at ASC');
    stmt.bind({ ':sid': sess.id });
    const events = [];
    while (stmt.step()) events.push(stmt.getAsObject());
    stmt.free();

    const now = Date.now();
    const pausedNow = sess.pauseStartedAt ? Math.max(0, now - sess.pauseStartedAt) : 0;
    // = Promethee's creditedSecondsAt(): wall time minus pauses and resumed gaps
    const trackedSeconds = Math.max(0, (now - sess.startedAt - Math.min(sess.resumedGapMs, Math.max(0, now - sess.startedAt)) - sess.totalPauseMs - pausedNow) / 1000);

    // the ongoing pause is not in break_log yet (written on resume): count it as a break too
    const breaks = parseBreakLog(sess.breakLog);
    if (sess.pauseStartedAt) breaks.push([sess.pauseStartedAt, Infinity]);
    const counted = dropBreakEvents(events, breaks);

    const seg = buildSegments(counted);
    const bonuses = bonusChallenges(db, sess.id);
    const fs = focusScore({ trackedSeconds, idleSeconds: 0, appSwitchCount: seg.appSwitchCount });

    // Current (last) segment: is a new, not-yet-durable segment pending? (grace window)
    const lastSeg = seg.segments[seg.segments.length - 1] || null;
    const lastDurable = seg.durable.length ? seg.durable[seg.durable.length - 1] : null;
    const lastDurableKey = lastDurable ? lastDurable.key : null;
    let pending = null;
    if (lastSeg && lastSeg.seconds < MIN_DWELL && lastSeg.key !== lastDurableKey) {
      const wallSecsOnApp = Math.max(0, Math.round((now - lastSeg.startAt) / 1000));
      pending = {
        app: lastSeg.app,
        exe: lastSeg.exe || null,                     // exe basename of the detour app
        returnTo: lastDurable ? lastDurable.app : null, // app to go back to so no new switch
        returnToExe: lastDurable ? (lastDurable.exe || null) : null,
        secondsTracked: lastSeg.seconds,              // Promethee accounting (samples*10)
        wallSecsOnApp,                                // smoother wall-clock display
        graceLeft: Math.max(0, MIN_DWELL - lastSeg.seconds),
        startAt: lastSeg.startAt,                     // epoch ms of the 1st (only) sample
        deadlineMs: lastSeg.startAt + CAPTURE_INTERVAL_MS, // locks at the next capture tick
        windowMs: CAPTURE_INTERVAL_MS,                // full bar = this many ms
      };
    }

    // cost of one more penalising switch at the current pace
    const hours = Math.max(trackedSeconds / 3600, 1 / 60);
    const nextSwitchCost = Math.min(35, ((seg.appSwitchCount + 1) / hours) * 2) - fs.switchPenalty;

    // switch penalty caps at 35 pts when switches/hour >= 17.5. If currently capped,
    // how much longer must the session run WITHOUT a new switch to drop to the first
    // point below the cap (34 pts of penalty = focus 66)? The cap is fixed, so the target
    // value is always 34.
    const TARGET_MALUS = 34;
    const TARGET_RATE = TARGET_MALUS / 2; // 17 switches/hour
    const atCap = (seg.appSwitchCount / hours) * 2 >= 35;
    const secondsToClearCap = atCap
      ? Math.max(0, Math.ceil((seg.appSwitchCount / TARGET_RATE) * 3600 - trackedSeconds))
      : 0;

    return {
      active: true,
      sessionId: sess.id,
      task: sess.task,
      paused: !!sess.pauseStartedAt,
      startedAt: sess.startedAt,
      trackedSeconds: Math.round(trackedSeconds),
      sampleCount: events.length,
      bonuses,
      nextBonus: nextBonus(bonuses, trackedSeconds, longestSessionSec(db), now, bonusesEnabled(paths)),
      // time in video calls, removed from idle (Promethee 1.3.33)
      callIntervals: callIntervals(counted),
      // epoch ms of the most recent window_event: Promethee's capture ticks run every
      // CAPTURE_INTERVAL_MS from there, so we can predict when a detour will lock.
      lastSampleAt: events.length ? Number(events[events.length - 1].recorded_at || 0) : null,
      captureIntervalMs: CAPTURE_INTERVAL_MS,
      appSwitchCount: seg.appSwitchCount,
      rawAppSwitchCount: seg.rawAppSwitchCount,
      focusFromSwitches: fs.score,          // 100 - switchPenalty (idle not included live)
      switchPenalty: fs.switchPenalty,
      switchesPerHour: fs.switchesPerHour,
      nextSwitchCost: Number(Math.max(0, nextSwitchCost).toFixed(1)),
      atCap,
      secondsToClearCap,
      targetMalus: 34,
      currentApp: lastSeg ? lastSeg.app : null,
      currentExe: lastSeg ? (lastSeg.exe || null) : null,
      pending,
      topDurable: aggregateByApp(seg.durable).slice(0, 4)
        .map(s => ({ app: s.app, minutes: Math.round(s.seconds / 60) })),
    };
  } finally {
    db.close();
  }
}

module.exports = { liveStatus, nextBonus, buildSegments, focusScore, isTrackedApp, parseBreakLog, dropBreakEvents, CAPTURE_INTERVAL_MS };
