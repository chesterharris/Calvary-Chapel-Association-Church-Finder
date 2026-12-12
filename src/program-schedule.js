// Weekly program schedule - recorder, time-zone handling and schedule builder.
//
// See weekly-program-schedule-notes.md for the full design. Short version:
//
//   1. Every cron cycle, each church seen live gets one "session" recorded
//      (keyed by church + the broadcast's real start time from YouTube, never
//      by when we happened to notice it - see recordProgramSessions).
//   2. When the admin opens the Weekly Schedule, buildProgramSchedule() groups
//      those sessions by church + weekday + start time, works out the pattern
//      (weekly / every other week / monthly "1st Saturday" / seen once), snaps
//      the typical start to a clean quarter hour, and works out the next
//      occurrence as a real UTC instant so the browser can show it in the
//      visitor's own time zone.
//
// Everything here is pure (no KV, no fetch) so it can be tested in Node with
// synthetic weeks of data. src/index.js owns the KV reads/writes.
//
// Sundays (in the CHURCH's own local day) are deliberately never recorded -
// every church streams Sunday services, so listing them would just be a wall
// of identical rows. The page shows a generic "Live Sunday Services" line for
// that day instead.
// Wednesdays are recorded only for streams that START before 2:00 PM in the
// CHURCH's own local time (2026-12-13; before that, Wednesdays were skipped
// entirely). Wednesday morning and midday programs are as useful as any other
// day's, but the evening services (and the waiting-room streams that open
// before them) are a wall of identical rows, so a start at or after the cutoff
// is skipped exactly as a Sunday is. The cutoff is church-local on purpose:
// evening services start at about the same clock time in every time zone, so
// one local hour works everywhere. Change PROGRAM_WEDNESDAY_CUTOFF_MIN to move
// it (Wednesday evenings come back as the cutoff moves later).

export const PROGRAM_SESSIONS_KV_KEY = 'program-sessions';
export const PROGRAM_OVERRIDES_KV_KEY = 'program-schedule-overrides';

// ~10 weeks, so a monthly program has at least two or three chances to repeat.
export const PROGRAM_SESSION_RETENTION_MS = 70 * 24 * 60 * 60 * 1000;
// A "program" that has been live longer than this is a 24/7 loop, a stuck
// broadcast or a multi-day conference, not a weekly study.
export const PROGRAM_MAX_SESSION_MS = 10 * 60 * 60 * 1000;
// If the first time we ever see a broadcast its start is already older than
// this, treat it as a long-running or stuck stream and ignore it.
export const PROGRAM_MAX_AGE_AT_FIRST_SIGHT_MS = 10 * 60 * 60 * 1000;
// Church-local weekdays never recorded: 0 = Sunday. (Wednesday is handled by
// the cutoff below.)
export const PROGRAM_SKIPPED_WEEKDAYS = [0];
// Wednesday starts at or after this church-local minute of the day are not
// recorded: 14 * 60 = 2:00 PM. 0 would skip Wednesdays entirely again; 24 * 60
// would record the whole day.
export const PROGRAM_WEDNESDAY_CUTOFF_MIN = 14 * 60;
// True when a start at these church-local parts (from localParts) must not be
// recorded or scheduled: every Sunday, and Wednesday from the cutoff on.
export function isSkippedLocalStart(lp) {
  if (PROGRAM_SKIPPED_WEEKDAYS.indexOf(lp.weekday) !== -1) return true;
  return lp.weekday === 3 && (lp.h * 60 + lp.min) >= PROGRAM_WEDNESDAY_CUTOFF_MIN;
}
// Starts within this many minutes of each other (same church + weekday) are
// treated as the same program.
export const PROGRAM_CLUSTER_GAP_MIN = 30;
// Quarter-hour snapping: churches tend to go live a few minutes EARLY, rarely
// late, so the snap window around each quarter hour is skewed early.
// snapped = floor((minute + GRACE) / 15) * 15.  With 8, a stream that starts
// 6:52 to 7:06 reads as 7:00. Tunable once real start-time data is in.
export const PROGRAM_SNAP_EARLY_GRACE_MIN = 8;
// Used for "has this one lapsed?" (days since last seen), by pattern type.
const LAPSE_DAYS = { weekly: 21, biweekly: 35, monthly: 75, other: 21 };

// ---------------------------------------------------------------------------
// Time zone from a church's address / coordinates
// ---------------------------------------------------------------------------

const US_STATE_ZONE = {
  CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', GA: 'America/New_York',
  ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York', NH: 'America/New_York',
  NJ: 'America/New_York', NY: 'America/New_York', NC: 'America/New_York', OH: 'America/New_York',
  PA: 'America/New_York', RI: 'America/New_York', SC: 'America/New_York', VT: 'America/New_York',
  VA: 'America/New_York', WV: 'America/New_York', FL: 'America/New_York', MI: 'America/Detroit',
  IN: 'America/Indiana/Indianapolis', KY: 'America/Kentucky/Louisville', TN: 'America/Chicago',
  AL: 'America/Chicago', AR: 'America/Chicago', IL: 'America/Chicago', IA: 'America/Chicago',
  LA: 'America/Chicago', MN: 'America/Chicago', MS: 'America/Chicago', MO: 'America/Chicago',
  OK: 'America/Chicago', WI: 'America/Chicago', KS: 'America/Chicago', NE: 'America/Chicago',
  ND: 'America/Chicago', SD: 'America/Chicago', TX: 'America/Chicago',
  CO: 'America/Denver', MT: 'America/Denver', NM: 'America/Denver', UT: 'America/Denver',
  WY: 'America/Denver', ID: 'America/Boise', AZ: 'America/Phoenix',
  CA: 'America/Los_Angeles', NV: 'America/Los_Angeles', OR: 'America/Los_Angeles',
  WA: 'America/Los_Angeles', AK: 'America/Anchorage', HI: 'Pacific/Honolulu',
  PR: 'America/Puerto_Rico', GU: 'Pacific/Guam'
};

const CA_PROVINCE_ZONE = {
  AB: 'America/Edmonton', BC: 'America/Vancouver', MB: 'America/Winnipeg', NB: 'America/Moncton',
  NL: 'America/St_Johns', NS: 'America/Halifax', NT: 'America/Yellowknife', NU: 'America/Iqaluit',
  ON: 'America/Toronto', PE: 'America/Halifax', QC: 'America/Toronto', SK: 'America/Regina',
  YT: 'America/Whitehorse'
};

// Single-zone countries (or the zone covering nearly all of the churches we
// have there). Multi-zone countries (Australia, Brazil, Mexico) are handled in
// zoneForCountryWithCoords below.
const COUNTRY_ZONES = [
  [/\b(united kingdom|england|scott?land|wales|northern ireland)\b|(^|[\s,])uk\b/i, 'Europe/London'],
  [/\bireland\b/i, 'Europe/Dublin'],
  [/\bgermany\b|deutschland/i, 'Europe/Berlin'],
  [/\bfrance\b/i, 'Europe/Paris'],
  [/\bitaly\b|italia/i, 'Europe/Rome'],
  [/\bspain\b|espa[nñ]a/i, 'Europe/Madrid'],
  [/\bportugal\b/i, 'Europe/Lisbon'],
  [/\bnetherlands\b|holland|\bnederland\b/i, 'Europe/Amsterdam'],
  [/\bbelgium\b|belgi[eë]/i, 'Europe/Brussels'],
  [/\bluxembourg\b/i, 'Europe/Luxembourg'],
  [/\bswitzerland\b/i, 'Europe/Zurich'],
  [/\baustria\b|[öo]sterreich/i, 'Europe/Vienna'],
  [/\bsweden\b/i, 'Europe/Stockholm'],
  [/\bnorway\b/i, 'Europe/Oslo'],
  [/\bdenmark\b/i, 'Europe/Copenhagen'],
  [/\bfinland\b|suomi/i, 'Europe/Helsinki'],
  [/\bpoland\b/i, 'Europe/Warsaw'],
  [/\bczech\b/i, 'Europe/Prague'],
  [/\bslovakia\b/i, 'Europe/Bratislava'],
  [/\bhungary\b|magyarorsz/i, 'Europe/Budapest'],
  [/\bromania\b/i, 'Europe/Bucharest'],
  [/\bbulgaria\b/i, 'Europe/Sofia'],
  [/\bgreece\b/i, 'Europe/Athens'],
  [/\bcyprus\b/i, 'Asia/Nicosia'],
  [/\bukraine\b/i, 'Europe/Kiev'],
  [/\bcroatia\b/i, 'Europe/Zagreb'],
  [/\bserbia\b/i, 'Europe/Belgrade'],
  [/\bturkey\b|t[üu]rkiye/i, 'Europe/Istanbul'],
  [/\bisrael\b/i, 'Asia/Jerusalem'],
  [/\blebanon\b/i, 'Asia/Beirut'],
  [/\bjordan\b/i, 'Asia/Amman'],
  [/\bjapan\b|\bprefecture\b|\b(okinawa|saitama)\b/i, 'Asia/Tokyo'],
  [/\bkorea\b/i, 'Asia/Seoul'],
  [/\bphilippines\b/i, 'Asia/Manila'],
  [/\bcambodia\b/i, 'Asia/Phnom_Penh'],
  [/\bthailand\b/i, 'Asia/Bangkok'],
  [/\bvietnam\b/i, 'Asia/Ho_Chi_Minh'],
  [/\bmalaysia\b/i, 'Asia/Kuala_Lumpur'],
  [/\bsingapore\b/i, 'Asia/Singapore'],
  [/\btaiwan\b/i, 'Asia/Taipei'],
  [/\bhong kong\b/i, 'Asia/Hong_Kong'],
  [/\bchina\b/i, 'Asia/Shanghai'],
  [/\bindia\b/i, 'Asia/Kolkata'],
  [/\bnepal\b/i, 'Asia/Kathmandu'],
  [/\bpakistan\b/i, 'Asia/Karachi'],
  [/\bbangladesh\b/i, 'Asia/Dhaka'],
  [/\bsri lanka\b/i, 'Asia/Colombo'],
  [/\bindonesia\b/i, 'Asia/Jakarta'],
  [/\bnew zealand\b/i, 'Pacific/Auckland'],
  [/\bkenya\b/i, 'Africa/Nairobi'],
  [/\buganda\b/i, 'Africa/Kampala'],
  [/\btanzania\b/i, 'Africa/Dar_es_Salaam'],
  [/\bethiopia\b/i, 'Africa/Addis_Ababa'],
  [/\brwanda\b/i, 'Africa/Kigali'],
  [/\bburundi\b/i, 'Africa/Bujumbura'],
  [/\bzambia\b/i, 'Africa/Lusaka'],
  [/\bzimbabwe\b/i, 'Africa/Harare'],
  [/\bmalawi\b/i, 'Africa/Blantyre'],
  [/\bmozambique\b/i, 'Africa/Maputo'],
  [/\bsouth africa\b/i, 'Africa/Johannesburg'],
  [/\bghana\b/i, 'Africa/Accra'],
  [/\bnigeria\b/i, 'Africa/Lagos'],
  [/\bliberia\b/i, 'Africa/Monrovia'],
  [/\bsierra leone\b/i, 'Africa/Freetown'],
  [/\bcameroon\b/i, 'Africa/Douala'],
  [/\begypt\b/i, 'Africa/Cairo'],
  [/\bmorocco\b/i, 'Africa/Casablanca'],
  [/\bcosta rica\b/i, 'America/Costa_Rica'],
  [/\bhonduras\b/i, 'America/Tegucigalpa'],
  [/\bbelize\b/i, 'America/Belize'],
  [/\bel salvador\b/i, 'America/El_Salvador'],
  [/\bguatemala\b/i, 'America/Guatemala'],
  [/\bnicaragua\b/i, 'America/Managua'],
  [/\bpanam[aá]\b/i, 'America/Panama'],
  [/\bcolombia\b/i, 'America/Bogota'],
  [/\becuador\b/i, 'America/Guayaquil'],
  [/\bperu\b/i, 'America/Lima'],
  [/\bbolivia\b/i, 'America/La_Paz'],
  [/\bvenezuela\b/i, 'America/Caracas'],
  [/\bchile\b/i, 'America/Santiago'],
  [/\bargentina\b/i, 'America/Argentina/Buenos_Aires'],
  [/\bparaguay\b/i, 'America/Asuncion'],
  [/\buruguay\b/i, 'America/Montevideo'],
  [/\bdominican republic\b/i, 'America/Santo_Domingo'],
  [/\bhaiti\b/i, 'America/Port-au-Prince'],
  [/\bjamaica\b/i, 'America/Jamaica'],
  [/\bcuba\b/i, 'America/Havana'],
  [/\bbahamas\b/i, 'America/Nassau']
];

function usStateFromText(raw) {
  const valid = US_STATE_ZONE;
  const mStrict = raw.match(/(?:^|[\s,])([A-Za-z]{2})\.?,?\s+\d{5}(?:-\d{4})?\??\s*$/);
  if (mStrict && valid[mStrict[1].toUpperCase()]) return mStrict[1].toUpperCase();
  const mZip = raw.match(/(?:^|[\s,])([A-Za-z]{2})\.?,?\s+\d{4,6}(?:-\d{4})?\??(?:,?\s*(?:usa|u\.s\.a\.?|united states))?\s*$/i);
  if (mZip && valid[mZip[1].toUpperCase()]) return mZip[1].toUpperCase();
  const mEnd = raw.match(/,\s*([A-Za-z]{2})\.?(?:,?\s*(?:usa|u\.s\.a\.?|united states))?\s*$/i);
  if (mEnd && valid[mEnd[1].toUpperCase()]) return mEnd[1].toUpperCase();
  if (/\bC\.A\.?\s+\d{5}/.test(raw)) return 'CA';
  return '';
}

function canadaProvinceFromText(raw) {
  const m = raw.match(/(?:^|[\s,])([A-Za-z]{2})\.?,?\s+[A-Za-z]\d[A-Za-z]\s?\d?[A-Za-z]?\d*\s*$/);
  if (m && CA_PROVINCE_ZONE[m[1].toUpperCase()]) return m[1].toUpperCase();
  // Province code followed by a postal code that isn't last ("Airdrie, AB
  // T4B 4H7, Canada"), or a bare province code next to the word Canada
  // ("Sidney, BC, Canada").
  const hasPostal = /[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d/.test(raw);
  if (hasPostal || /\bcanada\b/i.test(raw)) {
    const m2 = raw.match(/(?:^|[\s,])(AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)\b(?=[\s,.]|$)/);
    if (m2) return m2[1];
  }
  const names = [
    [/british columbia/i, 'BC'], [/alberta/i, 'AB'], [/saskatchewan/i, 'SK'], [/manitoba/i, 'MB'],
    [/ontario/i, 'ON'], [/qu[eé]bec/i, 'QC'], [/nova scotia/i, 'NS'], [/new brunswick/i, 'NB'],
    [/newfoundland/i, 'NL'], [/prince edward island/i, 'PE']
  ];
  for (const [re, code] of names) { if (re.test(raw)) return code; }
  return '';
}

// Splits inside a single US state, by coordinates. Only the handful of states
// that actually straddle a time-zone line need this; boundaries are approximate
// (county lines are ragged) but accurate for essentially every town.
function refineUsZone(state, lat, lng) {
  if (lat == null || lng == null || isNaN(lat) || isNaN(lng)) return US_STATE_ZONE[state];
  switch (state) {
    case 'TX': return lng < -104.9 ? 'America/Denver' : 'America/Chicago';
    case 'KS': return lng < -101.5 ? 'America/Denver' : 'America/Chicago';
    case 'NE': return lng < -101.0 ? 'America/Denver' : 'America/Chicago';
    case 'SD': return lng < -100.4 ? 'America/Denver' : 'America/Chicago';
    case 'ND': return (lng < -101.0 && lat < 47.7) ? 'America/Denver' : 'America/Chicago';
    case 'FL': return lng < -85.0 ? 'America/Chicago' : 'America/New_York';
    case 'IN':
      if ((lat > 41.3 && lng < -86.6) || (lat < 38.6 && lng < -86.7)) return 'America/Chicago';
      return 'America/New_York';
    case 'KY': return lng < -86.0 ? 'America/Chicago' : 'America/New_York';
    case 'TN': return (lng > -85.05 || (lat < 35.15 && lng > -85.4)) ? 'America/New_York' : 'America/Chicago';
    case 'MI': return (lat > 45.0 && lng < -87.55) ? 'America/Chicago' : 'America/New_York';
    case 'OR': return (lng > -117.3 && lat < 44.4) ? 'America/Denver' : 'America/Los_Angeles';
    case 'ID': return lat > 45.55 ? 'America/Los_Angeles' : 'America/Denver';
    case 'NV': return (lng > -114.3 && lat > 40.5) ? 'America/Denver' : 'America/Los_Angeles';
    default: return US_STATE_ZONE[state];
  }
}

function mexicoZone(raw, lat, lng) {
  if (/\b(baja california sur|b\.\s?c\.\s?s\.?|la paz|los cabos|cabo san lucas|san jos[eé] del cabo)\b/i.test(raw)) return 'America/Mazatlan';
  if (/\b(sonora|son\.|hermosillo|caborca|nogales|san luis r[ií]o colorado|guaymas)\b/i.test(raw)) return 'America/Hermosillo';
  if (/\b(b\.\s?c\.(?:c\.p\.)?|bcn|baja california|tijuana|mexicali|tecate|rosarito|ensenada|san felipe|san quint[ií]n|los algodones|vizcaino|primo tapia)\b/i.test(raw)) return 'America/Tijuana';
  if (/\b(ju[aá]rez)\b/i.test(raw)) return 'America/Ciudad_Juarez';
  if (/\b(quintana roo|canc[uú]n|playa del carmen|tulum|chetumal|cozumel)\b/i.test(raw)) return 'America/Cancun';
  return 'America/Mexico_City';
}

function australiaZone(lat, lng) {
  if (lat == null || lng == null || isNaN(lat) || isNaN(lng)) return 'Australia/Sydney';
  if (lng < 129) return 'Australia/Perth';
  if (lat > -26 && lng < 138) return 'Australia/Darwin';
  if (lng < 141 && lat < -26) return 'Australia/Adelaide';
  if (lat > -29 && lng >= 138) return 'Australia/Brisbane';
  return 'Australia/Sydney';
}

function brazilZone(lat, lng) {
  if (lng != null && !isNaN(lng) && lng < -60) return 'America/Manaus';
  return 'America/Sao_Paulo';
}

// Whole-hour, no-DST fallback straight from longitude. Only used when nothing
// in the address identifies the country; flagged as a guess by the caller.
function zoneFromLongitude(lng) {
  const hours = Math.max(-12, Math.min(12, Math.round(lng / 15)));
  if (hours === 0) return 'Etc/GMT';
  return 'Etc/GMT' + (hours > 0 ? '-' : '+') + Math.abs(hours);
}

// Returns { zone, guess } for a church record ({ citystatezip, lat, lng }).
// guess is true only when the zone came from the longitude fallback.
function rawChurchTimeZoneInfo(church) {
  const raw = String((church && church.citystatezip) || '').replace(/\s+/g, ' ').trim();
  const lat = church && church.lat != null && church.lat !== '' ? Number(church.lat) : null;
  const lng = church && church.lng != null && church.lng !== '' ? Number(church.lng) : null;
  const hasUsa = /\b(usa|u\.s\.a\.?|united states)\b/i.test(raw);

  const state = usStateFromText(raw);
  if (state) return { zone: refineUsZone(state, lat, lng), guess: false };

  if (!hasUsa) {
    if (/\bcanada\b/i.test(raw) || canadaProvinceFromText(raw)) {
      const prov = canadaProvinceFromText(raw);
      if (prov === 'ON' && lng != null && lng < -90.0) return { zone: 'America/Winnipeg', guess: false };
      if (prov) return { zone: CA_PROVINCE_ZONE[prov], guess: false };
      if (lng != null) return { zone: lng < -110 ? 'America/Vancouver' : (lng < -95 ? 'America/Winnipeg' : 'America/Toronto'), guess: true };
    }
    if (/\bm[eé]xico\b/i.test(raw) || /\b(b\.\s?c\.(?:c\.p\.)?|bcn|baja california|sonora|son\.|tijuana|mexicali|tecate|rosarito|ensenada|san felipe|caborca|san quint[ií]n|san luis r[ií]o colorado|los algodones|vizcaino|primo tapia)\b/i.test(raw)) {
      return { zone: mexicoZone(raw, lat, lng), guess: false };
    }
    if (/\baustralia\b/i.test(raw)) return { zone: australiaZone(lat, lng), guess: false };
    if (/\bbrazil\b|\bbrasil\b/i.test(raw)) return { zone: brazilZone(lat, lng), guess: false };
    for (const [re, zone] of COUNTRY_ZONES) {
      if (re.test(raw)) return { zone: zone, guess: false };
    }
    // UK postcode shape with no country word ("BD10 8SA").
    if (/(?:^|[\s,])[A-Za-z]{1,2}\d[A-Za-z\d]?\s?\d[A-Za-z]{2}\s*$/.test(raw)) return { zone: 'Europe/London', guess: false };
    // Mexican states written as abbreviations ("Mor.") with a 5-digit postcode.
    if (/\b\d{5}\b.*\b(mor|jal|gto|qro|pue|ver|oax|chis|yuc|nl|cdmx|edomex|mich|gro|sin|dgo|zac|ags|slp|tamps|coah|tab|camp|col|nay|hgo|tlax)\b\.?/i.test(raw)) {
      return { zone: 'America/Mexico_City', guess: true };
    }
  }
  // Nothing in the address names the country - fall back on coordinates, with
  // two boxes for places that observe daylight saving (central Europe, Israel)
  // so those don't land on a no-DST whole-hour guess.
  if (lat != null && lng != null && !isNaN(lat) && !isNaN(lng)) {
    if (lat > 29 && lat < 34 && lng > 34 && lng < 36.5) return { zone: 'Asia/Jerusalem', guess: true };
    if (lat > 35 && lat < 70 && lng >= -1 && lng < 24) return { zone: 'Europe/Berlin', guess: true };
  }
  if (lng != null && !isNaN(lng)) return { zone: zoneFromLongitude(lng), guess: true };
  return { zone: null, guess: true };
}

function isValidZone(zone) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch (e) { return false; }
}

// Same as above, but never hands back a zone name the runtime doesn't know
// (an unknown name would make Intl throw and take the whole cron cycle down).
export function churchTimeZoneInfo(church) {
  const info = rawChurchTimeZoneInfo(church);
  if (info.zone && !isValidZone(info.zone)) {
    const lng = church && church.lng != null && church.lng !== '' ? Number(church.lng) : NaN;
    return { zone: isNaN(lng) ? null : zoneFromLongitude(lng), guess: true };
  }
  return info;
}

export function churchTimeZone(church) {
  return churchTimeZoneInfo(church).zone;
}

// ---------------------------------------------------------------------------
// Local-time helpers (all built on Intl, which Workers and Node both support)
// ---------------------------------------------------------------------------

const fmtCache = {};
function formatterFor(tz) {
  if (!fmtCache[tz]) {
    fmtCache[tz] = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', weekday: 'short'
    });
  }
  return fmtCache[tz];
}

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Wall-clock parts of an instant in a time zone. weekday: 0 = Sunday.
export function localParts(ms, tz) {
  const o = {};
  formatterFor(tz).formatToParts(new Date(ms)).forEach(function(p) { o[p.type] = p.value; });
  return {
    y: Number(o.year), m: Number(o.month), d: Number(o.day),
    h: Number(o.hour) % 24, min: Number(o.minute),
    weekday: WEEKDAY_INDEX[o.weekday]
  };
}

// The instant (ms since epoch) at which the wall clock in `tz` reads
// y-m-d h:min. Iterates because the offset itself depends on the instant
// (daylight saving).
export function wallToUtcMs(y, m, d, h, min, tz) {
  const target = Date.UTC(y, m - 1, d, h, min);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess, tz);
    const rendered = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
    const diff = rendered - target;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

const DAY_MS = 86400000;
function dayNumber(y, m, d) { return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS); }
function fromDayNumber(n) {
  const dt = new Date(n * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}
function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

// Which occurrence of its weekday a date is within its month: 1..5, and
// whether it is the last one ("last Saturday").
function weekdayOrdinal(y, m, d) {
  return { nth: Math.ceil(d / 7), isLast: d + 7 > daysInMonth(y, m) };
}

// Date of the nth (1..5) or last ('last') given weekday in a month, or null
// if that month doesn't have one (e.g. a 5th Saturday).
function nthWeekdayOfMonth(y, m, weekday, nth) {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const firstHit = 1 + ((weekday - first + 7) % 7);
  if (nth === 'last') {
    let d = firstHit;
    while (d + 7 <= daysInMonth(y, m)) d += 7;
    return d;
  }
  const d = firstHit + (nth - 1) * 7;
  return d <= daysInMonth(y, m) ? d : null;
}

export function snapToQuarterHour(minuteOfDay) {
  return Math.floor((minuteOfDay + PROGRAM_SNAP_EARLY_GRACE_MIN) / 15) * 15 % (24 * 60);
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

// ---- One-time memorial / celebration-of-life streams (added 2026-11-15) ----
//
// Almost every Saturday some church streams a one-time memorial service or
// celebration of life. They never repeat, so they are kept OUT of the schedule
// entirely (not recorded, rather than recorded and hidden): no stray "Seen
// once" rows, and a church's regular study is not disturbed by a one-off.
// The live check already reads each stream's title and description, so this
// costs no extra YouTube requests.
//
// Matching is on the title plus only the START of the description
// (PROGRAM_MEMORIAL_DESC_CHARS). YouTube descriptions often carry weekly
// announcements ("Memorial service for Bob next Saturday at 2pm") on an ordinary
// stream; scanning the whole text could make a regular program vanish. A real
// memorial stream says what it is at the top. "Memorial Day" does not match.
export const PROGRAM_MEMORIAL_DESC_CHARS = 300;
const PROGRAM_MEMORIAL_RE = /\b(memorial\s+services?|celebration\s+of\s+(the\s+)?life|celebrating\s+the\s+life\s+of|life\s+celebration|funerals?|home\s?going|in\s+loving\s+memory|graveside)\b/i;

export function isMemorialStream(title, description) {
  const text = String(title || '') + ' \n ' + String(description || '').slice(0, PROGRAM_MEMORIAL_DESC_CHARS);
  // Hyphens/underscores/dots between words ("Celebration-of-Life") count as spaces.
  return PROGRAM_MEMORIAL_RE.test(text.replace(/[-_.\u2013\u2014]+/g, ' '));
}

export function emptyProgramStore(nowMs) {
  return { since: new Date(nowMs).toISOString(), sessions: {}, memorial: {}, diag: { noStartDate: 0, skippedSunWed: 0, skippedLongRunning: 0, noTimeZone: 0, lastCycleAt: null } };
}

// Folds this cycle's live entries into the store. `liveEntries` is the same
// liveOnly array the Live Now list is built from; `churchesById` maps church id
// to its record (for the time zone). Returns true if anything changed (so the
// caller can skip a pointless KV write).
//
// A session is identified by church + the broadcast's own start timestamp - NOT
// by video ID, because channels that reuse one persistent stream/video ID
// across services would otherwise collapse every week into one session. And the
// recorded start is YouTube's, not "when the cron noticed it", so a stream we
// first saw 20 minutes in is still logged at its real start.
export function recordProgramSessions(store, liveEntries, churchesById, nowMs) {
  if (!store.sessions) store.sessions = {};
  if (!store.diag) store.diag = { noStartDate: 0, skippedSunWed: 0, skippedLongRunning: 0, noTimeZone: 0, lastCycleAt: null };
  let changed = false;
  const nowIso = new Date(nowMs).toISOString();
  // store.memorial: distinct memorial / celebration-of-life streams kept out of
  // the schedule ("<churchId>|<startISO>" -> start ISO), so the panel can show
  // how many were skipped. Pruned with the same retention as sessions.
  if (!store.memorial) store.memorial = {};
  // Streams recorded earlier (before this rule, or before their description
  // said what they were) are removed by title.
  Object.keys(store.sessions).forEach(function(k) {
    if (isMemorialStream(store.sessions[k].t, '')) {
      if (!store.memorial[k]) store.memorial[k] = store.sessions[k].s;
      delete store.sessions[k];
      changed = true;
    }
  });

  (liveEntries || []).forEach(function(e) {
    if (!e || !e.isLive) return;
    if (!e.startDate) {
      // Diagnostics below count SIGHTINGS (once per cron cycle a stream is
      // seen), not distinct streams, and never trigger a KV write on their
      // own - they just ride along with the next real change.
      store.diag.noStartDate++;
      return;
    }
    const startMs = Date.parse(e.startDate);
    if (isNaN(startMs) || startMs > nowMs + 5 * 60 * 1000) return;

    const startIso = new Date(startMs).toISOString();
    const key = e.churchId + '|' + startIso;
    const existing = store.sessions[key];
    const seenAtMs = e.lastCheckedAt ? Date.parse(e.lastCheckedAt) : nowMs;
    const seenIso = new Date(isNaN(seenAtMs) ? nowMs : Math.min(seenAtMs, nowMs)).toISOString();

    if (existing) {
      // A description that only became clear after the stream was first seen.
      if (isMemorialStream(e.title, e.description)) {
        delete store.sessions[key];
        if (!store.memorial[key]) store.memorial[key] = startIso;
        changed = true;
        return;
      }
      if (seenIso > existing.l) { existing.l = seenIso; changed = true; }
      if (e.title && e.title !== existing.t) { existing.t = e.title; changed = true; }
      return;
    }

    if (nowMs - startMs > PROGRAM_MAX_AGE_AT_FIRST_SIGHT_MS) {
      store.diag.skippedLongRunning++;
      return;
    }
    const church = churchesById[e.churchId];
    const info = church ? churchTimeZoneInfo(church) : { zone: null, guess: true };
    if (!info.zone) {
      store.diag.noTimeZone++;
      return;
    }
    const lp = localParts(startMs, info.zone);
    if (isSkippedLocalStart(lp)) {
      store.diag.skippedSunWed++; // counts Sundays and Wednesday evenings
      return;
    }
    if (isMemorialStream(e.title, e.description)) {
      if (!store.memorial[key]) { store.memorial[key] = startIso; changed = true; }
      return;
    }
    store.sessions[key] = {
      c: e.churchId,
      s: startIso,
      t: e.title || '',
      v: e.videoId || '',
      z: info.zone,
      g: info.guess ? 1 : 0,
      f: nowIso,
      l: seenIso
    };
    changed = true;
  });

  // Trim anything past retention.
  const cutoff = new Date(nowMs - PROGRAM_SESSION_RETENTION_MS).toISOString();
  Object.keys(store.sessions).forEach(function(k) {
    if (store.sessions[k].s < cutoff) { delete store.sessions[k]; changed = true; }
  });

  Object.keys(store.memorial).forEach(function(k) {
    if (store.memorial[k] < cutoff) { delete store.memorial[k]; changed = true; }
  });

  store.diag.lastCycleAt = nowIso;
  return changed;
}

// ---------------------------------------------------------------------------
// Schedule builder
// ---------------------------------------------------------------------------

function median(nums) {
  const a = nums.slice().sort(function(x, y) { return x - y; });
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// Works out how a program repeats from the church-local DATES it was seen on.
// `occ` is a list of { day, nth, isLast } sorted by day, one per distinct date.
function classifyPattern(occ) {
  if (occ.length < 2) return { type: 'unknown' };
  const gaps = [];
  for (let i = 1; i < occ.length; i++) gaps.push(occ[i].day - occ[i - 1].day);
  const med = median(gaps);

  if (med >= 21) {
    // Monthly programs land on the same "nth weekday" each time (first
    // Saturday, third Thursday...) rather than a fixed number of days apart.
    if (gaps.every(function(g) { return g >= 25; })) {
      const nth0 = occ[0].nth;
      if (occ.every(function(o) { return o.nth === nth0; })) return { type: 'monthly', nth: nth0 };
      if (occ.every(function(o) { return o.isLast; })) return { type: 'monthly', nth: 'last' };
    }
    return { type: 'occasional' };
  }
  if (occ.length === 2) {
    if (gaps[0] <= 8) return { type: 'weekly' };
    // Two sightings 2 weeks apart is either "weekly with a missed week" or
    // "every other week" - not enough yet to say.
    return { type: 'unknown' };
  }
  if (med <= 10) return { type: 'weekly' };
  if (med >= 11 && med <= 17) return { type: 'biweekly' };
  return { type: 'occasional' };
}

function ordinalWord(n) { return n === 'last' ? 'last' : ['', '1st', '2nd', '3rd', '4th', '5th'][n]; }
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function patternLabel(p, weekday) {
  switch (p.type) {
    case 'weekly': return 'Weekly';
    case 'biweekly': return 'Every other week';
    case 'monthly': { const w = ordinalWord(p.nth) + ' ' + WEEKDAY_NAMES[weekday] + ' of the month'; return w.charAt(0).toUpperCase() + w.slice(1); }
    case 'occasional': return 'Occasional';
    default: return 'Seen once, pattern unknown';
  }
}

// The next real occurrence (UTC ms) of a program, counting from slightly in the
// past so a program that started an hour ago still shows as "today".
function nextOccurrenceMs(prog, nowMs) {
  const tz = prog.tz;
  const cutoff = nowMs - 4 * 60 * 60 * 1000;
  const h = Math.floor(prog.slotMin / 60);
  const mi = prog.slotMin % 60;
  const nowLocal = localParts(nowMs, tz);

  if (prog.pattern.type === 'monthly') {
    for (let i = 0; i < 15; i++) {
      const idx = (nowLocal.y * 12 + (nowLocal.m - 1)) + i;
      const y = Math.floor(idx / 12);
      const m = (idx % 12) + 1;
      const d = nthWeekdayOfMonth(y, m, prog.weekday, prog.pattern.nth);
      if (d == null) continue;
      const ms = wallToUtcMs(y, m, d, h, mi, tz);
      if (ms >= cutoff) return ms;
    }
    return null;
  }

  if (prog.pattern.type === 'biweekly') {
    let day = prog.lastDay;
    for (let i = 0; i < 40; i++) {
      const dt = fromDayNumber(day);
      const ms = wallToUtcMs(dt.y, dt.m, dt.d, h, mi, tz);
      if (ms >= cutoff) return ms;
      day += 14;
    }
    return null;
  }

  // weekly / unknown / occasional: the next date with the right weekday.
  const todayNum = dayNumber(nowLocal.y, nowLocal.m, nowLocal.d);
  for (let k = 0; k <= 8; k++) {
    const dt = fromDayNumber(todayNum + k);
    const wd = (nowLocal.weekday + k) % 7;
    if (wd !== prog.weekday) continue;
    const ms = wallToUtcMs(dt.y, dt.m, dt.d, h, mi, tz);
    if (ms >= cutoff) return ms;
  }
  return null;
}

export function programOverrideKey(churchId, weekday, slotMin) {
  return churchId + '|' + weekday + '|' + slotMin;
}

// A saved override is keyed by church + weekday + the quarter-hour slot the
// program had when it was edited. A program's slot can shift a little later
// (a late start, or its average moving across a rounding boundary as more
// weeks come in), so an override also follows a program of the same church
// and weekday whose slot is within this many minutes of the original slot.
export const PROGRAM_OVERRIDE_MATCH_MIN = 30;

// Attaches overrides to programs. Exact key matches win first. Each leftover
// override then goes to the nearest still-unclaimed program for that church
// and weekday within PROGRAM_OVERRIDE_MATCH_MIN minutes, one override per
// program and one program per override, so two separate programs the same
// evening never share an edit. Sets hidden, titleOverride, title and
// overrideSlotMin (the slot of the override record that matched, which the
// admin panel sends back when saving so the same record is updated).
function applyProgramOverrides(programs, overrides) {
  const claimedProgs = {};
  const claimedKeys = {};

  function attach(prog, key) {
    const ov = overrides[key] || {};
    prog.hidden = !!ov.hidden;
    prog.titleOverride = ov.title || '';
    // Admin-set service language(s) for this program, e.g. ["es"]. Empty
    // means "work it out from the church's tags and the recorded titles".
    prog.languagesOverride = Array.isArray(ov.languages) ? ov.languages.slice() : [];
    if (ov.title) prog.title = ov.title;
    prog.overrideSlotMin = Number(key.split('|')[2]);
    claimedProgs[prog.key] = true;
    claimedKeys[key] = true;
  }

  programs.forEach(function(prog) {
    if (overrides[prog.key]) attach(prog, prog.key);
  });

  const pairs = [];
  Object.keys(overrides).forEach(function(key) {
    if (claimedKeys[key]) return;
    const parts = key.split('|');
    const slot = Number(parts[2]);
    if (parts.length !== 3 || isNaN(slot)) return;
    programs.forEach(function(prog) {
      if (claimedProgs[prog.key]) return;
      if (String(prog.churchId) !== parts[0] || String(prog.weekday) !== parts[1]) return;
      const dist = Math.abs(prog.slotMin - slot);
      if (dist <= PROGRAM_OVERRIDE_MATCH_MIN) pairs.push({ key: key, prog: prog, dist: dist });
    });
  });
  pairs.sort(function(a, b) { return a.dist - b.dist || (a.key < b.key ? -1 : 1); });
  pairs.forEach(function(pr) {
    if (claimedKeys[pr.key] || claimedProgs[pr.prog.key]) return;
    attach(pr.prog, pr.key);
  });
}

// Builds the full list of programs (hidden ones included, flagged) from the
// recorded sessions. churchesById supplies current names; overrides is the
// admin's hide/rename map ({ key: { hidden, title } }).
export function buildProgramSchedule(store, churchesById, overrides, nowMs) {
  overrides = overrides || {};
  const sessions = Object.keys((store && store.sessions) || {}).map(function(k) { return store.sessions[k]; });

  // church + church-local weekday -> sessions
  const groups = {};
  sessions.forEach(function(s) {
    const startMs = Date.parse(s.s);
    if (isNaN(startMs)) return;
    const endMs = Date.parse(s.l);
    if (!isNaN(endMs) && endMs - startMs > PROGRAM_MAX_SESSION_MS) return; // 24/7 loop, conference
    if (isMemorialStream(s.t, '')) return; // one-time memorial / celebration of life
    const lp = localParts(startMs, s.z);
    if (isSkippedLocalStart(lp)) return;
    const rec = {
      title: s.t || '',
      startMs: startMs,
      minute: lp.h * 60 + lp.min,
      day: dayNumber(lp.y, lp.m, lp.d),
      ord: weekdayOrdinal(lp.y, lp.m, lp.d),
      weekday: lp.weekday,
      tz: s.z,
      guess: !!s.g
    };
    const gk = s.c + '|' + lp.weekday;
    (groups[gk] = groups[gk] || { churchId: s.c, weekday: lp.weekday, items: [] }).items.push(rec);
  });

  const programs = [];
  Object.keys(groups).forEach(function(gk) {
    const g = groups[gk];
    g.items.sort(function(a, b) { return a.minute - b.minute; });
    // Cluster by start time within the same weekday.
    const clusters = [];
    g.items.forEach(function(it) {
      const last = clusters[clusters.length - 1];
      if (last && it.minute - last[last.length - 1].minute <= PROGRAM_CLUSTER_GAP_MIN) last.push(it);
      else clusters.push([it]);
    });

    clusters.forEach(function(items) {
      // One occurrence per local date (earliest start that day).
      const byDay = {};
      items.forEach(function(it) {
        if (!byDay[it.day] || it.startMs < byDay[it.day].startMs) byDay[it.day] = it;
      });
      const occ = Object.keys(byDay).map(function(k) { return byDay[k]; }).sort(function(a, b) { return a.day - b.day; });
      const pattern = classifyPattern(occ.map(function(o) { return { day: o.day, nth: o.ord.nth, isLast: o.ord.isLast }; }));
      const medianMin = Math.round(median(occ.map(function(o) { return o.minute; })));
      const slotMin = snapToQuarterHour(medianMin);
      const first = occ[0];
      const latest = occ[occ.length - 1];
      const n = occ.length;

      // How steady is it? Weekly programs must show up in most of the weeks
      // between first and latest sighting; biweekly/monthly just need 3+.
      let status = 'new';
      if (n >= 2) status = 'emerging';
      if (n >= 3) {
        if (pattern.type === 'weekly') {
          const spanWeeks = (latest.day - first.day) / 7 + 1;
          if (n / spanWeeks >= 0.6) status = 'steady';
        } else if (pattern.type === 'biweekly' || pattern.type === 'monthly') {
          status = 'steady';
        }
      }

      const lapseDays = LAPSE_DAYS[pattern.type] || LAPSE_DAYS.other;
      const daysSinceLast = (nowMs - latest.startMs) / DAY_MS;
      const lapsed = n >= 2 && daysSinceLast > lapseDays;

      const titles = [];
      occ.slice().reverse().forEach(function(o) {
        if (o.title && titles.indexOf(o.title) === -1 && titles.length < 3) titles.push(o.title);
      });

      const church = churchesById[g.churchId];
      const prog = {
        key: programOverrideKey(g.churchId, g.weekday, slotMin),
        churchId: g.churchId,
        churchName: church ? church.name : ('Church #' + g.churchId),
        weekday: g.weekday,
        tz: first.tz,
        tzGuess: occ.some(function(o) { return o.guess; }),
        slotMin: slotMin,
        medianMin: medianMin,
        occurrences: n,
        pattern: pattern,
        patternLabel: patternLabel(pattern, g.weekday),
        status: status,
        lapsed: lapsed,
        firstSeen: new Date(first.startMs).toISOString(),
        lastSeen: new Date(latest.startMs).toISOString(),
        lastDay: latest.day,
        lastTitle: latest.title,
        titles: titles,
        // Recorded title of each occurrence, newest first (up to 12). The
        // page uses these to work out which language this program is in
        // (the same title-wording check the Live Now list uses).
        occTitles: occ.slice().reverse().slice(0, 12).map(function(o) { return o.title || ''; })
      };
      // Hide/title overrides are applied after every program exists (see
      // applyProgramOverrides below) so a saved edit can follow a program
      // whose quarter-hour slot has drifted a little.
      prog.hidden = false;
      prog.titleOverride = '';
      prog.languagesOverride = [];
      prog.overrideSlotMin = null;
      prog.title = latest.title;
      const nextMs = nextOccurrenceMs(prog, nowMs);
      prog.nextStartUtc = nextMs == null ? null : new Date(nextMs).toISOString();
      delete prog.lastDay;
      programs.push(prog);
    });
  });

  applyProgramOverrides(programs, overrides);

  programs.sort(function(a, b) {
    if (a.weekday !== b.weekday) return a.weekday - b.weekday;
    if (a.slotMin !== b.slotMin) return a.slotMin - b.slotMin;
    return String(a.churchName).localeCompare(String(b.churchName));
  });
  return programs;
}

// ---------------------------------------------------------------------------
// Live-check "watch list" - which churches deserve an extra live check right
// now, so a program that is about to start (or just started) shows its LIVE
// NOW pill within a few minutes instead of waiting for its church's turn in the
// rotating batches (a full round of batches takes up to ~34 minutes).
//
// A church is on the list when ALL of these are true:
//   - it has a steady or building program (never "new" - one sighting is too
//     little to bet extra checks on), not hidden by the admin, not lapsed;
//   - that program's next start (nextStartUtc, which already knows about
//     biweekly and monthly programs, so off-weeks cost nothing) is within the
//     window: WATCH_LIST_LEAD_MIN minutes before it to WATCH_LIST_TAIL_MIN
//     minutes after it;
//   - the church is a normal live-check candidate;
//   - the church does not already show as live (a church that is live needs
//     no help being noticed).
// If more churches qualify than the cap, steady beats building, then whichever
// is closest to its start time wins (the most likely to be going live right
// now). A church with two programs in the window counts once.
// Pure function - src/index.js owns reading KV and doing the actual checks.
export const WATCH_LIST_LEAD_MIN = 5;
export const WATCH_LIST_TAIL_MIN = 30;
export const WATCH_LIST_MAX = 12;

export function selectWatchList(programs, nowMs, opts) {
  opts = opts || {};
  const leadMs = (opts.leadMin != null ? opts.leadMin : WATCH_LIST_LEAD_MIN) * 60000;
  const tailMs = (opts.tailMin != null ? opts.tailMin : WATCH_LIST_TAIL_MIN) * 60000;
  const max = opts.max != null ? opts.max : WATCH_LIST_MAX;
  const eligible = opts.eligibleChurchIds || null; // { id: true }; null = everyone
  const live = opts.liveChurchIds || {};

  const bestByChurch = {};
  (programs || []).forEach(function(p) {
    if (!p || (p.status !== 'steady' && p.status !== 'emerging')) return;
    if (p.hidden || p.lapsed || !p.nextStartUtc) return;
    if (eligible && !eligible[p.churchId]) return;
    if (live[p.churchId]) return;
    const startMs = Date.parse(p.nextStartUtc);
    if (isNaN(startMs)) return;
    const offsetMs = nowMs - startMs; // negative = not started yet
    if (offsetMs < -leadMs || offsetMs > tailMs) return;
    const entry = {
      churchId: p.churchId,
      churchName: p.churchName,
      programKey: p.key,
      status: p.status,
      startMs: startMs,
      offsetMin: Math.round(offsetMs / 60000)
    };
    const prev = bestByChurch[p.churchId];
    if (!prev || watchRank(entry) < watchRank(prev)) bestByChurch[p.churchId] = entry;
  });

  const due = Object.keys(bestByChurch).map(function(k) { return bestByChurch[k]; });
  due.sort(function(a, b) {
    const ra = watchRank(a), rb = watchRank(b);
    if (ra !== rb) return ra - rb;
    return a.churchId < b.churchId ? -1 : (a.churchId > b.churchId ? 1 : 0);
  });
  const selected = due.slice(0, Math.max(0, max));
  return { selected: selected, dueCount: due.length, overCap: due.length - selected.length };
}

// Lower sorts first: steady before building, then closest to its start time.
function watchRank(e) {
  return (e.status === 'steady' ? 0 : 1) * 1e6 + Math.abs(e.offsetMin);
}

// ---------------------------------------------------------------------------
// Public (visitor) view of the schedule. Takes the full builder output and
// returns ONLY what a visitor's page needs, for programs that are fit to show:
//   - steady or building (a "new" program has been seen once - admin only);
//   - not hidden by the admin, not lapsed, and with a known next start;
//   - the church still exists and is still live-checked (same rule the live
//     checks use: livestreamsEnabled and a YouTube address).
// Fields: churchId (the page looks the church name up itself), nextStartUtc,
// status ('steady' | 'building'), title, pattern + patternLabel (so a
// biweekly or monthly program can say so), occTitles and languagesOverride
// (only used by the page to work out the service language, exactly as the
// admin view does). Nothing else - no sighting counts, dates or time zones.
export function selectPublicPrograms(programs, churchesById) {
  const out = [];
  (programs || []).forEach(function(p) {
    if (!p || (p.status !== 'steady' && p.status !== 'emerging')) return;
    if (p.hidden || p.lapsed || !p.nextStartUtc) return;
    const church = churchesById && churchesById[p.churchId];
    if (!church || !church.livestreamsEnabled || !church.youtubeUrl) return;
    const rec = {
      churchId: p.churchId,
      nextStartUtc: p.nextStartUtc,
      status: p.status === 'steady' ? 'steady' : 'building',
      title: String(p.title || '').trim(),
      pattern: (p.pattern && p.pattern.type) || 'unknown',
      patternLabel: p.patternLabel || '',
      occTitles: (p.occTitles || []).slice(0, 12)
    };
    if (p.languagesOverride && p.languagesOverride.length) rec.languagesOverride = p.languagesOverride.slice();
    out.push(rec);
  });
  return out;
}
