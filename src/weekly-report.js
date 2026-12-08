// Builds the weekly summary email (see Weekly-Report.md).
//
// Pure functions: stored snapshots in, subject + HTML + plain text + chart
// SVGs out. No KV, no fetch, no clock (the caller passes `now`).
//
// Email rules followed here: layout is tables (Outlook), every style is
// inline, bars and the busy-times grid are table cells (no flexbox, no
// SVG), only the 4 line/bar charts are pictures (PNG, drawn by src/png.js),
// up/down is always shown with an arrow AND words, never colour alone.

import { PAL, fmtNum, barChart, lineChart } from './weekly-charts.js';
import { addDays, weekDates } from './weekly-data.js';

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FONT = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const US_STATES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  PR: 'Puerto Rico', GU: 'Guam', VI: 'U.S. Virgin Islands'
};
const CA_PROVINCES = {
  AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador',
  NS: 'Nova Scotia', NT: 'Northwest Territories', NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island',
  QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon'
};
const COUNTRIES = {
  US: 'United States', CA: 'Canada', GB: 'United Kingdom', AU: 'Australia', NZ: 'New Zealand', MX: 'Mexico',
  PH: 'Philippines', IN: 'India', DE: 'Germany', FR: 'France', BR: 'Brazil', KE: 'Kenya', NG: 'Nigeria',
  ZA: 'South Africa', IE: 'Ireland', NL: 'Netherlands', JP: 'Japan', KR: 'South Korea', SG: 'Singapore'
};

export function regionLabel(key) {
  if (key === 'unknown') return 'Unknown location';
  const m = /^(US|CA)-([A-Z0-9]{1,3})$/.exec(key);
  if (m) {
    if (m[1] === 'US') return US_STATES[m[2]] || ('US ' + m[2]);
    return (CA_PROVINCES[m[2]] || m[2]) + ', CA';
  }
  return COUNTRIES[key] || key;
}

function countryGroup(key) {
  if (key === 'unknown') return 'unknown';
  if (key === 'US' || /^US-/.test(key)) return 'us';
  if (key === 'CA' || /^CA-/.test(key)) return 'ca';
  return 'other';
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function shortDate(iso) {
  return MONTHS[Number(iso.slice(5, 7)) - 1] + ' ' + Number(iso.slice(8, 10));
}
function longDate(iso) {
  const wd = (new Date(iso + 'T12:00:00Z').getUTCDay() + 6) % 7;
  return DAY_NAMES[wd] + ', ' + shortDate(iso) + ', ' + iso.slice(0, 4);
}

// ---------------------------------------------------------------------------
// Little building blocks
// ---------------------------------------------------------------------------
const C = PAL;
function span(color, weight, text) {
  return '<span style="color:' + color + (weight ? ';font-weight:' + weight : '') + '">' + text + '</span>';
}

// "▲ 12% up from 1,146" (percent) or points. prev missing/zero -> "new this week".
function delta(cur, prev, opts) {
  opts = opts || {};
  if (prev === null || prev === undefined || (prev === 0 && !opts.pts)) {
    return span(C.muted, 0, prev === 0 && cur === 0 ? 'no change from last week' : 'no earlier week to compare');
  }
  if (opts.pts) {
    const d = cur - prev;
    const sign = d > 0.05 ? '▲' : d < -0.05 ? '▼' : '■';
    const word = d > 0.05 ? 'up' : d < -0.05 ? 'down' : 'flat';
    const col = d >= -0.05 ? C.green : C.ember;
    return span(col, 600, sign + ' ' + Math.abs(d).toFixed(1) + ' pts') + ' ' + span(C.muted, 0, word + ' from ' + prev.toFixed(1) + '%');
  }
  if (opts.abs) {
    const d = cur - prev;
    const sign = d > 0 ? '▲' : d < 0 ? '▼' : '■';
    const word = d > 0 ? 'up' : d < 0 ? 'down' : 'flat';
    const col = d >= 0 ? C.green : C.ember;
    const unit = opts.unit || '';
    return span(col, 600, sign + ' ' + fmtNum(Math.abs(d)) + (unit ? ' ' + unit : '')) + ' ' + span(C.muted, 0, word + ' from ' + fmtNum(prev));
  }
  const d = (cur - prev) * 100 / prev;
  const sign = d > 0.5 ? '▲' : d < -0.5 ? '▼' : '■';
  const word = d > 0.5 ? 'up' : d < -0.5 ? 'down' : 'flat';
  const col = d >= -0.5 ? C.green : C.ember;
  return span(col, 600, sign + ' ' + Math.abs(d).toFixed(0) + '%') + ' ' + span(C.muted, 0, word + ' from ' + fmtNum(prev));
}

// Plain words only: "up 9% from last week" (empty when there is nothing to compare).
function pctText(cur, prev, whenLabel) {
  if (prev === null || prev === undefined || prev === 0) return '';
  const d = (cur - prev) * 100 / prev;
  const w = whenLabel || 'last week';
  if (d > 0.5) return 'up ' + d.toFixed(0) + '% from ' + w;
  if (d < -0.5) return 'down ' + Math.abs(d).toFixed(0) + '% from ' + w;
  return 'unchanged from ' + w;
}

function tile(label, big, sub) {
  return '<td width="50%" valign="top" style="padding:6px"><table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:separate"><tr><td style="background:' + C.paper + ';border:1px solid ' + C.line + ';border-radius:10px;padding:12px 14px">' +
    '<div style="font-size:12px;color:' + C.muted + ';text-transform:uppercase;letter-spacing:.04em">' + label + '</div>' +
    '<div style="font-size:30px;font-weight:700;color:' + C.ink + ';line-height:1.2;margin:2px 0">' + big + '</div>' +
    '<div style="font-size:12.5px;line-height:1.4">' + sub + '</div></td></tr></table></td>';
}

function h2(t, sub) {
  return '<div style="margin:30px 0 4px;padding-top:16px;border-top:3px solid ' + C.brass + '"><div style="font-size:20px;font-weight:700;color:' + C.green + '">' + t + '</div>' +
    (sub ? '<div style="font-size:13px;color:' + C.muted + ';margin-top:2px">' + sub + '</div>' : '') + '</div>';
}
function h3(t) { return '<div style="font-size:14px;font-weight:700;color:' + C.ink + ';margin:18px 0 4px">' + t + '</div>'; }
function note(t, extra) { return '<div style="font-size:13px;color:' + C.muted + ';margin-top:4px;line-height:1.45' + (extra || '') + '">' + t + '</div>'; }

function legend(items) {
  const out = items.map(function(it) {
    const sw = it[0] === 'bar'
      ? '<span style="display:inline-block;width:12px;height:10px;background:' + it[2] + ';margin-right:5px"></span>'
      : '<span style="display:inline-block;width:16px;height:3px;background:' + it[2] + ';margin-right:5px;vertical-align:3px"></span>';
    return '<span style="margin-right:16px">' + sw + it[1] + '</span>';
  });
  return '<div style="font-size:12px;color:' + C.muted + ';margin:2px 0 2px 56px">' + out.join('') + '</div>';
}

function img(images, name, alt) {
  const src = images && images[name];
  if (!src) {
    return '<div style="border:1px dashed ' + C.line + ';border-radius:6px;padding:14px;font-size:13px;color:' + C.muted + '">The chart could not be drawn this week. ' + esc(alt) + '</div>';
  }
  return '<img src="' + src + '" width="644" alt="' + esc(alt) + '" style="display:block;width:100%;max-width:644px;height:auto;border:0">';
}

// A bar made of a table cell (works in every email app).
function cellBar(px, color) {
  return '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><td width="' + px + '" height="12" bgcolor="' + (color || C.green) + '" style="width:' + px + 'px;height:12px;font-size:1px;line-height:1px">&nbsp;</td></tr></table>';
}

function hbarRows(rows, maxv, labelW, barW) {
  if (!rows.length) return '';
  const out = ['<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:13px">'];
  rows.forEach(function(r) {
    const w = Math.max(2, Math.round(barW * r[1] / (maxv || 1)));
    out.push('<tr style="border-bottom:1px solid ' + C.grid + '"><td style="padding:5px 8px 5px 0;width:' + labelW + 'px;color:' + C.ink + '">' + esc(r[0]) + '</td>' +
      '<td style="padding:5px 0"><table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><td valign="middle">' + cellBar(w) + '</td><td valign="middle" style="padding-left:8px;font-weight:600;color:' + C.ink + '">' + fmtNum(r[1]) + '</td></tr></table></td></tr>');
  });
  out.push('</table>');
  return out.join('');
}

// Two-segment bar made of cells: first segment pct%, rest the other colour.
function splitBar(pct, c1, c2) {
  const a = Math.max(0, Math.min(100, Math.round(pct)));
  if (a >= 100) return '<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr><td height="12" bgcolor="' + c1 + '" style="font-size:1px;line-height:1px">&nbsp;</td></tr></table>';
  if (a <= 0) return '<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr><td height="12" bgcolor="' + c2 + '" style="font-size:1px;line-height:1px">&nbsp;</td></tr></table>';
  return '<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr><td width="' + a + '%" height="12" bgcolor="' + c1 + '" style="font-size:1px;line-height:1px">&nbsp;</td><td width="2" bgcolor="#ffffff" style="font-size:1px;line-height:1px">&nbsp;</td><td bgcolor="' + c2 + '" style="font-size:1px;line-height:1px">&nbsp;</td></tr></table>';
}

function regionDelta(cur, prev) {
  if (prev === undefined || prev === null) return span(C.muted, 0, 'new');
  const d = cur - prev;
  if (d === 0) return span(C.muted, 0, '■ 0');
  return d > 0 ? span(C.green, 0, '▲ ' + d) : span(C.ember, 0, '▼ ' + Math.abs(d));
}

function heatmap(heat) {
  const hours = [];
  for (let h = 6; h <= 22; h++) hours.push(h);
  let max = 0;
  heat.forEach(function(row) { row.forEach(function(v) { if (typeof v === 'number' && v > max) max = v; }); });
  const cw = 29;
  const out = ['<table cellpadding="0" cellspacing="2" style="border-collapse:separate;font-size:11px;color:' + C.muted + '"><tr><td width="34"></td>'];
  hours.forEach(function(h) {
    const lab = h % 3 === 0 ? (h === 12 ? '12p' : h > 12 ? (h - 12) + 'p' : h + 'a') : '';
    out.push('<td width="' + cw + '" align="center" style="width:' + cw + 'px;text-align:center">' + lab + '</td>');
  });
  out.push('</tr>');
  for (let d = 0; d < 7; d++) {
    out.push('<tr><td align="right" style="padding-right:4px;text-align:right">' + DAY_LABELS[d] + '</td>');
    hours.forEach(function(h) {
      const v = heat[d] && typeof heat[d][h] === 'number' ? heat[d][h] : null;
      let bg = '#f3f1ea';
      if (v !== null && max > 0) {
        const a = 0.1 + 0.9 * Math.sqrt(v / max);
        bg = 'rgb(' + Math.round(255 * (1 - a) + 0x2f * a) + ',' + Math.round(255 * (1 - a) + 0x4b * a) + ',' + Math.round(255 * (1 - a) + 0x3c * a) + ')';
      }
      out.push('<td width="' + cw + '" height="20" bgcolor="' + bg + '" style="width:' + cw + 'px;height:20px;background:' + bg + ';font-size:1px;line-height:1px">&nbsp;</td>');
    });
    out.push('</tr>');
  }
  out.push('</table>');
  return out.join('');
}

function sum(a) { return a.reduce(function(s, n) { return s + (Number(n) || 0); }, 0); }
function top(map, n) {
  return Object.keys(map || {}).map(function(k) { return [k, Number(map[k]) || 0]; })
    .filter(function(r) { return r[1] > 0; })
    .sort(function(a, b) { return b[1] - a[1] || (a[0] < b[0] ? -1 : 1); }).slice(0, n);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------
// input:
//   week        this week's snapshot (required)
//   prior       the week before's snapshot, or null
//   history     all snapshots, oldest first, ending with `week`
//   alerts      { problems:[{cleanName, reason, is404, consecutiveErrors, since}], system:[{message}] } | null
//   radioFailing [{displayName, error}]
//   featured    { kind: 'ending'|'empty', daysLeft, offlineDate } | null
//   allTimePeak { count, viewers, t } | null
//   churchNames { id: name }   stationNames { id: displayName }
//   allStationIds [id,...]
//   siteUrl, now (ms), isTest
// Returns { subject, charts: {name: svg}, build(images) -> { html, text } }.
export function planWeeklyReport(input) {
  const week = input.week;
  const prior = input.prior || null;
  const history = input.history || [week];
  const dates = weekDates(week.weekStart);
  const V = week.visits, PV = prior && prior.visits;
  const L = week.live, PL = prior && prior.live;
  const U = week.usage, PU = prior && prior.usage;
  const H = week.health, PH = prior && prior.health;
  const total = V ? V.total : 0;
  const ptotal = PV ? PV.total : null;
  const radioTotal = U ? U.radioTotal : null;
  const opensTotal = U ? U.opensTotal : null;
  const appShare = (U && total > 0) ? Math.min(100, U.app * 100 / total) : null;
  const pAppShare = (PU && PV && PV.total > 0) ? Math.min(100, PU.app * 100 / PV.total) : null;

  // ----- headline pieces
  const weekPeak = L && L.weekPeak ? L.weekPeak : null;
  const pWeekPeak = PL && PL.weekPeak ? PL.weekPeak : null;
  const problems = (input.alerts && input.alerts.problems) || [];
  const systemMsgs = (input.alerts && input.alerts.system) || [];
  const radioFailing = input.radioFailing || [];
  const attention = [];
  if (problems.length) {
    const names = problems.slice(0, 8).map(function(p) {
      const days = p.since ? Math.max(0, Math.floor((input.now - Date.parse(p.since)) / 86400000)) : null;
      const what = p.is404 ? 'not found' : (p.reason || 'failing');
      return esc(p.cleanName) + ' (' + esc(what) + (days !== null && days > 0 ? ', ' + days + (days === 1 ? ' day' : ' days') : '') + ')';
    });
    attention.push('<b style="color:' + C.ember + '">⚠ ' + problems.length + ' YouTube ' + (problems.length === 1 ? 'link needs' : 'links need') + ' fixing.</b> ' + names.join('; ') + (problems.length > 8 ? '; and ' + (problems.length - 8) + ' more' : '') + '.');
  }
  systemMsgs.forEach(function(m) { attention.push('<b style="color:' + C.ember + '">⚠ Live check:</b> ' + esc(m.message)); });
  if (radioFailing.length > 4) {
    // That many at once is almost always a short network problem, not 5+ stations dying together.
    attention.push('<b style="color:' + C.ember + '">⚠ ' + radioFailing.length + ' radio stations were not answering when this report was built</b> (' +
      radioFailing.slice(0, 4).map(function(r) { return esc(r.displayName); }).join(', ') + ', and ' + (radioFailing.length - 4) + ' more). That many at once usually means a short network problem rather than the stations themselves. Check the Radio list.');
  } else {
    radioFailing.forEach(function(r) {
      attention.push('<b style="color:' + C.ember + '">⚠ ' + esc(r.displayName) + ' is not answering right now.</b> The station may still play; its "now playing" text could be blank.');
    });
  }
  if (input.featured) {
    if (input.featured.kind === 'ending') {
      attention.push('<b style="color:' + C.ember + '">⚠ The featured video ends ' + (input.featured.daysLeft <= 0 ? 'today' : 'in ' + input.featured.daysLeft + (input.featured.daysLeft === 1 ? ' day' : ' days')) + ' (' + shortDate(input.featured.offlineDate) + ')</b> and nothing is queued after it.');
    } else if (input.featured.kind === 'empty') {
      attention.push('<b style="color:' + C.ember + '">⚠ No featured video is showing or queued.</b>');
    }
  }
  if (H && H.limitHits > 0) {
    attention.push('<b style="color:' + C.ember + '">⚠ The live check hit its request limit ' + H.limitHits + (H.limitHits === 1 ? ' time' : ' times') + ' this week,</b> so some churches were skipped in those rounds.');
  }

  // ----- headline sentence
  const parts = [];
  if (V) {
    if (ptotal) {
      const d = (total - ptotal) * 100 / ptotal;
      parts.push('<b>Visits ' + (d > 0.5 ? 'rose ' + Math.abs(d).toFixed(0) + '% to ' : d < -0.5 ? 'fell ' + Math.abs(d).toFixed(0) + '% to ' : 'held steady at ') + fmtNum(total) + '.</b>');
    } else {
      parts.push('<b>' + fmtNum(total) + ' visits this week.</b>');
    }
  } else {
    parts.push('<b>No visit counts were recorded for this week.</b>');
  }
  if (weekPeak && weekPeak.count > 0) {
    const wd = (new Date(weekPeak.date + 'T12:00:00Z').getUTCDay() + 6) % 7;
    parts.push(DAY_NAMES[wd] + ' was the busiest for live streams, with ' + weekPeak.count + (weekPeak.count === 1 ? ' church' : ' churches') + ' live at the same moment.');
  }
  parts.push(attention.length ? (attention.length === 1 ? 'One thing needs' : attention.length + ' things need') + ' your attention below.' : 'Nothing needs your attention.');
  const headline = parts.join(' ');

  // ----- subject
  const subjBits = [];
  if (V) subjBits.push(fmtNum(total) + ' visits' + (ptotal ? ' (' + (total >= ptotal ? '▲' : '▼') + Math.round(Math.abs((total - ptotal) * 100 / ptotal)) + '%)' : ''));
  if (L && L.sundayPeak && L.sundayPeak.count > 0) subjBits.push('Sunday peak ' + L.sundayPeak.count + ' churches live');
  if (attention.length) subjBits.push(attention.length + ' to fix');
  const subject = (input.isTest ? '[TEST] ' : '') + 'CCA Finder weekly: ' + (subjBits.join(', ') || 'week of ' + shortDate(week.weekStart));

  // ----- charts (SVG)
  const charts = {};
  const dayLabels = DAY_LABELS;
  if (V) {
    charts.visitsDaily = barChart({
      values: V.byDay, labels: dayLabels, ylabel: 'Visits', prior: PV ? PV.byDay : null,
      highlight: V.byDay.indexOf(Math.max.apply(null, V.byDay)), title: 'Visits per day this week against the same day last week'
    });
  }
  const trendWeeks = history.filter(function(s) { return s.visits && s.visits.total > 0; }).slice(-12);
  if (trendWeeks.length) {
    charts.visitsTrend = lineChart({
      values: trendWeeks.map(function(s) { return s.visits.total; }),
      labels: trendWeeks.map(function(s) { return shortDate(s.weekStart); }),
      ylabel: 'Visits per week', title: 'Visits per week'
    });
  }
  const dowWeeks = history.filter(function(s) { return s.visits && s.visits.total > 0; }).slice(-4);
  if (dowWeeks.length) {
    const avg = DAY_LABELS.map(function(_, i) { return Math.round(sum(dowWeeks.map(function(s) { return s.visits.byDay[i]; })) / dowWeeks.length); });
    charts.visitsDow = barChart({
      values: avg, labels: dayLabels, ylabel: 'Average visits',
      highlight: avg.indexOf(Math.max.apply(null, avg)), title: 'Average visits by day of week'
    });
  }
  if (L) {
    charts.livePeak = barChart({
      values: L.peakByDay.map(function(d) { return d.peak; }), labels: dayLabels, ylabel: 'Churches live',
      prior: PL ? PL.peakByDay.map(function(d) { return d.peak; }) : null,
      highlight: weekPeak ? dates.indexOf(weekPeak.date) : null, title: 'Most churches live at once, per day'
    });
  }

  function build(images) {
    const P = [];
    // tiles
    const tiles1 = [
      tile('Visits', V ? fmtNum(total) : 'n/a', V ? delta(total, ptotal) : span(C.muted, 0, 'not collected')),
      tile('Most churches live at once', L && weekPeak ? fmtNum(weekPeak.count) : 'n/a',
        L && weekPeak ? delta(weekPeak.count, pWeekPeak ? pWeekPeak.count : null, { abs: true, unit: pWeekPeak && Math.abs(weekPeak.count - pWeekPeak.count) === 1 ? 'church' : 'churches' }) : span(C.muted, 0, 'not collected'))
    ];
    const tiles2 = [
      tile('Radio plays', radioTotal === null ? 'n/a' : fmtNum(radioTotal), radioTotal === null ? span(C.muted, 0, 'counting starts this week') : delta(radioTotal, PU ? PU.radioTotal : null)),
      tile('Visits from the home-screen app', appShare === null ? 'n/a' : appShare.toFixed(1) + '%', appShare === null ? span(C.muted, 0, 'counting starts this week') : delta(appShare, pAppShare, { pts: true }))
    ];

    P.push('<div style="font-size:16px;line-height:1.5">' + headline + '</div>');
    P.push('<table cellpadding="0" cellspacing="0" width="100%" style="margin:14px 0 0;border-collapse:collapse"><tr>' + tiles1.join('') + '</tr><tr>' + tiles2.join('') + '</tr></table>');

    // record day
    const rec = week.record;
    if (rec && rec.count > 0) {
      const isNew = !!rec.newThisWeek;
      const best = week.weekBest;
      let subLine, pct;
      if (isNew) {
        pct = 100;
        subLine = span(C.green, 700, '▲ A new record this week.') + ' ' + span(C.muted, 0, 'It is the busiest day since visit counting began.');
      } else if (best) {
        pct = Math.round(best.count * 100 / rec.count);
        subLine = span(C.ink, 0, 'This week\'s best day (' + longDate(best.date).replace(/, \d{4}$/, '') + ': ' + fmtNum(best.count) + ' visits) reached <b>' + pct + '%</b> of the record, <b>' + fmtNum(rec.count - best.count) + '</b> visits short.');
      } else {
        pct = 0;
        subLine = span(C.muted, 0, 'No visits were counted this week.');
      }
      const states = (rec.regions || []).map(function(r) { return esc(regionLabel(r.key)) + ' ' + fmtNum(r.count); }).join(' · ');
      P.push('<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:separate;margin-top:14px"><tr><td style="background:#fbf6e6;border:1px solid ' + C.brass + ';border-radius:10px;padding:14px 16px">' +
        '<div style="font-size:12px;color:' + C.muted + ';text-transform:uppercase;letter-spacing:.04em">' + (isNew ? 'New all-time record day' : 'All-time record day') + '</div>' +
        '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:2px"><tr><td style="font-size:30px;font-weight:700;color:' + C.ink + ';line-height:1.2;white-space:nowrap;padding-right:14px">' + fmtNum(rec.count) + ' visits</td><td style="font-size:14px;color:' + C.ink + ';vertical-align:bottom;padding-bottom:5px"><b>' + longDate(rec.date) + '</b></td></tr></table>' +
        '<div style="margin:8px 0 6px">' + splitBar(pct, C.green, '#ebe5d2') + '</div>' +
        '<div style="font-size:13px;line-height:1.45">' + subLine + '</div>' +
        (states ? '<div style="font-size:12.5px;color:' + C.muted + ';margin-top:4px">Top states that day: ' + states + '</div>' : '') +
        '</td></tr></table>');
    }

    // attention
    P.push(h2('Needs your attention', 'Things to fix or decide. If nothing is listed, nothing is waiting on you.'));
    if (attention.length) {
      P.push('<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin-top:8px"><tr><td style="border:1px solid ' + C.ember + ';border-left:6px solid ' + C.ember + ';padding:4px 14px;font-size:14px;line-height:1.45">' +
        attention.map(function(a, i) { return '<div style="padding:9px 0' + (i < attention.length - 1 ? ';border-bottom:1px solid ' + C.grid : '') + '">' + a + '</div>'; }).join('') + '</td></tr></table>');
    } else {
      P.push('<div style="margin-top:8px;font-size:14px;color:' + C.green + ';font-weight:600">✓ Nothing needs your attention this week.</div>');
    }

    // visitors
    P.push(h2('Visitors', 'Anonymous totals. Each visit counts once per browser tab; no IP addresses are kept.'));
    if (V) {
      P.push(h3('Visits per day this week'));
      P.push(legend([['bar', 'This week', C.green], ['line', 'Same day last week', C.brass]]));
      P.push(img(images, 'visitsDaily', 'Bar chart of visits per day: ' + DAY_LABELS.map(function(d, i) { return d + ' ' + V.byDay[i]; }).join(', ') + '.'));
      const bestI = V.byDay.indexOf(Math.max.apply(null, V.byDay));
      const quietI = V.byDay.indexOf(Math.min.apply(null, V.byDay));
      P.push(note('Best day: ' + DAY_NAMES[bestI] + ' with ' + fmtNum(V.byDay[bestI]) + ' visits' + (PV && PV.byDay[bestI] > 0 ? ' (' + pctText(V.byDay[bestI], PV.byDay[bestI], 'last ' + DAY_NAMES[bestI]) + ')' : '') + '. Quietest: ' + DAY_NAMES[quietI] + ' with ' + fmtNum(V.byDay[quietI]) + '.'));
    } else {
      P.push(note('Visit counts were not available for this week.'));
    }
    if (charts.visitsTrend) {
      P.push(h3('Weekly visits, trend'));
      P.push(img(images, 'visitsTrend', 'Line chart of visits per week.'));
      const nPts = history.filter(function(s) { return s.visits && s.visits.total > 0; }).slice(-12).length;
      P.push(note(nPts < 8 ? 'Only ' + nPts + (nPts === 1 ? ' week' : ' weeks') + ' of history so far. This line grows by one point every Monday.' : 'The last ' + nPts + ' weeks.'));
    }
    if (charts.visitsDow) {
      P.push(h3('Busiest days of the week'));
      P.push(note('Average visits per day over the last ' + dowWeeks.length + (dowWeeks.length === 1 ? ' week.' : ' weeks.'), ';margin:0 0 2px'));
      P.push(img(images, 'visitsDow', 'Bar chart of average visits by day of the week.'));
    }
    if (V && V.regions && Object.keys(V.regions).length) {
      P.push(h3('Where visitors are from'));
      const g = { us: 0, ca: 0, other: 0, unknown: 0 };
      Object.keys(V.regions).forEach(function(k) { g[countryGroup(k)] += V.regions[k]; });
      const pc = function(n) { return total > 0 ? (n * 100 / total).toFixed(1) + '%' : '0%'; };
      P.push('<div style="font-size:13.5px;line-height:1.5;margin-bottom:6px"><b>United States ' + pc(g.us) + '</b> (' + fmtNum(g.us) + ') · <b>Canada ' + pc(g.ca) + '</b> (' + fmtNum(g.ca) + ') · Other countries ' + pc(g.other) + ' (' + fmtNum(g.other) + ') · Unknown ' + pc(g.unknown) + ' (' + fmtNum(g.unknown) + ')</div>');
      const regs = top(V.regions, 1000);
      const showN = 15;
      const topRows = regs.slice(0, showN);
      const maxV = topRows.length ? topRows[0][1] : 1;
      const pr = PV && PV.regions ? PV.regions : null;
      const rows = ['<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:13px"><tr style="color:' + C.muted + ';font-size:11.5px;text-transform:uppercase;letter-spacing:.03em"><td style="padding:2px 0">State or province</td><td></td><td align="right" style="text-align:right;padding-right:8px">Visits</td><td align="right" style="text-align:right;padding-right:8px">Share</td><td align="right" style="text-align:right">vs last week</td></tr>'];
      topRows.forEach(function(r) {
        const w = Math.max(2, Math.round(170 * r[1] / maxV));
        rows.push('<tr style="border-bottom:1px solid ' + C.grid + '"><td style="padding:5px 8px 5px 0;width:150px">' + esc(regionLabel(r[0])) + '</td><td style="padding:5px 0;width:178px">' + cellBar(w) + '</td>' +
          '<td align="right" style="padding:5px 8px;text-align:right;font-weight:600;width:40px">' + fmtNum(r[1]) + '</td><td align="right" style="padding:5px 8px;text-align:right;color:' + C.muted + ';width:48px">' + (total > 0 ? (r[1] * 100 / total).toFixed(1) : '0.0') + '%</td>' +
          '<td align="right" style="padding:5px 0;text-align:right;font-size:12px">' + (pr ? regionDelta(r[1], pr[r[0]]) : span(C.muted, 0, 'no earlier week')) + '</td></tr>');
      });
      rows.push('</table>');
      P.push(rows.join(''));
      const rest = regs.slice(showN);
      if (rest.length) {
        P.push('<div style="font-size:12.5px;color:' + C.muted + ';line-height:1.55;margin-top:8px"><b style="color:' + C.ink + '">All other places (' + rest.length + ', ' + fmtNum(sum(rest.map(function(r) { return r[1]; }))) + ' visits):</b> ' +
          rest.map(function(r) { return esc(regionLabel(r[0])) + ' ' + r[1]; }).join(' · ') + '</div>');
      }
    }

    // live streams
    P.push(h2('Live streams', 'How many churches were live at the same time.'));
    if (L) {
      P.push(h3('Most churches live at once, by day'));
      P.push(legend([['bar', 'This week', C.green], ['line', 'Same day last week', C.brass]]));
      P.push(img(images, 'livePeak', 'Bar chart of the most churches live at once per day: ' + DAY_LABELS.map(function(d, i) { return d + ' ' + (L.peakByDay[i].peak === null ? 'no data' : L.peakByDay[i].peak); }).join(', ') + '.'));
      if (L.partial) P.push(note('Part of this week had already expired when the numbers were gathered, so early-week values may be missing.'));
      const sp = L.sundayPeak, wp = L.wednesdayPeak;
      const psp = PL && PL.sundayPeak, pwp = PL && PL.wednesdayPeak;
      const subOf = function(cur, prev, label) {
        if (!cur) return span(C.muted, 0, 'no data');
        return (prev ? delta(cur.count, prev.count, { abs: true, unit: Math.abs(cur.count - prev.count) === 1 ? 'church' : 'churches' }) : span(C.muted, 0, 'no earlier ' + label)) + span(C.muted, 0, ' · ' + fmtNum(cur.viewers) + ' watching');
      };
      P.push('<table cellpadding="0" cellspacing="0" width="100%" style="margin:6px 0 0;border-collapse:collapse"><tr>' +
        tile('Sunday peak', sp ? fmtNum(sp.count) + (sp.count === 1 ? ' church' : ' churches') : 'n/a', subOf(sp, psp, 'Sunday')) +
        tile('Wednesday peak', wp ? fmtNum(wp.count) + (wp.count === 1 ? ' church' : ' churches') : 'n/a', subOf(wp, pwp, 'Wednesday')) + '</tr></table>');
      if (input.allTimePeak) {
        const t = input.allTimePeak;
        const iso = new Date(Date.parse(t.t) - 8 * 3600000).toISOString().slice(0, 10);
        P.push(note('All-time peak: ' + fmtNum(t.count) + ' churches at once (' + shortDate(iso) + ', ' + iso.slice(0, 4) + ').'));
      }
      P.push(h3('Busy times'));
      P.push(heatmap(L.heat));
      P.push(note('Darker = more churches live. Each square is the average for that hour, this week. Times are Pacific. Quiet hours are boosted a little so they stay visible.', ';margin-top:6px;font-size:12px'));
    } else {
      P.push(note('Live-stream numbers were not collected for this week.'));
    }
    // opens
    P.push(h3('Live videos people opened (top 8 churches)'));
    if (U) {
      const rows = top(U.opens, 8).map(function(r) { return [input.churchNames && input.churchNames[r[0]] ? input.churchNames[r[0]] : 'Church #' + r[0], r[1]]; });
      P.push(note('Times a visitor opened a church\'s live video. ' + fmtNum(opensTotal) + ' opens in total' + (pctText(opensTotal, PU && PU.opensTotal) ? ', ' + pctText(opensTotal, PU.opensTotal) : '') + '.', ';margin:0 0 4px'));
      P.push(rows.length ? hbarRows(rows, rows[0][1], 220, 330) : note('No live videos were opened this week.'));
    } else {
      P.push(note('Not collected yet. Counting starts with the first full week after this feature went live.'));
    }

    // radio
    P.push(h2('Radio', 'Station starts from the Radio list, the ticker and the phone picker.'));
    if (U) {
      const nm = function(id) { return input.stationNames && input.stationNames[id] ? input.stationNames[id] : id; };
      const rows = top(U.radio, 8).map(function(r) { return [nm(r[0]), r[1]]; });
      P.push(note(fmtNum(radioTotal) + ' plays in total' + (pctText(radioTotal, PU && PU.radioTotal) ? ', ' + pctText(radioTotal, PU.radioTotal) : '') + '. Most played:', ';margin:0 0 4px'));
      P.push(rows.length ? hbarRows(rows, rows[0][1], 150, 400) : note('No stations were played this week.'));
      const all = input.allStationIds || [];
      if (all.length) {
        const least = all.map(function(id) { return [nm(id), Number(U.radio[id]) || 0]; })
          .sort(function(a, b) { return a[1] - b[1] || (a[0] < b[0] ? -1 : 1); }).slice(0, 3);
        P.push(note('<b style="color:' + C.ink + '">Least played:</b> ' + least.map(function(r) { return esc(r[0]) + ' (' + r[1] + (r[1] === 1 ? ' play)' : ' plays)'); }).join(', ') + '.', ';margin-top:8px'));
      }
    } else {
      P.push(note('Not collected yet. Counting starts with the first full week after this feature went live.'));
    }

    // how people visit
    P.push(h2('How people visit'));
    if (appShare !== null) {
      P.push('<div style="font-size:13.5px;margin:6px 0 6px">Home-screen app: <b>' + appShare.toFixed(1) + '%</b> of visits (' + fmtNum(U.app) + ' of ' + fmtNum(total) + ')' +
        (pAppShare !== null ? ', ' + delta(appShare, pAppShare, { pts: true }) : '') + '</div>');
      P.push(splitBar(appShare, C.green, C.brass));
      P.push('<div style="font-size:12px;color:' + C.muted + ';margin-top:5px"><span style="display:inline-block;width:10px;height:10px;background:' + C.green + ';margin-right:5px"></span>Home-screen app (' + fmtNum(U.app) + ') <span style="display:inline-block;width:10px;height:10px;background:' + C.brass + ';margin:0 5px 0 14px"></span>Regular browser (' + fmtNum(Math.max(0, total - U.app)) + ')</div>');
    } else {
      P.push(note('Not collected yet. Counting starts with the first full week after this feature went live.'));
    }

    // feedback and health
    P.push(h2('Feedback and site health'));
    const row = function(label, val, sub, last) {
      return '<tr' + (last ? '' : ' style="border-bottom:1px solid ' + C.grid + '"') + '><td style="padding:7px 0">' + label + '</td><td align="right" style="text-align:right;font-weight:600">' + val + '</td><td align="right" style="text-align:right;color:' + C.muted + ';font-size:12px;width:200px">' + sub + '</td></tr>';
    };
    const completion = H && H.total > 0 ? (H.checked * 100 / H.total) : null;
    const rows2 = [];
    rows2.push(row('Feedback messages received', U ? String(U.fb) : 'n/a', U ? (PU ? PU.fb + ' last week' : '') : 'counting starts this week'));
    rows2.push(row('Live checks completed', completion === null ? 'n/a' : completion.toFixed(1) + '%', H ? fmtNum(H.checked) + ' of ' + fmtNum(H.total) + ' checks' : 'not collected yet'));
    rows2.push(row('Times the live check hit its request limit', H ? String(H.limitHits) : 'n/a', H && PH ? PH.limitHits + ' last week' : ''));
    rows2.push(row('Churches with a YouTube link', week.churches ? fmtNum(week.churches.withYoutube) : 'n/a', week.churches ? 'of ' + fmtNum(week.churches.count) + ' churches' : ''));
    const ch = week.churches;
    rows2.push(row('Churches added / removed this week', ch && ch.added !== null && ch.added !== undefined ? '+' + ch.added + ' / −' + ch.removed : 'n/a', ch ? (ch.added === null || ch.added === undefined ? 'first report, nothing to compare' : fmtNum(ch.count) + ' now') : '', true));
    P.push('<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:13.5px;margin-top:6px">' + rows2.join('') + '</table>');

    // button + footer
    P.push('<div style="margin-top:26px;text-align:center"><a href="' + esc(input.siteUrl || '#') + '" style="display:inline-block;background:' + C.green + ';color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:11px 22px;border-radius:8px">Open CCA Finder</a></div>');
    P.push('<div style="margin-top:22px;padding-top:14px;border-top:1px solid ' + C.line + ';font-size:12px;color:' + C.muted + ';line-height:1.5;text-align:center">Sent every Monday at 7:00 AM Pacific. Covers the previous Monday through Sunday.<br>All numbers are anonymous totals: no IP addresses, names or messages are stored for this report.</div>');

    const body = P.join('');
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>' + esc(subject) + '</title></head>' +
      '<body style="margin:0;padding:0;background:#e9e5d8;font-family:' + FONT + ';color:' + C.ink + '">' +
      '<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">' + esc(headline.replace(/<[^>]+>/g, '')) + '</div>' +
      '<table cellpadding="0" cellspacing="0" width="100%" bgcolor="#e9e5d8" style="background:#e9e5d8"><tr><td align="center" style="padding:18px 10px 30px">' +
      '<table cellpadding="0" cellspacing="0" width="700" style="width:100%;max-width:700px;background:#ffffff;border:1px solid ' + C.line + ';border-radius:8px;border-collapse:separate"><tr><td style="background:' + C.green + ';color:#ffffff;padding:22px 28px;border-radius:8px 8px 0 0">' +
      '<div style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#d9e2dc">' + (input.isTest ? 'Test copy - Weekly report' : 'Weekly report') + '</div><div style="font-size:28px;font-weight:700;margin-top:2px">CCA Finder</div>' +
      '<div style="font-size:14px;color:#e6ece8;margin-top:2px">Monday ' + shortDate(week.weekStart) + ' to Sunday ' + shortDate(week.weekEnd) + ', ' + week.weekEnd.slice(0, 4) + '</div></td></tr>' +
      '<tr><td style="padding:22px 28px 28px;font-family:' + FONT + '">' + body + '</td></tr></table></td></tr></table></body></html>';

    // plain-text version (the email's fallback and what some previews show)
    const T = [];
    T.push('CCA Finder weekly report: ' + shortDate(week.weekStart) + ' to ' + shortDate(week.weekEnd) + ', ' + week.weekEnd.slice(0, 4));
    T.push('');
    T.push(headline.replace(/<[^>]+>/g, ''));
    T.push('');
    if (V) T.push('Visits: ' + fmtNum(total) + (ptotal !== null ? ' (last week ' + fmtNum(ptotal) + ')' : ''));
    if (weekPeak) T.push('Most churches live at once: ' + weekPeak.count + (pWeekPeak ? ' (last week ' + pWeekPeak.count + ')' : ''));
    if (radioTotal !== null) T.push('Radio plays: ' + fmtNum(radioTotal));
    if (appShare !== null) T.push('Visits from the home-screen app: ' + appShare.toFixed(1) + '%');
    if (attention.length) {
      T.push('', 'Needs your attention:');
      attention.forEach(function(a) { T.push('- ' + a.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&')); });
    }
    T.push('', 'Open this email in an app that shows pictures to see the charts.');
    return { html: html, text: T.join('\n') };
  }

  return { subject: subject, charts: charts, attentionCount: attention.length, build: build };
}
