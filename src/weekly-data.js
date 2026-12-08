// Data side of the weekly summary email (see Weekly-Report.md).
//
// Pure functions only - no KV, no fetch, no Date.now() - so every rule here
// can be tested with fake data. src/index.js owns the KV reads/writes and
// calls into this file.
//
// THE IDEA
//   * A "week" is Monday 12:00 AM to Sunday 11:59 PM, Pacific time. It is
//     named by its Monday date (the "week start", YYYY-MM-DD).
//   * Right after a week closes, one "snapshot" of that week is stored.
//     Everything the email needs is in the snapshot, so the email never
//     depends on raw data that expires (live-stream samples are only kept
//     7 days, visit totals 30 days; snapshots are kept for a year).
//   * The all-time record day for visits is kept in its own record that is
//     never trimmed.
//   * Nothing here identifies a person: only counts by day, by state or
//     province, by radio station and by church.

import { pacificParts } from './weekday-stats.js';

export const SNAPSHOT_KEEP_WEEKS = 60;
export const USAGE_KEEP_DAYS = 120;
export const HEALTH_KEEP_DAYS = 14;
export const USAGE_MAX_IDS_PER_PING = 12;
export const USAGE_MAX_COUNT_PER_ID = 20;
export const USAGE_MAX_IDS_PER_DAY = 400;

export function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// 0 = Sunday ... 6 = Saturday, for a YYYY-MM-DD calendar date.
export function weekdayOfIso(iso) {
  return new Date(iso + 'T12:00:00Z').getUTCDay();
}

// The Monday on or before a calendar date.
export function weekStartOf(iso) {
  const wd = weekdayOfIso(iso);
  return addDays(iso, -((wd + 6) % 7));
}

export function weekDates(weekStart) {
  const out = [];
  for (let i = 0; i < 7; i++) out.push(addDays(weekStart, i));
  return out;
}

// ---------------------------------------------------------------------------
// Counters that ride on the existing visit ping.
// ---------------------------------------------------------------------------

// Cleans the tally a browser sends: {r: {stationId: n}, o: {churchId: n}}.
// `knownStationIds` (array) drops anything that is not a real station.
// Returns { r, o, app } with only clean values; empty objects when nothing
// is usable.
export function sanitizeUsage(body, knownStationIds) {
  const out = { r: {}, o: {}, app: 0 };
  if (!body || typeof body !== 'object') return out;
  const known = {};
  (knownStationIds || []).forEach(function(id) { known[id] = true; });
  const c = body.c && typeof body.c === 'object' ? body.c : null;
  function take(src, target, test) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) return;
    const keys = Object.keys(src).slice(0, USAGE_MAX_IDS_PER_PING);
    keys.forEach(function(k) {
      if (!test(k)) return;
      let n = Math.floor(Number(src[k]));
      if (!isFinite(n) || n < 1) return;
      if (n > USAGE_MAX_COUNT_PER_ID) n = USAGE_MAX_COUNT_PER_ID;
      target[k] = n;
    });
  }
  if (c) {
    take(c.r, out.r, function(k) { return !!known[k]; });
    take(c.o, out.o, function(k) { return /^[0-9]{1,6}$/.test(k); });
  }
  out.app = body.app === 1 ? 1 : 0;
  return out;
}

export function usageIsEmpty(u) {
  return !u || (!Object.keys(u.r || {}).length && !Object.keys(u.o || {}).length && !u.app && !u.fb);
}

// Adds one delta ({r, o, app, fb}) to the usage-daily object under `date`
// (mutates and returns it) and trims to USAGE_KEEP_DAYS.
export function addUsage(usageDaily, date, delta) {
  const all = usageDaily && typeof usageDaily === 'object' && !Array.isArray(usageDaily) ? usageDaily : {};
  const day = all[date] && typeof all[date] === 'object' ? all[date] : {};
  day.r = day.r && typeof day.r === 'object' ? day.r : {};
  day.o = day.o && typeof day.o === 'object' ? day.o : {};
  day.app = Number(day.app) || 0;
  day.fb = Number(day.fb) || 0;
  ['r', 'o'].forEach(function(kind) {
    const src = (delta && delta[kind]) || {};
    Object.keys(src).forEach(function(id) {
      const isNew = !Object.prototype.hasOwnProperty.call(day[kind], id);
      if (isNew && Object.keys(day.r).length + Object.keys(day.o).length >= USAGE_MAX_IDS_PER_DAY) return;
      day[kind][id] = (Number(day[kind][id]) || 0) + (Number(src[id]) || 0);
    });
  });
  day.app += Number(delta && delta.app) || 0;
  day.fb += Number(delta && delta.fb) || 0;
  all[date] = day;
  const dates = Object.keys(all).sort();
  dates.slice(0, Math.max(0, dates.length - USAGE_KEEP_DAYS)).forEach(function(d) { delete all[d]; });
  return all;
}

// Adds one live-check cycle to the per-day health tally that rides inside
// the live-stream-stats record (no extra KV write). Mutates and returns it.
export function addHealth(health, date, cycle) {
  const all = health && typeof health === 'object' && !Array.isArray(health) ? health : {};
  const day = all[date] && typeof all[date] === 'object' ? all[date] : { cycles: 0, checked: 0, total: 0, limitHits: 0, errors: 0 };
  day.cycles = (Number(day.cycles) || 0) + 1;
  day.checked = (Number(day.checked) || 0) + (Number(cycle.checked) || 0);
  day.total = (Number(day.total) || 0) + (Number(cycle.total) || 0);
  day.limitHits = (Number(day.limitHits) || 0) + (cycle.limitHit ? 1 : 0);
  day.errors = (Number(day.errors) || 0) + (Number(cycle.errors) || 0);
  all[date] = day;
  const dates = Object.keys(all).sort();
  dates.slice(0, Math.max(0, dates.length - HEALTH_KEEP_DAYS)).forEach(function(d) { delete all[d]; });
  return all;
}

// ---------------------------------------------------------------------------
// All-time record day for visits.
// ---------------------------------------------------------------------------

function topRegions(dayRegions, n) {
  if (!dayRegions || typeof dayRegions !== 'object') return [];
  return Object.keys(dayRegions)
    .map(function(k) { return { key: k, count: Number(dayRegions[k]) || 0 }; })
    .filter(function(r) { return r.count > 0; })
    .sort(function(a, b) { return b.count - a.count || (a.key < b.key ? -1 : 1); })
    .slice(0, n);
}

// Looks through the stored daily totals (dates up to and including
// `maxDate`) and returns { record, changed }. `record` is
// { count, date, regions: [top 3 {key, count}] } and only moves forward
// when a day BEATS (not ties) the stored record, so the earliest day with
// the highest count keeps the title.
export function updateVisitRecord(record, daily, regionsByDay, maxDate) {
  let best = record && typeof record === 'object' && record.count > 0
    ? { count: record.count, date: record.date, regions: record.regions || [] }
    : null;
  let changed = false;
  Object.keys(daily || {}).sort().forEach(function(date) {
    if (maxDate && date > maxDate) return;
    const n = Number(daily[date]) || 0;
    if (n > 0 && (!best || n > best.count)) {
      best = { count: n, date: date, regions: topRegions(regionsByDay && regionsByDay[date], 3) };
      changed = true;
    }
  });
  return { record: best, changed: changed };
}

// ---------------------------------------------------------------------------
// The weekly snapshot.
// ---------------------------------------------------------------------------

function sumMap(maps) {
  const out = {};
  maps.forEach(function(m) {
    Object.keys(m || {}).forEach(function(k) { out[k] = (out[k] || 0) + (Number(m[k]) || 0); });
  });
  return out;
}

function mapTotal(m) {
  return Object.keys(m || {}).reduce(function(s, k) { return s + (Number(m[k]) || 0); }, 0);
}

// Live-stream numbers for one week from the stored 2-minute samples
// ({t, count, viewers}). Returns null when no sample falls inside the week.
export function buildLiveSection(samples, weekStart) {
  const dates = weekDates(weekStart);
  const dateIndex = {};
  dates.forEach(function(d, i) { dateIndex[d] = i; });
  const peakByDay = dates.map(function(d) { return { date: d, peak: null, viewers: null }; });
  const heatSum = [];
  const heatN = [];
  for (let r = 0; r < 7; r++) { heatSum.push(new Array(24).fill(0)); heatN.push(new Array(24).fill(0)); }
  let weekPeak = null;
  let total = 0;
  let n = 0;
  let first = null; // {row, minutes} of the earliest sample inside the week
  (Array.isArray(samples) ? samples : []).forEach(function(s) {
    const ms = Date.parse(s && s.t);
    if (isNaN(ms)) return;
    const pp = pacificParts(ms);
    const row = dateIndex[pp.date];
    if (row === undefined) return;
    const count = Number(s.count) || 0;
    const viewers = Number(s.viewers) || 0;
    const day = peakByDay[row];
    if (day.peak === null || count > day.peak) { day.peak = count; day.viewers = viewers; }
    if (!weekPeak || count > weekPeak.count) weekPeak = { count: count, viewers: viewers, t: s.t, date: pp.date };
    if (!first || row < first.row || (row === first.row && pp.minutes < first.minutes)) first = { row: row, minutes: pp.minutes };
    const hour = Math.floor(pp.minutes / 60);
    heatSum[row][hour] += count;
    heatN[row][hour] += 1;
    total += count;
    n += 1;
  });
  if (!n) return null;
  const heat = heatSum.map(function(row, r) {
    return row.map(function(sum, h) {
      return heatN[r][h] ? Math.round((sum / heatN[r][h]) * 10) / 10 : null;
    });
  });
  return {
    peakByDay: peakByDay,
    weekPeak: weekPeak,
    sundayPeak: peakByDay[6].peak === null ? null : { date: peakByDay[6].date, count: peakByDay[6].peak, viewers: peakByDay[6].viewers },
    wednesdayPeak: peakByDay[2].peak === null ? null : { date: peakByDay[2].date, count: peakByDay[2].peak, viewers: peakByDay[2].viewers },
    heat: heat,
    avgLive: Math.round((total / n) * 10) / 10,
    sampleCount: n,
    // True when the first stored sample is well after Monday 12:00 AM
    // (data from the start of the week had already expired).
    partial: first.row > 0 || first.minutes > 30
  };
}

// Everything for one finished week. `input`:
//   weekStart, builtAt (ISO), samples (live samples or null),
//   visitsDaily, visitsRegions, usageDaily, health (per-day), churches
//   { count, withYoutube } (current counts, or null)
// Missing pieces become null so the email can say "not collected yet".
export function buildWeekSnapshot(input) {
  const weekStart = input.weekStart;
  const dates = weekDates(weekStart);
  const daily = input.visitsDaily || {};
  const byDay = dates.map(function(d) { return Number(daily[d]) || 0; });
  const hasVisitData = dates.some(function(d) { return Object.prototype.hasOwnProperty.call(daily, d); });
  const regions = sumMap(dates.map(function(d) { return (input.visitsRegions || {})[d]; }));

  const usageDays = dates.map(function(d) { return (input.usageDaily || {})[d]; }).filter(Boolean);
  const radio = sumMap(usageDays.map(function(u) { return u.r; }));
  const opens = sumMap(usageDays.map(function(u) { return u.o; }));
  const app = usageDays.reduce(function(s, u) { return s + (Number(u.app) || 0); }, 0);
  const fb = usageDays.reduce(function(s, u) { return s + (Number(u.fb) || 0); }, 0);

  const healthDays = dates.map(function(d) { return (input.health || {})[d]; }).filter(Boolean);
  const health = healthDays.length ? {
    cycles: healthDays.reduce(function(s, h) { return s + (Number(h.cycles) || 0); }, 0),
    checked: healthDays.reduce(function(s, h) { return s + (Number(h.checked) || 0); }, 0),
    total: healthDays.reduce(function(s, h) { return s + (Number(h.total) || 0); }, 0),
    limitHits: healthDays.reduce(function(s, h) { return s + (Number(h.limitHits) || 0); }, 0),
    errors: healthDays.reduce(function(s, h) { return s + (Number(h.errors) || 0); }, 0),
    days: healthDays.length
  } : null;

  let weekBest = null;
  byDay.forEach(function(n, i) {
    if (n > 0 && (!weekBest || n > weekBest.count)) weekBest = { date: dates[i], count: n };
  });

  const live = input.samples ? buildLiveSection(input.samples, weekStart) : null;

  return {
    weekStart: weekStart,
    weekEnd: dates[6],
    builtAt: input.builtAt || null,
    visits: hasVisitData ? { total: byDay.reduce(function(s, n) { return s + n; }, 0), byDay: byDay, regions: regions } : null,
    weekBest: weekBest,
    live: live,
    usage: usageDays.length ? {
      radio: radio, radioTotal: mapTotal(radio),
      opens: opens, opensTotal: mapTotal(opens),
      app: app, fb: fb
    } : null,
    health: health,
    churches: input.churches || null
  };
}

// Adds a snapshot, keeps the newest SNAPSHOT_KEEP_WEEKS. Mutates and returns.
export function putSnapshot(snapshots, snap) {
  const all = snapshots && typeof snapshots === 'object' && !Array.isArray(snapshots) ? snapshots : {};
  all[snap.weekStart] = snap;
  const keys = Object.keys(all).sort();
  keys.slice(0, Math.max(0, keys.length - SNAPSHOT_KEEP_WEEKS)).forEach(function(k) { delete all[k]; });
  return all;
}

// Which weeks should exist as of Pacific date `today`: the last finished
// week, plus up to `backfill` earlier weeks whose daily visit totals are
// still stored (so the trend line has points on day one).
export function weeksToBuild(today, snapshots, daily, backfill) {
  const lastFinished = addDays(weekStartOf(today), -7);
  const out = [];
  for (let i = 0; i <= (backfill || 0); i++) {
    const ws = addDays(lastFinished, -7 * i);
    if (snapshots && snapshots[ws]) continue;
    if (i > 0) {
      // Only backfill a week if some of its daily visit totals survive.
      const has = weekDates(ws).some(function(d) { return daily && Object.prototype.hasOwnProperty.call(daily, d); });
      if (!has) continue;
    }
    out.push(ws);
  }
  return out;
}
