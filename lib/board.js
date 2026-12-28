'use strict';
// "This session didn't count for the board: no real activity was detected." (Promethee 1.3.38)
// At the end of a session Promethee summarises how often the keyboard/mouse were used, from the
// Windows idle counter sampled every 15 s (and, on Windows since 1.3.38, from its own keyboard/mouse
// clock), and keeps the session off the boards when:
//   - "periodic": for >= 30 min and >= half the session, inputs come at near-identical gaps of 20 s+
//     (an auto-clicker or mouse jiggler), or
//   - "still_clock": the session lasts >= 2 h, there is never more than 20 s without input, the
//     samples cover >= 80 % of it, and there is less than 1 app switch per hour.
// When the Windows counter says "still_clock" (a gamepad left plugged in keeps it at 0), the
// keyboard/mouse clock is used instead if it covers >= 80 % of the session and saw at least one
// real input per 5 min on average. Only sessions started on or after 14 Dec 2026 are judged.
// Separately, a session under 15 min does not count for the Focus Rate at all.

const RULES = Object.freeze({
  JUDGED_FROM_MS: 17972064e5,
  PERIODIC_MIN_SHARE_PERCENT: 50,
  PERIODIC_MIN_SECONDS: 1800,
  STILL_MIN_SESSION_SECONDS: 7200,
  STILL_MAX_GAP_SECONDS: 20,
  STILL_MIN_SAMPLE_COVERAGE_PERCENT: 80,
  STILL_MIN_SWITCHES_PER_HOUR: 1,
  MIN_SESSION_SECONDS: 900,            // Focus Rate: shorter sessions are "too short"
  DEVICE_SECONDS_PER_INPUT: 300,       // keyboard/mouse clock: at least one input per 5 min
});
const SAMPLE_INTERVAL_MS = 15000;
const NEW_SEGMENT_AFTER = 3;           // a gap of 3+ sample intervals starts a new segment
const INPUT_JUMP_MS = 1500;            // a new "input moment" when the last input moved by > 1.5 s
const PERIODIC_MIN_RUN = 3, PERIODIC_MIN_GAP = 20, PERIODIC_TOLERANCE = 0.1;

const int = v => (typeof v === 'number' && Number.isFinite(v) ? Math.max(Math.floor(v), 0) : null);

// Summary of input activity from idle samples [{ recordedAt, idleSeconds, segmentStart? }]
// (Promethee's own computation, field names included).
function inputActivity(samples, intervalMs = SAMPLE_INTERVAL_MS) {
  const step = intervalMs / 1000;
  const r = (Array.isArray(samples) ? samples : [])
    .map(s => ({ recordedAt: Number(s && s.recordedAt), idleSeconds: Number(s && s.idleSeconds), segmentStart: s && s.segmentStart }))
    .filter(s => Number.isFinite(s.recordedAt) && Number.isFinite(s.idleSeconds) && s.idleSeconds >= 0)
    .sort((a, b) => a.recordedAt - b.recordedAt);
  if (!r.length) return null;
  let active = 0, moments = 0, last = null, prev = null, segStart = r[0].recordedAt;
  const gaps = [];
  for (const s of r) {
    if (s.idleSeconds < step) active += 1;
    if (prev != null && (s.segmentStart || s.recordedAt - prev >= NEW_SEGMENT_AFTER * intervalMs)) { last = null; segStart = s.recordedAt; gaps.push(null); }
    const input = s.recordedAt - s.idleSeconds * 1000;
    prev = s.recordedAt;
    if (!(input < segStart) && (last == null || input - last > INPUT_JUMP_MS)) {
      if (last != null) gaps.push((input - last) / 1000);
      last = input; moments += 1;
    }
  }
  let gapMax = 0;
  for (const g of gaps) if (g != null) gapMax = Math.max(gapMax, g);
  let best = 0, bestGap = 0, ref = null, run = 0, sum = 0;
  const close = () => { if (run >= PERIODIC_MIN_RUN && sum > best) { best = sum; bestGap = ref; } ref = null; run = 0; sum = 0; };
  for (const g of gaps) {
    const big = g != null && g >= PERIODIC_MIN_GAP;
    if (big && (ref == null || Math.abs(g - ref) <= ref * PERIODIC_TOLERANCE)) { if (ref == null) ref = g; run += 1; sum += g; continue; }
    close();
    if (big) { ref = g; run = 1; sum = g; }
  }
  close();
  return {
    sample_count: r.length, sample_interval_seconds: step, active_sample_ratio: Number((active / r.length).toFixed(3)),
    input_moments: moments, gap_max_seconds: Math.round(gapMax),
    periodic_stretch_seconds: Math.round(best), periodic_gap_seconds: Math.round(bestGap),
  };
}

// Promethee's verdict: 'periodic', 'still_clock' or null (counts). null too when not judged.
function verdict({ startedAtMs, durationSeconds, appSwitchCount, inputActivity: a }) {
  const start = int(startedAtMs);
  if (start === null || start < RULES.JUDGED_FROM_MS) return null;
  const d = int(durationSeconds);
  if (!d) return null;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  const periodic = int(a.periodic_stretch_seconds) ?? 0;
  if (periodic >= RULES.PERIODIC_MIN_SECONDS && periodic * 100 >= d * RULES.PERIODIC_MIN_SHARE_PERCENT) return 'periodic';
  const gap = int(a.gap_max_seconds), n = int(a.sample_count), step = int(a.sample_interval_seconds), sw = int(appSwitchCount) ?? 0;
  return d >= RULES.STILL_MIN_SESSION_SECONDS && gap !== null && gap <= RULES.STILL_MAX_GAP_SECONDS &&
    n !== null && step !== null && n * step * 100 >= d * RULES.STILL_MIN_SAMPLE_COVERAGE_PERCENT &&
    sw * 3600 < d * RULES.STILL_MIN_SWITCHES_PER_HOUR ? 'still_clock' : null;
}

// The keyboard/mouse clock replaces the Windows counter only when the latter says "still_clock".
function deviceRescue(session, systemActivity, deviceSamples) {
  const d = session.durationSeconds;
  const res = { available: !!(deviceSamples && deviceSamples.length), used: false, activity: null, coverageOk: false, moments: 0, momentsNeeded: Math.ceil((d || 0) / RULES.DEVICE_SECONDS_PER_INPUT) };
  if (!res.available || !d) return res;
  const o = inputActivity(deviceSamples);
  res.activity = o;
  if (!o) return res;
  const segs = deviceSamples.reduce((t, s) => t + (s && s.segmentStart ? 1 : 0), 0);
  res.moments = Math.max(0, o.input_moments - segs);
  res.coverageOk = o.sample_count * o.sample_interval_seconds * 100 >= d * RULES.STILL_MIN_SAMPLE_COVERAGE_PERCENT;
  res.used = verdict({ ...session, inputActivity: systemActivity }) === 'still_clock' && res.coverageOk && res.moments * RULES.DEVICE_SECONDS_PER_INPUT >= d;
  return res;
}

const fmtMin = s => { const m = Math.floor((s || 0) / 60), h = Math.floor(m / 60); return h ? `${h}h${String(m % 60).padStart(2, '0')}` : `${m} min`; };

// Full assessment with one line per criterion and what would make the session count.
//   ended session: pass the stored input_activity (Promethee already applied the keyboard/mouse rule)
//   running session: pass systemSamples (+ deviceSamples when the keyboard/mouse clock is available)
function assess({ startedAtMs, durationSeconds, appSwitchCount, inputActivity: stored = null, systemSamples = null, deviceSamples = null, live = false, partial = false }) {
  const d = int(durationSeconds) ?? 0, sw = int(appSwitchCount) ?? 0;
  const session = { startedAtMs, durationSeconds: d, appSwitchCount: sw };
  const judged = (int(startedAtMs) ?? 0) >= RULES.JUDGED_FROM_MS;
  const system = stored || (systemSamples ? inputActivity(systemSamples) : null);
  const rescue = live ? deviceRescue(session, system, deviceSamples) : null;
  const act = rescue && rescue.used ? rescue.activity : system;
  const reason = d < RULES.MIN_SESSION_SECONDS ? 'too_short' : verdict({ ...session, inputActivity: act });
  const switchesNeeded = Math.max(0, Math.ceil(d / 3600) - sw);
  // the companion started after the session: its samples miss the beginning, Promethee's do not
  const coverage = partial ? 100 : system ? Math.round(system.sample_count * system.sample_interval_seconds * 100 / Math.max(d, 1)) : null;
  const gapMax = system ? system.gap_max_seconds : null;
  const periodic = act ? act.periodic_stretch_seconds : 0;

  // "still clock" is avoided as soon as one of its four conditions is not met
  const still = [
    { key: 'long', label: 'Session under 2 h', ok: d < RULES.STILL_MIN_SESSION_SECONDS, value: fmtMin(d) },
    { key: 'pause', label: 'A pause of 20 s+ without input', ok: gapMax !== null && gapMax > RULES.STILL_MAX_GAP_SECONDS, value: gapMax === null ? 'no data' : `longest ${gapMax} s` },
    { key: 'cover', label: 'Samples cover under 80 %', ok: coverage !== null && coverage < RULES.STILL_MIN_SAMPLE_COVERAGE_PERCENT, value: coverage === null ? 'no data' : partial ? 'assumed full (companion started late)' : `${Math.min(coverage, 100)} %` },
    { key: 'switch', label: '1 app switch per hour', ok: sw * 3600 >= d, value: `${sw} / ${Math.max(1, Math.ceil(d / 3600))} needed` },
  ];
  const criteria = [
    { key: 'min', label: 'At least 15 min', ok: d >= RULES.MIN_SESSION_SECONDS, value: fmtMin(d) },
    { key: 'periodic', label: 'No auto-clicker rhythm', ok: !(periodic >= RULES.PERIODIC_MIN_SECONDS && periodic * 100 >= d * RULES.PERIODIC_MIN_SHARE_PERCENT), value: periodic ? `regular inputs for ${fmtMin(periodic)}` : 'none' },
    { key: 'still', label: 'Real activity (one of these)', ok: reason !== 'still_clock', sub: still },
  ];
  if (rescue && rescue.available) {
    criteria.push({ key: 'device', label: 'Keyboard/mouse check (Windows)', ok: rescue.used || reason !== 'still_clock',
      value: `${rescue.moments} inputs / ${rescue.momentsNeeded} needed${rescue.coverageOk ? '' : ', not enough samples yet'}`,
      note: rescue.used ? 'used instead of the Windows counter' : 'used if the Windows counter flags the session' });
  }

  let fix = null;
  if (reason === 'too_short') fix = live ? `Keep going ${fmtMin(RULES.MIN_SESSION_SECONDS - d)} more.` : 'Under 15 min: too short to count.';
  else if (reason === 'still_clock') {
    const opts = [`switch app ${switchesNeeded}× (20 s+ in the other app)`];
    // with the keyboard/mouse clock, real typing is what rescues the session (a pause would not show
    // in a Windows counter kept at 0 by a gamepad); without it, a 20 s+ break shows in that counter
    if (rescue && rescue.available) opts.push(rescue.coverageOk ? 'use the keyboard or mouse at least once every 5 min' : 'keep the session running so the keyboard/mouse check has enough samples');
    else opts.push('leave the keyboard and mouse alone for 20 s+');
    fix = live ? 'To make it count: ' + opts.join(', or ') + '.' : 'This session is final. Next time: one app switch per hour, or a short break.';
  } else if (reason === 'periodic') fix = live ? 'Stop the tool that sends inputs at a steady rhythm.' : 'This session is final. An auto-clicker or mouse jiggler caused it.';

  // running session not flagged yet: when it would become "still clock" if nothing changes
  let deadlineSec = null;
  if (live && !reason && judged && gapMax !== null && gapMax <= RULES.STILL_MAX_GAP_SECONDS && !(rescue && rescue.coverageOk && rescue.moments * RULES.DEVICE_SECONDS_PER_INPUT >= d)) {
    deadlineSec = Math.max(RULES.STILL_MIN_SESSION_SECONDS, sw * 3600);
    if (deadlineSec <= d) deadlineSec = null;
  }

  return {
    judged, counted: !reason, reason,
    criteria, fix, deadlineSec, switchesNeeded, live, partial,
  };
}

module.exports = { RULES, inputActivity, verdict, deviceRescue, assess };
