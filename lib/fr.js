'use strict';
// Focus Rate standing, read-only (get_my_fr_state is what the Promethee app itself calls).
// The score only changes when the app rescores, so the FR gained by a session is the difference
// between the score before the session and the score after it: we keep a small local history.
const fs = require('fs');
const { api } = require('./api');

const TIERS = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'legend'];
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null));

async function fetchFrState(token) {
  const r = await api('POST', '/rest/v1/rpc/get_my_fr_state', token, { body: '{}', headers: { 'Content-Type': 'application/json' } });
  const row = Array.isArray(r) ? r[0] : r;
  if (!row || typeof row !== 'object') return null;
  // field names as returned by the RPC (same as the Promethee app's mapper): fr_score, fr_tier_key
  const tierKey = row.fr_tier_key ?? row.tier_key;
  const tier = typeof tierKey === 'string' && TIERS.includes(tierKey) ? tierKey : null;
  const updatedAt = typeof row.fr_updated_at === 'string' ? Date.parse(row.fr_updated_at) : NaN;
  const seasonStart = typeof row.season_started_at === 'string' ? Date.parse(row.season_started_at) : NaN;
  return { tier, rank: num(row.rank_in_tier), score: num(row.fr_score ?? row.score), provisional: row.provisional === true,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
    seasonId: typeof row.season_id === 'string' && row.season_id ? row.season_id : null,
    seasonStartedAt: Number.isFinite(seasonStart) ? seasonStart : null, ts: Date.now() };
}

// League and places after a session: get_my_fr_rank_delta (read-only) returns the standing after the
// last rescore and the one before it (league and place, no score) plus when the rescore happened.
// Places follow the Promethee app's rules: only within the same league, 0 when holding or dropping,
// none on a promotion. The FR earned is not in this RPC (the app gets it from the rescore call itself):
// the caller computes it from get_my_fr_state and the score history.
async function fetchRankDelta(token) {
  const r = await api('POST', '/rest/v1/rpc/get_my_fr_rank_delta', token, { body: '{}', headers: { 'Content-Type': 'application/json' } });
  const row = Array.isArray(r) ? r[0] : r;
  if (!row || typeof row !== 'object' || !row.tier_key) return null;
  const tierOf = v => (typeof v === 'string' && TIERS.includes(v) ? v : null);
  const pos = v => { const n = num(v); return n != null && n > 0 ? Math.round(n) : null; };
  const tierTo = tierOf(row.tier_key), tierFrom = tierOf(row.prev_tier_key);
  const rankTo = pos(row.rank_in_tier), rankFrom = pos(row.prev_rank_in_tier);
  const ms = v => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
  let kind = 'ranked', places = null;
  if (tierFrom && tierTo) {
    const a = TIERS.indexOf(tierFrom), b = TIERS.indexOf(tierTo);
    if (b > a) kind = 'promoted';
    else if (a !== b || rankFrom == null || rankTo == null) kind = 'held';
    else { const f = rankFrom - rankTo; kind = f > 0 ? 'climbed' : 'held'; places = f > 0 ? f : 0; }
  }
  return { kind, tierFrom, tierTo, rankFrom, rankTo, places, updatedAt: ms(row.fr_updated_at), prevComputedAt: ms(row.prev_computed_at) };
}

function loadHistory(file) { try { const h = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(h) ? h : []; } catch { return []; } }

// Appends a snapshot when something changed (or after 6 h), keeps the last 400.
function record(file, snap) {
  const h = loadHistory(file);
  const last = h[h.length - 1];
  if (!last || last.score !== snap.score || last.tier !== snap.tier || last.rank !== snap.rank || snap.ts - last.ts > 6 * 3600e3) {
    h.push(snap);
    try { fs.writeFileSync(file, JSON.stringify(h.slice(-400))); } catch {}
  }
  return h;
}

// The score restarts from zero with each season (Season 3 began on Dec 2026), so two snapshots
// can only be compared within the same season: by season id when both have one, else by which side
// of the current season's start they fall (snapshots saved before we stored the id have none).
function sameSeason(a, b, seasonStartedAt) {
  if (a.seasonId && b.seasonId) return a.seasonId === b.seasonId;
  if (!seasonStartedAt) return true;
  return (a.ts >= seasonStartedAt) === (b.ts >= seasonStartedAt);
}

// FR gained by a session = score now (or at its end) minus the last score seen before it started.
// null when that would compare two seasons (the session straddles a season start, or we have no
// snapshot of the new season from before it).
function gainFor(history, startMs, endMs, seasonStartedAt = null) {
  const before = [...history].reverse().find(s => s.ts <= startMs && s.score != null);
  const after = history.find(s => s.ts >= (endMs || startMs) && s.score != null);
  if (!before || !after || !sameSeason(before, after, seasonStartedAt)) return null;
  return Math.round(after.score - before.score);
}

module.exports = { fetchFrState, fetchRankDelta, loadHistory, record, gainFor, sameSeason, TIERS };
