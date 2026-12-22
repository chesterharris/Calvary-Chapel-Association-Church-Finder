// Cloudflare Worker (with static assets)
//
// Handles two things:
//   1. Any request to /conferences -> scrapes calvarycca.org server-side and
//      returns clean JSON for the ticker (not subject to browser CORS rules,
//      since this runs on Cloudflare's servers, not in the visitor's browser).
//   2. Everything else -> served from the /public folder (your map's index.html
//      and any other static files) via the ASSETS binding.
//
// Edge-cached for 6 hours so we're not re-scraping calvarycca.org on every load.

import { jwtVerify, createRemoteJWKSet } from 'jose';
import { GRACEFM_SCHEDULE } from './radioSchedules/gracefm.js';
import { WJWD_SCHEDULE } from './radioSchedules/wjwd.js';
import { WHLP_SCHEDULE } from './radioSchedules/whlp.js';
import { KEWR_SCHEDULE } from './radioSchedules/kewr.js';
import { KGPS_SCHEDULE } from './radioSchedules/kgps.js';
import { GODSWAYRADIO_SCHEDULE } from './radioSchedules/godswayradio.js';
import { KKJC_SCHEDULE } from './radioSchedules/kkjc.js';
import { KFLK_SCHEDULE } from './radioSchedules/kflk.js';
import { WXMB_SCHEDULE } from './radioSchedules/wxmb.js';
import { CROSSWAY_SCHEDULE } from './radioSchedules/crossway.js';
import { WJCX_SCHEDULE } from './radioSchedules/wjcx.js';
import { KRTM_SCHEDULE } from './radioSchedules/krtm.js';
import { KWLK_SCHEDULE } from './radioSchedules/kwlk.js';
import { WDHP_SCHEDULE } from './radioSchedules/wdhp.js';
// KYYR_SCHEDULE import removed 2026-09-23 along with the station itself -
// see the comment at the end of RADIO_STATIONS. The data file
// (src/radioSchedules/kyyr.js) is untouched; re-add this import when the
// station is re-added.
// Weekly program schedule (admin-only preview) - recorder, time zones and the
// schedule builder all live in this one pure module; see
// weekly-program-schedule-notes.md.
import {
  PROGRAM_SESSIONS_KV_KEY,
  PROGRAM_OVERRIDES_KV_KEY,
  PROGRAM_SNAP_EARLY_GRACE_MIN,
  emptyProgramStore,
  recordProgramSessions,
  buildProgramSchedule,
  selectPublicPrograms,
  selectWatchList,
  WATCH_LIST_MAX,
  programOverrideKey
} from './program-schedule.js';
// Sunday / Wednesday weekly stats for the Live Now pane's Live Stream
// Activity section (pure rules + view builder; KV reads/writes stay here).
// See live-stream-detection-notes.md, "Weekly stats".
import { nextWeekdayRecords, buildWeekdayViews, pacificParts } from './weekday-stats.js';
import { planWeeklyReport } from './weekly-report.js';
import { svgToPng } from './png.js';
import {
  sanitizeUsage, usageIsEmpty, addUsage, addHealth, updateVisitRecord, buildWeekSnapshot,
  putSnapshot, weeksToBuild, weekStartOf, addDays as addIsoDays
} from './weekly-data.js';
// Tolerant reader for YouTube's "watching now" number (see that file).
import { extractConcurrentViewers } from './youtube-viewers.js';

const SOURCE_URL = 'https://calvarycca.org/conferences/';
const CACHE_SECONDS = 6 * 60 * 60; // 6 hours

// ---- Admin login (Google Sign-In) ----
//
// Flow: the browser gets a signed ID token from Google, POSTs it to
// /api/verify-admin. We verify the token's signature against Google's public
// keys (so it can't be forged), then check the email inside it against
// env.ADMIN_EMAIL (a Worker secret - never hardcoded, never logged). If it
// matches, we hand back our own short-lived signed session cookie so the
// browser doesn't have to re-run the Google flow on every request.
//
// This is deliberately NOT tied to hiding any features yet - right now it
// only lets the frontend know "yes, this visitor is the admin" so it can
// show a badge. Real feature-gating (hiding Add/Manage/Delete from non-admins)
// is a separate future step, and when that happens it should also check
// this same session server-side rather than trusting the browser.

const SESSION_COOKIE = 'cca_admin_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

function base64UrlEncode(bytes) {
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecodeToBytes(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

// Builds "<payload>.<signature>", both base64url. Payload is just
// { email, exp } - no secrets live in the cookie itself, only the signature
// proves we issued it.
async function signSession(payload, secret) {
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const payloadB64 = base64UrlEncode(payloadBytes);
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  const sigB64 = base64UrlEncode(new Uint8Array(sig));
  return payloadB64 + '.' + sigB64;
}

// Returns the parsed payload if the signature is valid and it hasn't
// expired, otherwise null. Never throws.
async function verifySession(token, secret) {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, sigB64] = token.split('.');
  try {
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlDecodeToBytes(sigB64),
      new TextEncoder().encode(payloadB64)
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecodeToBytes(payloadB64)));
    if (!payload.exp || Date.now() / 1000 > payload.exp) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  const match = header.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return match ? decodeURIComponent(match[1]) : null;
}

async function isAdminRequest(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  const payload = await verifySession(token, env.SESSION_SECRET);
  return !!(payload && payload.email && env.ADMIN_EMAIL && payload.email.toLowerCase() === env.ADMIN_EMAIL.toLowerCase());
}

async function handleVerifyAdmin(request, env) {
  const cors = { 'Content-Type': 'application/json' };
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return new Response(JSON.stringify({ isAdmin: false, error: 'Bad request body' }), { status: 400, headers: cors });
  }

  const idToken = body && body.token;
  if (!idToken) {
    return new Response(JSON.stringify({ isAdmin: false, error: 'Missing token' }), { status: 400, headers: cors });
  }

  if (!env.GOOGLE_CLIENT_ID || !env.ADMIN_EMAIL || !env.SESSION_SECRET) {
    // Misconfigured Worker - fail closed, never treat this as "admin".
    return new Response(JSON.stringify({ isAdmin: false, error: 'Server not configured' }), { status: 500, headers: cors });
  }

  let payload;
  try {
    const result = await jwtVerify(idToken, GOOGLE_JWKS, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: env.GOOGLE_CLIENT_ID
    });
    payload = result.payload;
  } catch (err) {
    // Token didn't verify (forged, expired, wrong audience, etc.) - not admin.
    return new Response(JSON.stringify({ isAdmin: false }), { status: 200, headers: cors });
  }

  const email = (payload.email || '').toLowerCase();
  const isAdmin = !!(payload.email_verified && email === env.ADMIN_EMAIL.toLowerCase());

  if (!isAdmin) {
    return new Response(JSON.stringify({ isAdmin: false }), { status: 200, headers: cors });
  }

  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const session = await signSession({ email, exp }, env.SESSION_SECRET);

  const setCookie = `${SESSION_COOKIE}=${encodeURIComponent(session)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
  return new Response(JSON.stringify({ isAdmin: true }), {
    status: 200,
    headers: { ...cors, 'Set-Cookie': setCookie }
  });
}

async function handleWhoAmI(request, env) {
  const admin = await isAdminRequest(request, env);
  return new Response(JSON.stringify({ isAdmin: admin }), {
    headers: { 'Content-Type': 'application/json' }
  });
}

function handleLogout() {
  const clearCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearCookie }
  });
}

// Bump this any time parseConferences() (or anything it depends on) changes.
// The cache key includes this version, so a fix is never masked by an old
// cached response sitting around from before the fix - it's a brand new
// cache key, not a hit against the stale one.
const CACHE_VERSION = 4;

const ENTITY_MAP = {
  '&amp;': '&', '&nbsp;': ' ', '&quot;': '"', '&#039;': "'", '&apos;': "'",
  '&#8211;': '\u2013', '&#8212;': '\u2014', '&#8216;': '\u2018', '&#8217;': '\u2019',
  '&#8220;': '\u201c', '&#8221;': '\u201d', '&#8230;': '\u2026',
  '&ndash;': '\u2013', '&mdash;': '\u2014', '&lsquo;': '\u2018', '&rsquo;': '\u2019',
  '&ldquo;': '\u201c', '&rdquo;': '\u201d', '&hellip;': '\u2026'
};

function decodeEntities(str) {
  return str.replace(/&#?\w+;/g, function(match) {
    if (ENTITY_MAP[match]) return ENTITY_MAP[match];
    const numeric = match.match(/^&#(\d+);$/);
    if (numeric) return String.fromCharCode(parseInt(numeric[1], 10));
    return match;
  });
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

// Safely decodes a raw JSON string's escape sequences (\", \\, \n, \uXXXX,
// etc.) when we've pulled that string's contents out via regex rather than
// a full JSON.parse of the surrounding (often huge, not-fully-valid-as-one-
// object) page script. Wrapping in quotes and handing it back to JSON.parse
// is a simple, correct way to reuse the platform's own escape handling
// instead of reimplementing it.
function decodeJsonString(raw) {
  try {
    return JSON.parse('"' + raw + '"');
  } catch (err) {
    return raw;
  }
}

// Fallback for checkChurchLive's startDate extraction, used only when both
// of its primary sources (itemprop="startDate" meta, liveBroadcastDetails
// JSON) come up empty. Confirmed in production (2026-09, live-but-missing-
// metadata diagnostic samples, Calvary Chapel Romoland and Calvary Chapel
// Edmonds) that on this stripped page shape, the one remaining place a
// start time survives at all is YouTube's own human-readable relative-time
// text - e.g. "Started streaming 88 minutes ago" - sitting in a
// videoSecondaryInfoRenderer's dateText field. This can only ever produce
// an APPROXIMATE ISO timestamp (rounded to whatever unit YouTube's text
// used, and accurate only as of the moment this particular fetch ran) -
// good enough for the "how long has this been live" display the Live Now
// cards want, not a substitute for a real, precise timestamp. Returns null
// for any phrase it doesn't recognize rather than guessing.
const RELATIVE_STARTED_STREAMING_UNIT_MS = {
  second: 1000,
  minute: 60 * 1000,
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000
};
function startDateFromRelativeStartedStreamingPhrase(html) {
  const match = html.match(/"dateText":\{"simpleText":"Started streaming (\d+) (second|minute|hour|day|week)s? ago"\}/);
  if (!match) return null;
  const amount = Number(match[1]);
  const unitMs = RELATIVE_STARTED_STREAMING_UNIT_MS[match[2]];
  if (isNaN(amount) || !unitMs) return null;
  return new Date(Date.now() - amount * unitMs).toISOString();
}

// Sibling fallback for the SAME dateText field the function above reads,
// for its other phrasing: once a broadcast has been live roughly a day or
// longer, YouTube swaps the relative "N units ago" text for an absolute
// calendar date instead - e.g. "Started streaming on Sep 27, 2026" -  which
// the regex above was never written to recognize, so it silently returned
// null for this phrasing and left startDate (and therefore both of
// checkChurchLive's duration-based stale-stream guards, which are gated on
// startDate/recencyAnchor being non-null) unable to run at all. Confirmed in
// production (2026-09, Calvary Chapel Casa Grande: a stream left running for
// multiple hours - well past the relative-phrase window - with only the
// automated check's own "1 watching" and no other startDate/uploadDate
// source on the page at all, so this was the only route back to a stale-
// stream duration for it).
//
// Only a calendar day, not a time of day, so the returned ISO timestamp is
// approximate to within "sometime that UTC day" rather than to the minute -
// coarser than the relative-phrase fallback above, but still enough
// precision for the hour-scale duration checks this feeds (4h soft cap, 24h
// hard ceiling): a stream that's actually reached this absolute-date
// phrasing has necessarily been live long enough that even the worst-case
// "it actually started right at the end of that UTC day" reading still puts
// it well past both thresholds. Returns null for any phrase it doesn't
// recognize (including an unparseable date) rather than guessing.
function startDateFromAbsoluteStartedStreamingPhrase(html) {
  const match = html.match(/"dateText":\{"simpleText":"Started streaming on ([A-Za-z]+ \d{1,2}, \d{4})"\}/);
  if (!match) return null;
  const asDate = new Date(match[1]);
  if (isNaN(asDate.getTime())) return null;
  return asDate.toISOString();
}

// Removes entire <script>...</script> and <style>...</style> blocks - code and
// all - not just the tags. Without this, embedded JS text (e.g. from analytics
// or emoji-support snippets WordPress injects inline) can leak into the parsed
// text as if it were page content.
function stripScriptsAndStyles(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
}

// Finds the exact <div> that holds the conference listings (identified by two
// stable class tokens seen in its opening tag) and returns only what's inside
// it - by scanning matching <div>/</div> pairs rather than just searching for
// nearby text. This means content sitting after the last conference but still
// inside the page (leftover scripts, footer nav, etc.) can never be included,
// because it's structurally outside this div, not just "far from a landmark."
function extractConferenceListDiv(html) {
  const openTagRe = /<div\b[^>]*class="([^"]*)"[^>]*>/gi;
  let m;
  let startIdx = -1;
  let afterOpenTag = -1;
  while ((m = openTagRe.exec(html)) !== null) {
    const classAttr = m[1];
    if (classAttr.includes('flex_column_div') && classAttr.includes('avia-builder-el-2')) {
      startIdx = m.index;
      afterOpenTag = openTagRe.lastIndex;
      break;
    }
  }
  if (startIdx === -1) return null; // marker div not found - caller will fall back

  const tagRe = /<div\b[^>]*>|<\/div>/gi;
  tagRe.lastIndex = afterOpenTag;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].toLowerCase() === '</div>') {
      depth--;
      if (depth === 0) {
        return html.slice(startIdx, tagRe.lastIndex);
      }
    } else {
      depth++;
    }
  }
  return html.slice(startIdx); // unbalanced markup - take everything from the start point onward
}

// Fallback used only if the specific div above can't be found (e.g. the site's
// markup changes). Bounds the search using nearby heading/footer text instead -
// looser than the div-scan above, but still much safer than searching the
// whole page.
function extractByLandmarks(html) {
  const startPatterns = [/Regional Conferences/i, /Upcoming Conferences/i, /<h1[^>]*>\s*Conferences/i];
  const endPatterns = [/Scroll to top/i, /©\s*\d{4}/i, /<footer\b/i];

  let startIdx = -1;
  for (const p of startPatterns) {
    const m = html.match(p);
    if (m && m.index !== undefined) { startIdx = m.index; break; }
  }
  let endIdx = -1;
  for (const p of endPatterns) {
    const m = html.match(p);
    if (m && m.index !== undefined && (endIdx === -1 || m.index < endIdx)) endIdx = m.index;
  }

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    return html.slice(startIdx, endIdx);
  }
  return html; // couldn't find landmarks either - fall back to searching the whole page
}

function extractContentRegion(html) {
  return extractConferenceListDiv(html) || extractByLandmarks(html);
}

// Detail text should read like a date/location line, never like code. If it
// contains obvious programming tokens, something went wrong upstream (a
// mismatched tag boundary, an unstripped script fragment, etc.) - better to
// drop that one entry than show junk in the ticker.
const CODE_SMELL = /function\s*\(|=>|\bwindow\.|\bdocument\.|\bvar\s+\w+\s*=|\bconst\s+\w+\s*=|sessionStorage|querySelector|getElementById/i;

const MAX_DETAIL_LENGTH = 220; // safety net in case a match runs long

// ---- Conference date parsing (best-effort) ----
//
// Confirmed by direct inspection of the source site: there is NO
// machine-readable date anywhere in a conference listing - no ISO strings,
// no <time datetime>, no data-* attributes, no microdata. Every date is
// embedded as freeform text in the detail line (e.g. "CC Chino Valley, CA
// - Aug 6-8", or a bare "Sep 7-9"), and the year appears only in the
// title ("2026 West Coast Worship Conference"), never next to the date
// itself. This is a best-effort parser for the "Mon D", "Mon D-D", and
// "Mon D-Mon D" shapes seen in every real entry so far - NOT a guarantee.
// An entry whose detail doesn't match is left with startDate/endDate both
// null, and the frontend falls back to showing the plain detail text
// unchanged (exactly like before this feature existed) rather than ever
// displaying a guessed/wrong countdown. See CONFERENCE_DATE_OVERRIDES
// below for hand-correcting one specific entry instead of loosening this
// regex to try to cover it.
const CONFERENCE_MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function conferenceMonthIndex(name) {
  return CONFERENCE_MONTH_NAMES.indexOf(name.slice(0, 3).toLowerCase());
}

// Captures: month1, day1, (month2 optional - only present for a range that
// crosses a month boundary), day2 (optional - absent for a single-day
// entry). En dash, em dash, and a plain hyphen are all accepted as the
// range separator since real entries use different ones. Each day number
// also accepts an optional ordinal suffix (1st/2nd/3rd/4th...) sitting
// directly against the digits with no space - the live site's actual
// current text is exactly this shape ("September 7th \u2013 9th"), and without
// this the separator match below would never fire (it looks for the dash
// immediately after the day digits), silently truncating every real
// conference to a single-day event. Confirmed against every entry
// currently on calvarycca.org/conferences/ - see CONFERENCE_DATE_OVERRIDES
// for the one entry ("...& 19th") that isn't a dash-separated range at all.
const CONFERENCE_DATE_RE = /([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*[\u2013\u2014-]\s*(?:([A-Za-z]{3,9})\.?\s+)?(\d{1,2})(?:st|nd|rd|th)?)?/i;

function parseConferenceDetailDates(detail, year) {
  if (!year || !detail) return null;
  const m = CONFERENCE_DATE_RE.exec(detail);
  if (!m) return null;
  const startMonth = conferenceMonthIndex(m[1]);
  if (startMonth === -1) return null;
  const startDay = Number(m[2]);
  const endMonth = m[3] ? conferenceMonthIndex(m[3]) : startMonth;
  const endDay = m[4] ? Number(m[4]) : startDay;
  if (endMonth === -1 || !startDay || !endDay) return null;

  const startDate = new Date(Date.UTC(year, startMonth, startDay));
  const endDate = new Date(Date.UTC(year, endMonth, endDay));
  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) return null;
  // A range that appears to run backwards is more likely a misread month
  // than a real conference - safer to discard (fall back to plain text)
  // than to show a bogus multi-month countdown or Day-X-of-Y.
  if (endDate.getTime() < startDate.getTime()) return null;

  // Whatever text sits before the matched date range, with a trailing
  // separator (" - ", ": ", a comma before "September...", etc.) trimmed
  // off, is the location/venue part (e.g. "CC Chino Valley, CA" or "at
  // Mount Hermon") - kept separately so the ticker can still show the
  // location alongside a computed countdown/Day-X-of-Y instead of losing
  // it once the plain date text is replaced. The trailing comma case
  // ("at Mount Hermon, September 21st-23rd") only started mattering once
  // the ordinal-suffix fix above let this entry parse at all.
  const locationPrefix = detail.slice(0, m.index).replace(/[\s:,—–-]+$/, '').trim() || null;

  return {
    startDate: startDate.toISOString().slice(0, 10),
    endDate: endDate.toISOString().slice(0, 10),
    locationPrefix: locationPrefix
  };
}

// Hand-corrections/additions for entries the parser above can't handle (an
// unusual date format, a typo on the source site, etc.) or gets wrong -
// empty by default, add entries here as needed. `titleMatch` is a
// case-insensitive SUBSTRING tested against the conference's title (not an
// exact match), so one entry stays matched year over year even though the
// title's leading year changes ("2026 West Coast Conference" -> "2027
// West Coast Conference") - only the dates below need updating each year,
// same upkeep the existing FALLBACK_CONFERENCES list in index.html already
// requires.
const CONFERENCE_DATE_OVERRIDES = [
  // { titleMatch: 'West Coast Conference', startDate: '2026-10-26', endDate: '2026-10-28' },

  // "Northwest Washington Puget Sound Conference: September 17th & 19th" -
  // two specific days with a gap on the 18th, not a continuous 3-day
  // event, per explicit confirmation - the general parser would otherwise
  // read the "&" as if it weren't there and guess a single-day Sep 17
  // event (it doesn't recognize "&" as a range separator at all). Rather
  // than teach the parser a shape that would misrepresent this as a
  // Day-X-of-3 countdown spanning a day nothing happens, suppress: true
  // forces this entry to always show its plain detail text instead of any
  // computed date - matches this file's "safer to discard than guess"
  // rule everywhere else. Update the titleMatch text if that name changes.
  //
  // 2026 edition: its dates are all in the past, so it gets real dates (end
  // Sep 19) purely so the "remove 4 days after the last day" rule can clear
  // it from the ticker - no one will ever see a Day-X-of-3 countdown for it.
  // The year is part of this titleMatch, so it can never touch the 2027
  // entry, which falls through to the generic suppress rule below (and,
  // having no dates, will not be removed automatically - give it a dated
  // override here once its dates are known).
  { titleMatch: '2026 Northwest Washington Puget Sound', startDate: '2026-09-17', endDate: '2026-09-19' },
  { titleMatch: 'Puget Sound', suppress: true },
];

function applyConferenceDateOverride(title, parsed) {
  const hit = CONFERENCE_DATE_OVERRIDES.find(function(o) {
    return title.toLowerCase().indexOf(o.titleMatch.toLowerCase()) !== -1;
  });
  if (!hit) return parsed;
  if (hit.suppress) return null;
  return {
    startDate: hit.startDate,
    endDate: hit.endDate,
    locationPrefix: parsed ? parsed.locationPrefix : null
  };
}

// Pulls out each "<strong>2026 Some Conference:</strong> details... <a href=...>link text</a>"
// style entry from the raw page HTML. Matching is intentionally loose (based on
// text patterns, not specific CSS classes) so small markup changes on the source
// site don't silently break the whole feed. Any link found inside an entry is
// kept separately (href + its own visible text) so the front end can make just
// that link text clickable, rather than the whole entry.
function parseConferences(rawHtml) {
  const html = extractContentRegion(stripScriptsAndStyles(rawHtml));
  const results = [];
  // Stop the detail capture at the next <strong>, a closing </p> or </div>, or
  // the start of another script/style tag (belt-and-suspenders alongside the
  // stripping and div-scoping above).
  const re = /<strong>\s*([^<]+?)\s*<\/strong>\s*:?\s*([\s\S]*?)(?=<strong>|<\/p>|<\/div>|<script|<style|$)/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const rawTitle = decodeEntities(match[1]).trim();
    if (!/^\d{4}\b/.test(rawTitle)) continue; // keep only entries that start with a year
    if (rawTitle.length > 120) continue; // real titles are short; long ones are mismatches
    if (CODE_SMELL.test(rawTitle)) continue;

    const rawDetail = (match[2] || '').slice(0, 4000); // cap input size before processing
    const linkMatch = rawDetail.match(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    const link = linkMatch ? linkMatch[1] : null;
    const linkText = linkMatch ? stripTags(linkMatch[2]) : null;

    // Remove the anchor itself from the detail text so it isn't duplicated,
    // then strip remaining tags for the plain-text portion.
    const detailWithoutLink = linkMatch ? rawDetail.replace(linkMatch[0], '') : rawDetail;
    let detail = stripTags(detailWithoutLink)
      .replace(/\s*\|\s*$/, '')
      .replace(/^:\s*/, '') // some entries have the colon in a nested <span> rather than right after </strong>
      .trim();

    if (CODE_SMELL.test(detail)) continue; // discard the whole entry rather than show junk

    if (detail.length > MAX_DETAIL_LENGTH) detail = detail.slice(0, MAX_DETAIL_LENGTH).trim() + '\u2026';

    const cleanTitle = rawTitle.replace(/:$/, '').slice(0, 120);
    const yearMatch = cleanTitle.match(/^(\d{4})\b/);
    const year = yearMatch ? Number(yearMatch[1]) : null;
    const dateInfo = applyConferenceDateOverride(cleanTitle, parseConferenceDetailDates(detail, year));

    results.push({
      title: cleanTitle,
      detail: detail,
      link: link,
      linkText: linkText,
      // null/null when the date couldn't be confidently parsed (or
      // there's no override) - see parseConferenceDetailDates above. The
      // frontend treats null here as "show detail unchanged," never as
      // "assume no date and hide it."
      startDate: dateInfo ? dateInfo.startDate : null,
      endDate: dateInfo ? dateInfo.endDate : null,
      locationPrefix: dateInfo ? dateInfo.locationPrefix : null
    });
  }
  return results;
}

// ---- Church data (Workers KV) -----
//
// All church records live in KV under a single key, "churches", as one JSON
// array. The public map reads this via GET /api/churches. The admin panel
// writes to it via POST (add/edit) and DELETE, both gated behind the same
// isAdminRequest() check used elsewhere in this file.
//
// IDs are permanent and never reused, even after a delete - see
// getNextChurchId() below. This matters because Edit/Delete/Save all target
// a record by its id, and a reused id could silently operate on the wrong
// church later.

const CHURCHES_KV_KEY = 'churches';

async function loadChurches(env) {
  const raw = await env.CHURCHES_KV.get(CHURCHES_KV_KEY);
  return raw ? JSON.parse(raw) : [];
}

async function saveChurches(env, churches) {
  await env.CHURCHES_KV.put(CHURCHES_KV_KEY, JSON.stringify(churches));
}

// Next id is always one past the highest id currently in use - ids only ever
// go forward, so a deleted church's old id is retired permanently rather
// than being handed out again.
function getNextChurchId(churches) {
  let maxId = 0;
  for (const c of churches) {
    if (typeof c.id === 'number' && c.id > maxId) maxId = c.id;
  }
  return maxId + 1;
}

async function handleGetChurches(request, env) {
  const churches = await loadChurches(env);
  return new Response(JSON.stringify(churches), {
    headers: {
      'Content-Type': 'application/json',
      // Data changes any time the admin saves, so don't let browsers or CDNs
      // cache this - always ask KV fresh.
      'Cache-Control': 'no-store'
    }
  });
}

async function handleSaveChurch(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  let incoming;
  try {
    incoming = await request.json();
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Bad request body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (!incoming || typeof incoming !== 'object' || !incoming.name) {
    return new Response(JSON.stringify({ error: 'Missing required fields' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const churches = await loadChurches(env);

  if (incoming.id != null) {
    // Editing an existing record - id must already exist.
    const index = churches.findIndex(c => c.id === incoming.id);
    if (index === -1) {
      return new Response(JSON.stringify({ error: 'Church id not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    churches[index] = { ...churches[index], ...incoming };
    applyChurchLanguages(churches[index]);
  } else {
    // Adding a new record - assign the next permanent id ourselves; never
    // trust an id the client might have sent for a "new" record.
    const newChurch = { ...incoming, id: getNextChurchId(churches) };
    applyChurchLanguages(newChurch);
    churches.push(newChurch);
  }

  await saveChurches(env, churches);

  return new Response(JSON.stringify({ success: true }), {
    headers: { 'Content-Type': 'application/json' }
  });
}

// ---- Church service languages -----
//
// A church record may carry `languages`: an array of lowercase language
// codes for the languages its services are held in, e.g. ["es"], ["en","es"],
// ["de","en"]. A church with NO `languages` field is treated as English
// everywhere (so only the exceptions are ever tagged). An empty/invalid list
// removes the field. A church whose single stream is interpreted live (e.g.
// German with an English translator) is simply tagged with both codes.

const CHURCH_LANGUAGES_MAX = 6;

function sanitizeChurchLanguages(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  value.forEach(function(v) {
    const code = String(v == null ? '' : v).trim().toLowerCase();
    if (/^[a-z]{2,3}$/.test(code) && out.indexOf(code) === -1 && out.length < CHURCH_LANGUAGES_MAX) out.push(code);
  });
  // English-only is the default for an untagged church, so ["en"] alone is
  // not stored (it would mean exactly the same as no field).
  if (out.length === 1 && out[0] === 'en') return [];
  return out;
}

// Normalizes (or removes) `languages` on a church object in place.
function applyChurchLanguages(church) {
  if (!church || !Object.prototype.hasOwnProperty.call(church, 'languages')) return;
  const clean = sanitizeChurchLanguages(church.languages);
  if (clean.length) church.languages = clean; else delete church.languages;
}

// Admin-only bulk setter, used once to load an audited list of churches
// without hand-editing each one. Body: { languages: { "<churchId>": ["es"],
// ... }, dryRun?: true }. An empty array clears a church's tag. With
// dryRun the response lists what WOULD change and nothing is written.
async function handleSaveChurchLanguages(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return jsonResponse({ error: 'Bad request body' }, 400);
  }
  const map = body && body.languages;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return jsonResponse({ error: 'Body must be { languages: { "<churchId>": ["es", ...] } }' }, 400);
  }
  const churches = await loadChurches(env);
  const byId = {};
  churches.forEach(function(c) { byId[c.id] = c; });
  const changed = [];
  const unchanged = [];
  const unknownIds = [];
  const invalid = [];
  Object.keys(map).forEach(function(k) {
    const id = Number(k);
    const church = byId[id];
    if (!church) { unknownIds.push(k); return; }
    if (!Array.isArray(map[k])) { invalid.push(k); return; }
    const next = sanitizeChurchLanguages(map[k]);
    const prev = Array.isArray(church.languages) ? church.languages : [];
    if (JSON.stringify(prev) === JSON.stringify(next)) { unchanged.push(id); return; }
    changed.push({ id: id, name: church.name, from: prev, to: next });
    if (!body.dryRun) {
      if (next.length) church.languages = next; else delete church.languages;
    }
  });
  if (!body.dryRun && changed.length) await saveChurches(env, churches);
  return jsonResponse({
    success: true,
    dryRun: !!body.dryRun,
    changedCount: changed.length,
    changed: changed,
    unchanged: unchanged,
    unknownIds: unknownIds,
    invalid: invalid
  });
}

async function handleDeleteChurch(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Bad request body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (!body || typeof body.id !== 'number') {
    return new Response(JSON.stringify({ error: 'Missing id' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const churches = await loadChurches(env);
  const filtered = churches.filter(c => c.id !== body.id);

  if (filtered.length === churches.length) {
    return new Response(JSON.stringify({ error: 'Church id not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  await saveChurches(env, filtered);

  return new Response(JSON.stringify({ success: true }), {
    headers: { 'Content-Type': 'application/json' }
  });
}

// ---- Featured video (Workers KV) ----
//
// A site-wide, admin-managed banner for one occasional non-live video
// link (e.g. a conference on-demand recording) or playlist - distinct
// from the scrolling Conference/Radio tickers. Managed via "Manage
// Featured Video" in the admin hamburger menu.
//
// HISTORY: this feature was silently reverted once (2026-09-20) by an
// uncommitted-changes revert and had to be rebuilt. Commit this file to
// git after changes are confirmed working.
//
// QUEUE (rebuilt 2026-11-27): an ordered list of videos, any number (up to
// FEATURED_VIDEO_MAX_ENTRIES). The admin enters, per video: link text, URL,
// "days to show" and (optionally) "wait N days before this one" (a gap
// where nothing is featured). The Worker works out the calendar dates:
//   - the first video starts when the list is saved (but a first video
//     that was already first keeps its original start date, so re-saving
//     does not restart its clock),
//   - every later video starts when the one above it ends, plus its gap.
// A video shows from its online date up to (not including) its offline
// date - offlineDate is the first day it is GONE.
//
// "Today" for all of this is the date in PACIFIC time (featuredToday()),
// so a video changes over at midnight Pacific, not at UTC midnight (which
// was late afternoon/evening in the US the day before).
//
// Stored in KV under FEATURED_VIDEO_KV_KEY as:
//   { nextVersion, entries: [entry, ...], history: [{linkText, url, lastShown}, ...] }
// Each entry:
//   { id, linkText, url, mediaType, mediaId, mediaStart, onlineDate, offlineDate,
//     days, gapDays, version, updatedAt }
// mediaStart is the start time in seconds taken from the address (?t=1512),
// or null - the lightbox begins playing there instead of at 0:00.
// onlineDate/offlineDate are stored (YYYY-MM-DD), so later entries keep
// their dates when the first one expires and drops off the admin list.
// OLDER stored data (the two-slot version: no id/days/gapDays, Up Next
// with autoStart/onlineDate) is read through normalizeFeaturedEntries(),
// which fills those in; it is rewritten in the new shape on the next save.
//
// mediaType/mediaId are resolved server-side from url (see
// parseYouTubeMedia) so the frontend can decide whether to open the
// lightbox (single video or playlist) or just follow a plain link.
//
// version is per-ENTRY and only increments when that entry's linkText or
// url actually changes - editing just its days keeps the same version, so
// a visitor who already dismissed it (the frontend's
// cca-featured-video-dismissed-version localStorage key) does not see it
// again purely because the admin extended it. A new linkText/url is a new
// version and every visitor sees it again.
//
// history keeps the last few videos that were removed or ran out, so the
// admin can put one back with "Show again".

const FEATURED_VIDEO_KV_KEY = 'featured-video';
const FEATURED_VIDEO_MAX_ENTRIES = 10;
const FEATURED_VIDEO_MAX_DAYS = 365;
const FEATURED_VIDEO_HISTORY_MAX = 8;
const FEATURED_VIDEO_TIME_ZONE = 'America/Los_Angeles';

function todayDateString() {
  return new Date().toISOString().slice(0, 10);
}

// Today's date (YYYY-MM-DD) in Pacific time - used only by the featured video.
function featuredToday() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: FEATURED_VIDEO_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch (err) {
    return todayDateString();
  }
}

function fvAddDays(dateStr, days) {
  const p = String(dateStr).split('-').map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + days));
  return d.toISOString().slice(0, 10);
}

function fvDaysBetween(fromStr, toStr) {
  const a = String(fromStr).split('-').map(Number);
  const b = String(toStr).split('-').map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
}

// Detects whether a YouTube URL points at a single video or a playlist,
// and extracts the id the frontend needs to embed it in the lightbox
// (see createLightboxPlayer/openLiveVideoLightbox in the frontend).
// Anything that isn't a recognizable YouTube video/playlist URL falls
// back to 'other', which the frontend just treats as a plain link.
//
// Recognized video forms: youtube.com/watch?v=ID, youtu.be/ID,
// youtube.com/embed/ID, /shorts/ID and /live/ID (a finished live stream's
// address, e.g. https://www.youtube.com/live/UEwCNQctiwU?t=1512).
//
// startSeconds: when the address carries a start time (?t=1512, ?t=1512s,
// ?t=25m12s, ?t=1h2m3s, ?start=1512, or #t=1512) the video should begin
// there - useful when a message starts after a long run of announcements.
// Only meaningful for a single video (null for playlists / other links).
function parseYouTubeStartSeconds(url) {
  let raw = url.searchParams.get('t') || url.searchParams.get('start');
  if (!raw && url.hash) {
    const h = /[#&]t=([^&]+)/.exec(url.hash);
    if (h) raw = h[1];
  }
  if (!raw) return null;
  raw = String(raw).trim().toLowerCase();
  let seconds = null;
  if (/^\d+$/.test(raw)) {
    seconds = parseInt(raw, 10);
  } else {
    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(raw);
    if (m && (m[1] || m[2] || m[3])) {
      seconds = (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2] || '0', 10) * 60) + parseInt(m[3] || '0', 10);
    }
  }
  if (seconds === null || !(seconds > 0) || seconds > 172800) return null;
  return seconds;
}

function parseYouTubeMedia(rawUrl) {
  if (!rawUrl) return { mediaType: 'other', mediaId: null, startSeconds: null };
  let url;
  try {
    url = new URL(rawUrl);
  } catch (err) {
    return { mediaType: 'other', mediaId: null, startSeconds: null };
  }
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  let videoId = null;
  if (host === 'youtu.be') {
    videoId = url.pathname.split('/').filter(Boolean)[0] || null;
  } else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
    if (url.pathname === '/watch') {
      videoId = url.searchParams.get('v');
    } else {
      const embedMatch = url.pathname.match(/^\/embed\/([a-zA-Z0-9_-]{11})/);
      const shortsMatch = url.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{11})/);
      const liveMatch = url.pathname.match(/^\/live\/([a-zA-Z0-9_-]{11})/);
      if (embedMatch) videoId = embedMatch[1];
      else if (shortsMatch) videoId = shortsMatch[1];
      else if (liveMatch) videoId = liveMatch[1];
    }
  }
  // A single-video URL wins over a list= param when both are present
  // (e.g. a video played from within a playlist) - the admin almost
  // always means to link to the video itself in that case.
  if (videoId) return { mediaType: 'video', mediaId: videoId, startSeconds: parseYouTubeStartSeconds(url) };
  const listId = (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com')
    ? url.searchParams.get('list')
    : null;
  if (listId) return { mediaType: 'playlist', mediaId: listId, startSeconds: null };
  return { mediaType: 'other', mediaId: null, startSeconds: null };
}

async function loadFeaturedVideoStore(env) {
  const empty = { nextVersion: 1, entries: [], history: [] };
  const raw = await env.CHURCHES_KV.get(FEATURED_VIDEO_KV_KEY);
  if (!raw) return empty;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return empty;
  }
  if (parsed && Array.isArray(parsed.entries)) {
    return {
      nextVersion: typeof parsed.nextVersion === 'number' ? parsed.nextVersion : 1,
      entries: parsed.entries,
      history: Array.isArray(parsed.history) ? parsed.history : []
    };
  }
  // Backward-compat: the OLD single-object shape (one flat record) becomes
  // a one-entry list, keeping its version so a dismissal still holds.
  if (parsed && parsed.linkText && parsed.url) {
    const media = parseYouTubeMedia(parsed.url);
    const oldVersion = typeof parsed.version === 'number' ? parsed.version : 1;
    return {
      nextVersion: oldVersion + 1,
      entries: [{
        linkText: parsed.linkText,
        url: parsed.url,
        mediaType: media.mediaType,
        mediaId: media.mediaId,
        mediaStart: media.startSeconds || null,
        onlineDate: parsed.onlineDate || null,
        offlineDate: parsed.offlineDate,
        version: oldVersion,
        updatedAt: parsed.updatedAt || new Date().toISOString()
      }],
      history: []
    };
  }
  return empty;
}

async function saveFeaturedVideoStore(env, store) {
  await env.CHURCHES_KV.put(FEATURED_VIDEO_KV_KEY, JSON.stringify(store));
}

// Turns whatever is stored (new shape, or the older two-slot shape) into a
// uniform list with every entry's id, resolved onlineDate/offlineDate,
// days and gapDays filled in. Entries without a usable link/offline date
// are dropped. `today` is only used as the start for an old first entry
// that never had an online date.
function normalizeFeaturedEntries(stored, today) {
  const list = Array.isArray(stored) ? stored.filter(Boolean) : [];
  const out = [];
  list.forEach(function(e) {
    if (!e.linkText || !e.url || !e.offlineDate) return;
    const prev = out.length ? out[out.length - 1] : null;
    const isNewShape = typeof e.days === 'number';
    let online;
    if (isNewShape) {
      online = e.onlineDate || null;
    } else if (!prev) {
      online = e.onlineDate || null;
    } else {
      // Older Up Next: chains off the previous video's offline date unless
      // autoStart was switched off, in which case it waits for its own date.
      online = e.autoStart === false ? (e.onlineDate || prev.offlineDate) : prev.offlineDate;
    }
    const startForMath = online || today;
    // Always re-read the address (rows saved before /live/ links and start
    // times were understood stored those as plain links).
    const media = parseYouTubeMedia(e.url);
    out.push({
      id: e.id || ('v' + (e.version != null ? e.version : out.length + 1)),
      linkText: e.linkText,
      url: e.url,
      mediaType: media.mediaType || 'other',
      mediaId: media.mediaId || null,
      mediaStart: media.startSeconds || null,
      onlineDate: online,
      offlineDate: e.offlineDate,
      days: isNewShape ? e.days : Math.max(1, fvDaysBetween(startForMath, e.offlineDate)),
      gapDays: isNewShape ? (e.gapDays || 0) : (prev && online ? Math.max(0, fvDaysBetween(prev.offlineDate, online)) : 0),
      version: typeof e.version === 'number' ? e.version : 1,
      updatedAt: e.updatedAt || null
    });
  });
  return out;
}

function fvIsVisible(entry, today) {
  if (!entry || !entry.linkText || !entry.url || !entry.offlineDate) return false;
  if (entry.onlineDate && entry.onlineDate > today) return false;
  if (entry.offlineDate <= today) return false;
  return true;
}

async function handleGetFeaturedVideo(request, env) {
  const store = await loadFeaturedVideoStore(env);
  const today = featuredToday();
  const current = normalizeFeaturedEntries(store.entries, today).find(function(e) { return fvIsVisible(e, today); }) || null;
  const visible = current
    ? { linkText: current.linkText, url: current.url, mediaType: current.mediaType || 'other', mediaId: current.mediaId || null, mediaStart: current.mediaStart || null, version: current.version }
    : null;
  return new Response(JSON.stringify(visible), {
    headers: {
      'Content-Type': 'application/json',
      // Visibility depends on today's date and can change any time the
      // admin saves - same reasoning as /api/churches, never cache.
      'Cache-Control': 'no-store'
    }
  });
}

// What the Manage Featured Video form shows: every video that has not run
// out yet (showing now first, then upcoming, in order), each labelled, plus
// the "recently shown" list (saved history plus anything that has expired
// since the last save).
function buildFeaturedAdminView(store, today) {
  const all = normalizeFeaturedEntries(store.entries, today);
  const live = all.filter(function(e) { return e.offlineDate > today; });
  let showingIndex = -1;
  live.forEach(function(e, i) { if (showingIndex === -1 && fvIsVisible(e, today)) showingIndex = i; });
  const upNextIndex = showingIndex === -1 ? 0 : showingIndex + 1;
  const entries = live.map(function(e, i) {
    let status = 'queued';
    if (i === showingIndex) status = 'showing';
    else if (i === upNextIndex) status = 'upnext';
    const start = e.onlineDate || today;
    return {
      id: e.id, linkText: e.linkText, url: e.url, days: e.days, gapDays: e.gapDays,
      onlineDate: start, offlineDate: e.offlineDate, status: status,
      daysLeft: status === 'showing' ? Math.max(0, fvDaysBetween(today, e.offlineDate)) : null
    };
  });
  const expired = all.filter(function(e) { return e.offlineDate <= today; });
  return { today: today, entries: entries, history: mergeFeaturedHistory(store.history, expired, [], today, entries.map(function(e) { return e.url; })) };
}

// Newest first, one row per URL, capped. `extraEntries` are normalized
// entries to add (expired or removed); `excludeUrls` are skipped (they are
// in the queue right now).
function mergeFeaturedHistory(history, expiredEntries, removedEntries, today, excludeUrls) {
  const add = [];
  expiredEntries.forEach(function(e) { add.push({ linkText: e.linkText, url: e.url, lastShown: e.offlineDate }); });
  removedEntries.forEach(function(e) { add.push({ linkText: e.linkText, url: e.url, lastShown: today }); });
  add.sort(function(a, b) { return a.lastShown < b.lastShown ? 1 : -1; });
  const seen = {};
  (excludeUrls || []).forEach(function(u) { seen[u] = true; });
  const out = [];
  add.concat(Array.isArray(history) ? history : []).forEach(function(h) {
    if (!h || !h.url || !h.linkText || seen[h.url]) return;
    seen[h.url] = true;
    out.push({ linkText: h.linkText, url: h.url, lastShown: h.lastShown || null });
  });
  return out.slice(0, FEATURED_VIDEO_HISTORY_MAX);
}

async function handleGetFeaturedVideoAdmin(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const store = await loadFeaturedVideoStore(env);
  return new Response(JSON.stringify(buildFeaturedAdminView(store, featuredToday())), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

function fvError(message) {
  return new Response(JSON.stringify({ error: message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
}

// POST /api/featured-video  { entries: [{ id?, linkText, url, days, gapDays? }, ...] }
// The whole ordered list replaces what is stored. An empty list clears the
// featured video. See the block comment above for how dates are worked out.
async function handleSaveFeaturedVideo(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  let incoming;
  try {
    incoming = await request.json();
  } catch (err) {
    return fvError('Bad request body');
  }
  const rows = incoming && Array.isArray(incoming.entries) ? incoming.entries : null;
  if (!rows) return fvError('Send the list of videos as "entries"');
  if (rows.length > FEATURED_VIDEO_MAX_ENTRIES) return fvError('At most ' + FEATURED_VIDEO_MAX_ENTRIES + ' videos can be queued');

  const clean = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const n = i + 1;
    const linkText = typeof r.linkText === 'string' ? r.linkText.trim() : '';
    const url = typeof r.url === 'string' ? r.url.trim() : '';
    const days = Number(r.days);
    const gapDays = r.gapDays === undefined || r.gapDays === null || r.gapDays === '' ? 0 : Number(r.gapDays);
    if (!linkText) return fvError('Video ' + n + ' needs link text');
    if (linkText.length > 200) return fvError('Video ' + n + ': link text is too long (200 characters at most)');
    if (!url) return fvError('Video ' + n + ' needs a target URL');
    if (!/^https?:\/\//i.test(url)) return fvError('Video ' + n + ': the URL must start with http:// or https://');
    if (!Number.isInteger(days) || days < 1 || days > FEATURED_VIDEO_MAX_DAYS) return fvError('Video ' + n + ': days to show must be a whole number from 1 to ' + FEATURED_VIDEO_MAX_DAYS);
    if (!Number.isInteger(gapDays) || gapDays < 0 || gapDays > FEATURED_VIDEO_MAX_DAYS) return fvError('Video ' + n + ': the wait must be a whole number of days from 0 to ' + FEATURED_VIDEO_MAX_DAYS);
    clean.push({ id: typeof r.id === 'string' ? r.id : null, linkText: linkText, url: url, days: days, gapDays: i === 0 ? 0 : gapDays });
  }

  const store = await loadFeaturedVideoStore(env);
  const today = featuredToday();
  const oldAll = normalizeFeaturedEntries(store.entries, today);
  const oldById = {};
  oldAll.forEach(function(e) { oldById[e.id] = e; });
  const oldHead = oldAll.find(function(e) { return e.offlineDate > today; }) || null;

  // The first video starts now - unless it is the same video that was
  // already first, in which case its existing start date is kept.
  const headId = clean.length ? clean[0].id : null;
  const keepHeadStart = !!(oldHead && headId && headId === oldHead.id && oldHead.onlineDate);
  let cursor = null;
  let nextVersion = typeof store.nextVersion === 'number' ? store.nextVersion : 1;
  const usedIds = {};
  const entries = clean.map(function(r, i) {
    let id = r.id && oldById[r.id] && !usedIds[r.id] ? r.id : null;
    if (!id) {
      do { id = 'f' + Math.random().toString(36).slice(2, 8); } while (usedIds[id] || oldById[id]);
    }
    usedIds[id] = true;
    const before = oldById[id] || null;
    const changed = !before || before.linkText !== r.linkText || before.url !== r.url;
    const version = changed ? nextVersion++ : before.version;
    const start = i === 0 ? (keepHeadStart ? oldHead.onlineDate : today) : fvAddDays(cursor, r.gapDays);
    const offline = fvAddDays(start, r.days);
    cursor = offline;
    const media = parseYouTubeMedia(r.url);
    return {
      id: id, linkText: r.linkText, url: r.url, mediaType: media.mediaType, mediaId: media.mediaId, mediaStart: media.startSeconds || null,
      onlineDate: start, offlineDate: offline, days: r.days, gapDays: r.gapDays,
      version: version, updatedAt: new Date().toISOString()
    };
  });

  // Anything that ran out, or was taken out of the list, goes to "recently shown".
  const keptIds = {};
  entries.forEach(function(e) { keptIds[e.id] = true; });
  const expired = oldAll.filter(function(e) { return e.offlineDate <= today && !keptIds[e.id]; });
  const removed = oldAll.filter(function(e) { return e.offlineDate > today && !keptIds[e.id]; });
  const history = mergeFeaturedHistory(store.history, expired, removed, today, entries.map(function(e) { return e.url; }));

  await saveFeaturedVideoStore(env, { nextVersion: nextVersion, entries: entries, history: history });

  return new Response(JSON.stringify({ success: true }), {
    headers: { 'Content-Type': 'application/json' }
  });
}

// GET /api/admin/youtube-oembed?url=...  (admin only)
// Looks a pasted YouTube video/playlist address up through YouTube's public
// oEmbed service so the form can fill in the title and warn when a video
// probably will not play inside the site (YouTube refuses oEmbed for videos
// that cannot be embedded or are private). Reads only; saves nothing.
async function handleYoutubeOembed(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  const target = (new URL(request.url).searchParams.get('url') || '').trim();
  const media = parseYouTubeMedia(target);
  if (media.mediaType === 'other') return jsonResponse({ ok: false, kind: 'not-youtube' });
  const controller = new AbortController();
  const timer = setTimeout(function() { controller.abort(); }, 8000);
  try {
    // Ask about the plain watch/playlist address - oEmbed is happiest with
    // those, and the start time does not matter for the title lookup.
    const lookupUrl = media.mediaType === 'video'
      ? 'https://www.youtube.com/watch?v=' + media.mediaId
      : target;
    const res = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(lookupUrl), { signal: controller.signal });
    if (res.ok) {
      const data = await res.json();
      return jsonResponse({ ok: true, kind: 'found', title: typeof data.title === 'string' ? data.title : null, startSeconds: media.startSeconds || null });
    }
    if (res.status === 404) return jsonResponse({ ok: false, kind: 'not-found', startSeconds: media.startSeconds || null });
    if (res.status === 401 || res.status === 403) return jsonResponse({ ok: false, kind: 'no-embed', startSeconds: media.startSeconds || null });
    return jsonResponse({ ok: false, kind: 'unknown', startSeconds: media.startSeconds || null });
  } catch (err) {
    return jsonResponse({ ok: false, kind: 'unknown', startSeconds: media.startSeconds || null });
  } finally {
    clearTimeout(timer);
  }
}

// ---- Feature spotlights (first-visit "what's new" tours) ----
//
// An admin-configured, optional tour: a dimmed page, a bubble pointing at
// one named spot on the page (search box, Live Now button, radio ticker,
// ...), and Next / Back / Skip buttons. Several spotlights can exist at
// once (e.g. one scheduled for later); visitors see the active ones in
// the order they were created, oldest first, each ONE time per browser.
//
// Stored in KV under FEATURE_SPOTLIGHTS_KV_KEY as:
//   { nextId, nextVersion, spotlights: [spotlight, ...] }
// Each spotlight:
//   { id, name, onlineDate, offlineDate, steps: [{ target, title, text }],
//     version, updatedAt }
//
// onlineDate/offlineDate are plain YYYY-MM-DD values compared lexically
// with todayDateString() (UTC; the featured video above now uses Pacific time instead):
// a spotlight is active when onlineDate (if any) has arrived and
// offlineDate has not - offlineDate is the first day it is GONE.
//
// version follows the featured video's rule: it only moves when the
// visitor-facing CONTENT (any step's target/title/text, or the number of
// steps) changes. Editing just the name or the dates keeps the version, so
// visitors who already saw it are not shown it again; changing the wording
// makes it a new version and everyone sees it again. The browser remembers
// {id: version} in localStorage (see the frontend's feature spotlight
// section).
//
// "target" must be one of FEATURE_SPOTLIGHT_TARGETS below ("none" = a
// centered message that points at nothing). The server only stores the
// key; the page itself knows which element each key means (see
// SPOTLIGHT_TARGET_SELECTORS in index.html) - so to offer a NEW spot to
// point at, add it in BOTH places.
const FEATURE_SPOTLIGHTS_KV_KEY = 'feature-spotlights';
const FEATURE_SPOTLIGHT_MAX_STEPS = 6;
const FEATURE_SPOTLIGHT_MAX_STORED = 12;
const FEATURE_SPOTLIGHT_PURGE_AFTER_DAYS = 30;
const FEATURE_SPOTLIGHT_TARGETS = [
  { key: 'none', label: 'Nothing (centered message)' },
  { key: 'search', label: 'Search box' },
  { key: 'live-now', label: 'Live Now button' },
  { key: 'radio', label: 'Radio button' },
  { key: 'radio-ticker', label: 'Radio ticker' },
  { key: 'conference-ticker', label: 'Conference ticker' },
  { key: 'featured-video', label: 'Featured video banner' },
  { key: 'feedback', label: 'Feedback button' },
  { key: 'weekly-schedule', label: 'Weekly Schedule button' },
  { key: 'menu', label: 'Menu button (phones)' }
];

async function loadFeatureSpotlightStore(env) {
  const raw = await env.CHURCHES_KV.get(FEATURE_SPOTLIGHTS_KV_KEY);
  const empty = { nextId: 1, nextVersion: 1, spotlights: [] };
  if (!raw) return empty;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return empty;
  }
  if (!parsed || !Array.isArray(parsed.spotlights)) return empty;
  return {
    nextId: typeof parsed.nextId === 'number' ? parsed.nextId : 1,
    nextVersion: typeof parsed.nextVersion === 'number' ? parsed.nextVersion : 1,
    spotlights: parsed.spotlights.filter(Boolean)
  };
}

async function saveFeatureSpotlightStore(env, store) {
  await env.CHURCHES_KV.put(FEATURE_SPOTLIGHTS_KV_KEY, JSON.stringify(store));
}

function featureSpotlightStatus(sp, today) {
  if (sp.offlineDate && sp.offlineDate <= today) return 'expired';
  if (sp.onlineDate && sp.onlineDate > today) return 'scheduled';
  return 'active';
}

// Public: only the active spotlights, oldest first, with just what the
// visitor's browser needs (no names, dates or timestamps).
async function handleGetFeatureSpotlights(request, env) {
  const store = await loadFeatureSpotlightStore(env);
  const today = todayDateString();
  const active = store.spotlights
    .filter(function(sp) { return featureSpotlightStatus(sp, today) === 'active'; })
    .sort(function(a, b) { return a.id - b.id; })
    .map(function(sp) {
      return {
        id: sp.id,
        version: sp.version,
        steps: sp.steps.map(function(st) { return { target: st.target, title: st.title, text: st.text }; })
      };
    });
  return new Response(JSON.stringify(active), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

async function handleGetFeatureSpotlightsAdmin(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const store = await loadFeatureSpotlightStore(env);
  const today = todayDateString();
  const list = store.spotlights
    .slice()
    .sort(function(a, b) { return a.id - b.id; })
    .map(function(sp) { return Object.assign({}, sp, { status: featureSpotlightStatus(sp, today) }); });
  return new Response(JSON.stringify({
    spotlights: list,
    targets: FEATURE_SPOTLIGHT_TARGETS,
    maxSteps: FEATURE_SPOTLIGHT_MAX_STEPS
  }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

function featureSpotlightError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status: status || 400,
    headers: { 'Content-Type': 'application/json' }
  });
}

// Creates a spotlight (no id) or updates one (id of an existing one).
async function handleSaveFeatureSpotlight(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return featureSpotlightError('Unauthorized', 401);
  }
  let incoming;
  try {
    incoming = await request.json();
  } catch (err) {
    return featureSpotlightError('Bad request body');
  }
  incoming = incoming && typeof incoming === 'object' ? incoming : {};

  const name = typeof incoming.name === 'string' ? incoming.name.trim() : '';
  const onlineDate = typeof incoming.onlineDate === 'string' && incoming.onlineDate ? incoming.onlineDate.trim() : null;
  const offlineDate = typeof incoming.offlineDate === 'string' ? incoming.offlineDate.trim() : '';
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;

  if (!name) return featureSpotlightError('Give the spotlight a name (only you see it)');
  if (name.length > 60) return featureSpotlightError('The name is too long (60 characters max)');
  if (!offlineDate) return featureSpotlightError('An offline date is required');
  if (!datePattern.test(offlineDate) || (onlineDate && !datePattern.test(onlineDate))) {
    return featureSpotlightError('Dates must be valid dates');
  }
  if (onlineDate && onlineDate >= offlineDate) {
    return featureSpotlightError('Offline date must be after the online date');
  }

  const rawSteps = Array.isArray(incoming.steps) ? incoming.steps : [];
  if (rawSteps.length < 1) return featureSpotlightError('Add at least one step');
  if (rawSteps.length > FEATURE_SPOTLIGHT_MAX_STEPS) {
    return featureSpotlightError('A spotlight can have at most ' + FEATURE_SPOTLIGHT_MAX_STEPS + ' steps');
  }
  const validTargets = FEATURE_SPOTLIGHT_TARGETS.map(function(t) { return t.key; });
  const steps = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const raw = rawSteps[i] && typeof rawSteps[i] === 'object' ? rawSteps[i] : {};
    const target = typeof raw.target === 'string' ? raw.target : '';
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    if (validTargets.indexOf(target) === -1) return featureSpotlightError('Step ' + (i + 1) + ': pick something to point at');
    if (!title) return featureSpotlightError('Step ' + (i + 1) + ' needs a title');
    if (!text) return featureSpotlightError('Step ' + (i + 1) + ' needs some text');
    if (title.length > 60) return featureSpotlightError('Step ' + (i + 1) + ': the title is too long (60 characters max)');
    if (text.length > 300) return featureSpotlightError('Step ' + (i + 1) + ': the text is too long (300 characters max)');
    steps.push({ target: target, title: title, text: text });
  }

  const store = await loadFeatureSpotlightStore(env);
  const today = todayDateString();

  // Tidy up: spotlights that went offline long ago are dropped on any
  // save, so the list can't grow forever (no separate cleanup job).
  const purgeBefore = new Date(Date.now() - FEATURE_SPOTLIGHT_PURGE_AFTER_DAYS * 86400000).toISOString().slice(0, 10);
  store.spotlights = store.spotlights.filter(function(sp) {
    return !(sp.offlineDate && sp.offlineDate < purgeBefore && sp.id !== incoming.id);
  });

  const incomingId = typeof incoming.id === 'number' ? incoming.id : null;
  const existing = incomingId !== null
    ? store.spotlights.find(function(sp) { return sp.id === incomingId; })
    : null;
  if (incomingId !== null && !existing) {
    return featureSpotlightError('That spotlight no longer exists', 404);
  }
  if (!existing && store.spotlights.length >= FEATURE_SPOTLIGHT_MAX_STORED) {
    return featureSpotlightError('Too many spotlights stored - delete an old one first');
  }

  const contentChanged = !existing || JSON.stringify(existing.steps) !== JSON.stringify(steps);
  const version = contentChanged ? store.nextVersion++ : existing.version;
  const saved = {
    id: existing ? existing.id : store.nextId++,
    name: name,
    onlineDate: onlineDate,
    offlineDate: offlineDate,
    steps: steps,
    version: version,
    updatedAt: new Date().toISOString()
  };
  if (existing) {
    store.spotlights[store.spotlights.indexOf(existing)] = saved;
  } else {
    store.spotlights.push(saved);
  }
  await saveFeatureSpotlightStore(env, store);

  return new Response(JSON.stringify({
    success: true,
    spotlight: Object.assign({}, saved, { status: featureSpotlightStatus(saved, today) })
  }), { headers: { 'Content-Type': 'application/json' } });
}

async function handleDeleteFeatureSpotlight(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return featureSpotlightError('Unauthorized', 401);
  }
  const url = new URL(request.url);
  const id = Number(url.searchParams.get('id'));
  if (!id) return featureSpotlightError('Missing spotlight id');
  const store = await loadFeatureSpotlightStore(env);
  const before = store.spotlights.length;
  store.spotlights = store.spotlights.filter(function(sp) { return sp.id !== id; });
  if (store.spotlights.length === before) {
    return featureSpotlightError('That spotlight no longer exists', 404);
  }
  await saveFeatureSpotlightStore(env, store);
  return new Response(JSON.stringify({ success: true }), {
    headers: { 'Content-Type': 'application/json' }
  });
}

// ---- YouTube live-stream detection ----
//
// A Cron Trigger (see wrangler config) calls checkAllChurchesLive() on a
// fixed schedule (proposed: every 10 minutes), independent of site
// traffic. Results are cached in KV under LIVE_STATUS_KV_KEY. Visitors'
// page loads only ever read that cache via handleGetLiveStatus() - no
// visitor page load ever triggers a real YouTube request.
//
// Detection method (confirmed empirically - see
// live-stream-detection-notes.md): fetch a channel's "/live" shorthand
// URL. If currently live, the raw HTML contains schema.org structured
// data: `<meta itemprop="isLiveBroadcast" content="True">`. If not live,
// that block is entirely absent. The canonical link and startDate are
// pulled from the same response for the video id and "live since" time.

const LIVE_STATUS_KV_KEY = 'live-status';
const LIVE_CHECK_STAGGER_STATE_KV_KEY = 'live-check-stagger-state';
// Separate from LIVE_STATUS_KV_KEY (which only ever holds the live-only
// list visitors' pins are built from) - this holds EVERY candidate's result
// from the most recent cycle, including ones that errored or simply weren't
// live, plus a rolling history of recent cycles' stats. Admin-only
// visibility, never read by the public-facing map.
const LIVE_CHECK_DEBUG_KV_KEY = 'live-check-debug';
const LIVE_CHECK_HISTORY_MAX_CYCLES = 50;
// Live, in-progress status written DURING a cycle (both cron-triggered and
// manually-triggered via "Run Check Now"), separate from
// LIVE_CHECK_DEBUG_KV_KEY (which only gets its final write once a cycle
// finishes). Lets the admin debug panel show a real, accurate progress bar
// and ETA instead of a simulated one - the panel polls this key while
// `running` is true.
const LIVE_CHECK_PROGRESS_KV_KEY = 'live-check-progress';
// Cloudflare's own Cron Events log only shows a status ("Internal Error")
// and CPU time per invocation - no way to see the actual thrown error or
// stack trace, and no click-through to one either. This key exists so an
// uncaught exception from the SCHEDULED path specifically (see the
// scheduled() handler at the bottom of this file) gets written somewhere
// an admin can actually read it, instead of only ever being visible as an
// opaque red dot in a dashboard table.
const LIVE_CHECK_LAST_ERROR_KV_KEY = 'live-check-last-error';
// Which batch's turn it is next - see LIVE_CHECK_BATCH_SIZE for the full
// reasoning behind batching itself. Just {batchIndex, updatedAt}.
const LIVE_CHECK_BATCH_STATE_KV_KEY = 'live-check-batch-state';
// The persisted source of truth for every church's most recent ACTUAL
// check result, keyed by churchId. Under batching, only one batch's worth
// of churches gets freshly checked per cycle - this is what lets every
// OTHER church still show its last known result (live/not-live/waiting)
// instead of going blank or reverting to "unknown" between its own
// batch's turns. Superseded the old approach of reading the previous
// live-status write's `live` array as the only fallback source (which
// only ever covered previously-LIVE churches) - this covers every
// church's full last-known state, live or not.
const LIVE_CHECK_MERGED_RESULTS_KV_KEY = 'live-check-merged-results';

// Public-facing concurrent-live-stream history, read by the Live Now
// pane's two charts (frontend: "Today" and rolling "Last 7 Days"). One
// sample is appended per cron cycle (see checkAllChurchesLive) using
// liveOnly.length/liveOnly's summed viewCount - the exact same data the
// pane's own live list is built from, so the chart can never disagree
// with what a visitor sees in the list itself. Samples older than
// LIVE_STREAM_STATS_RETENTION_MS are trimmed each cycle; allTimePeak is
// never trimmed and only ever moves forward. Both charts read from this
// one key - "Today" is just this array filtered client-side to the
// visitor's own local midnight-to-now, "Last 7 Days" is the whole thing -
// there's no separate storage or cron path for the two views.
const LIVE_STREAM_STATS_KV_KEY = 'live-stream-stats';
const LIVE_STREAM_STATS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Sunday / Wednesday weekly stats (Pacific-time days) - the Live Now pane's
// "Sunday" and "Wednesday" blocks. Deliberately a SEPARATE key from
// LIVE_STREAM_STATS_KV_KEY: that payload is the raw 7-day samples the two
// existing charts read, this one is a small long-lived record (the most
// recent Sunday/Wednesday's peak + 10-minute chart series, and the one
// before it's peak) that must outlive the 7-day sample window. Written by
// the cron cycle only on Pacific Sundays/Wednesdays (see weekday-stats.js
// for every rule). If the key doesn't exist yet it is backfilled from the
// stored samples, and the public endpoint does the same on the fly, so the
// section is populated on the first page load after deploy.
const LIVE_STREAM_WEEKDAY_KV_KEY = 'live-stream-weekday-records';

// Starting point for the delay between each church's fetch in a cron run.
// YouTube's anti-bot rate limiting kicks in fast on bursts of requests
// (confirmed in testing: a 429 after just a couple of fetches in quick
// succession), so checks are sent one at a time with a gap instead of all
// at once via Promise.all.
//
// IMPORTANT: there is no published, trustworthy number for "how much delay
// is enough" - this isn't a documented rate limit, it's anti-bot heuristics
// on YouTube's end, and Cloudflare Workers share a small pool of egress IPs
// across ALL Workers customers (confirmed via Cloudflare's own community
// forum), so the threshold that matters isn't just our own request rate -
// it includes however much other, unrelated traffic happens to be sharing
// our egress IP at a given moment. No fixed constant can be "correct" for
// that. So instead of guessing a single number, the delay is adaptive: it
// grows automatically when a cycle sees rate-limit errors, and eases back
// down slowly during clean runs. Bounds below are the starting guess and
// the safety ceiling, not a claim about the true threshold.
// Floor was 1000ms originally; confirmed clean across three separate
// production tests (500ms/750ms/1000ms, all with a 150-church batch) that
// pace itself doesn't matter within this range - what actually causes
// failures is checking too MANY churches in one cycle (see
// LIVE_CHECK_BATCH_SIZE below), not how fast each request goes. Lowered
// the floor to the fastest value actually tested clean, rather than
// leaving the old, now-disproven 1000ms guess in place.
const LIVE_CHECK_STAGGER_MIN_MS = 500;
const LIVE_CHECK_STAGGER_MAX_MS = 8000;
const LIVE_CHECK_STAGGER_DEFAULT_MS = 500;
const LIVE_CHECK_STAGGER_GROWTH_FACTOR = 2;   // applied on a bad cycle
const LIVE_CHECK_STAGGER_DECAY_FACTOR = 0.9;  // applied on a fully clean cycle
const LIVE_CHECK_ERROR_RATE_THRESHOLD = 0.15; // >15% errored triggers growth

// If a single fetch gets rate-limited (429) or otherwise fails, retry once
// after a short pause before giving up on that church for this cycle.
const LIVE_CHECK_RETRY_DELAY_MS = 1500;

// Diagnostic-only: when a church comes back isLive:true but BOTH the
// original fetch and the videoId-retry (below) fail to find a videoId, we
// don't actually know what YouTube served us instead - only that our
// regexes didn't match anything. Purely diagnostic - never read by
// anything that affects live-status results, so a failure to write it is
// always safe to ignore.
//
// IMPORTANT (confirmed in production, 2026-09, across two attempts at
// this): capturing a raw PREFIX of the page - first the first 4000
// characters, then (when that proved to just be YouTube's own
// boilerplate script/error-handler code, identical on every page whether
// live or not) raised to 500,000 characters - still wasn't enough. A real
// capture at the 500,000-character cap turned out to have landed entirely
// inside YouTube's own feature-flag/experiments blob (a huge, effectively
// unbounded list of internal flag NAMES like "web_enable_canonical_url_
// manager":true - confirmed by inspecting the actual capture: every
// "canonical" match in it was one of THESE, not a real <link
// rel="canonical"> tag). No fixed prefix size can be trusted to get past
// this, since the blob's size isn't something we control or can predict.
//
// So instead of capturing a prefix at all, findLiveCheckDiagnosticLandmarks
// (below) searches the FULL html string - however large - for the exact
// handful of fields checkChurchLive's own regexes depend on, and only the
// small snippet of context around whichever ones are actually FOUND gets
// stored. This can never be defeated by page size, and stays small
// regardless, so the sample cap can be generous again.
const LIVE_CHECK_DEBUG_SAMPLES_KV_KEY = 'live-check-debug-samples';
const LIVE_CHECK_DEBUG_SAMPLES_MAX = 15; // oldest dropped once exceeded
// Small - just enough to eyeball whether the page even looks like a
// normal YouTube page at all (e.g. spotting a consent/interstitial page,
// which would look completely different from the very first characters).
const LIVE_CHECK_DEBUG_PREFIX_CHARS = 2000;
// How much surrounding context to keep around each landmark match found
// by findLiveCheckDiagnosticLandmarks - enough to read the real tag/JSON
// shape, not so much it drags in unrelated neighboring content.
const LIVE_CHECK_DEBUG_LANDMARK_BEFORE_CHARS = 150;
const LIVE_CHECK_DEBUG_LANDMARK_AFTER_CHARS = 350;

// Diagnostic-only. Searches the given (full-size, unmodified) HTML string
// for the specific fields checkChurchLive's own detection logic checks
// for, plus a couple of looser/broader variants of the same fields, so we
// can tell "the field is genuinely absent from this response" apart from
// "the field is there, just not in the exact shape our regex expects."
// Returns an object keyed by field name, each either {found:false} or
// {found:true, snippet} with a small window of surrounding text.
function findLiveCheckDiagnosticLandmarks(html) {
  const checks = [
    // Exact patterns checkChurchLive itself uses:
    { key: 'canonicalLink', pattern: /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([^"&]+)"/ },
    { key: 'videoDetailsWithVideoId', pattern: /"videoDetails":\{"videoId":"([a-zA-Z0-9_-]{11})"/ },
    { key: 'isLiveBroadcastMeta', pattern: /<meta itemprop="isLiveBroadcast" content="True">/i },
    // Looser variants - present without the exact shape we require would
    // mean the FIELD is there but our specific regex is what's failing,
    // a meaningfully different finding from the field being absent.
    { key: 'videoDetailsKeyPresentLoose', pattern: /"videoDetails":\{/ },
    { key: 'liveBroadcastDetailsPresent', pattern: /"liveBroadcastDetails":\{/ },
    { key: 'itemPropIdentifierMeta', pattern: /<meta itemprop="identifier" content="([^"]*)">/ },
    // Confirms whether YouTube's larger per-video data blocks are even
    // present in the response at all, regardless of their contents.
    { key: 'ytInitialPlayerResponsePresent', pattern: /ytInitialPlayerResponse\s*=/ },
    { key: 'ytInitialDataPresent', pattern: /ytInitialData\s*=/ },
    // Added alongside the "live but missing metadata" capture case (see
    // checkChurchLive below) - once videoId started resolving via a
    // buried/unusual location instead of going missing outright, the open
    // question became whether title/description/startDate are ALSO
    // sitting somewhere unusual, or genuinely gone from this page shape.
    { key: 'ogTitleMetaPresent', pattern: /<meta property="og:title" content="[^"]*">/ },
    { key: 'ogDescriptionMetaPresent', pattern: /<meta property="og:description" content="[^"]*">/ },
    { key: 'shortDescriptionKeyPresentLoose', pattern: /"shortDescription":/ },
    { key: 'startTimestampKeyPresentLoose', pattern: /"startTimestamp":/ },
    { key: 'startedStreamingPhrasePresent', pattern: /Started streaming/ }
  ];
  const landmarks = {};
  checks.forEach(function(c) {
    const match = html.match(c.pattern);
    if (match) {
      const start = Math.max(0, match.index - LIVE_CHECK_DEBUG_LANDMARK_BEFORE_CHARS);
      landmarks[c.key] = { found: true, snippet: html.slice(start, match.index + LIVE_CHECK_DEBUG_LANDMARK_AFTER_CHARS) };
    } else {
      landmarks[c.key] = { found: false };
    }
  });
  return landmarks;
}

// Diagnostic-only, and deliberately NOT anchored to "videoDetails" (unlike
// videoDetailsWithVideoId above) - a live broadcast's real videoDetails
// object may simply have different keys before videoId, or be shaped
// differently altogether, which would silently defeat an anchored regex
// even though a real videoId is sitting right there. This instead finds
// EVERY bare "videoId":"..." occurrence anywhere in the page - recommended
// videos, chat replies, and the actual broadcast's own entry all use this
// same shape - so we can see every candidate and its surrounding context,
// rather than betting everything on one specific nesting. Capped so a
// page with many unrelated videoId references (e.g. a sidebar of
// recommended videos) can't blow up the stored sample.
const LIVE_CHECK_DEBUG_MAX_VIDEOID_OCCURRENCES = 15;
function findAllVideoIdOccurrences(html) {
  const pattern = /"videoId":"([a-zA-Z0-9_-]{11})"/g;
  const occurrences = [];
  let match;
  while ((match = pattern.exec(html)) !== null && occurrences.length < LIVE_CHECK_DEBUG_MAX_VIDEOID_OCCURRENCES) {
    const start = Math.max(0, match.index - LIVE_CHECK_DEBUG_LANDMARK_BEFORE_CHARS);
    occurrences.push({
      videoId: match[1],
      snippet: html.slice(start, match.index + LIVE_CHECK_DEBUG_LANDMARK_AFTER_CHARS)
    });
  }
  return occurrences;
}

// Shared by checkChurchLive's own staleness guards AND checkAllChurchesLive's
// unresolved-live tracking below (see there for why a second, cross-cycle
// mechanism is needed for churches whose pages come back with no startDate
// at all). Hoisted to module scope rather than left local to
// checkChurchLive so both places agree on the exact same thresholds.
const LIVE_CHECK_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours - hard ceiling
const LIVE_CHECK_SOFT_DURATION_CAP_MS = 4 * 60 * 60 * 1000; // 4 hours - soft cap, only cuts off a low-audience stream
const LIVE_CHECK_MIN_REAL_AUDIENCE = 2; // "1 watching" is just our own check hitting the page

// Checks run strictly one at a time in a loop (see checkAllChurchesLive),
// so a single slow-to-respond page stalls every church behind it, not just
// itself - confirmed in production with an international channel (Calvary
// Chapel West Tokyo) that hung far longer than the ~0.3-1.3s every other
// church's fetch was taking, holding up the whole cycle. Nothing was
// bounding how long a single fetch() was allowed to hang, so this caps it -
// well above any real successful response seen so far, but short enough
// that one slow church can't meaningfully delay everyone else's freshness.
// A timeout here is treated exactly like any other fetch failure (retried
// once, then falls back to last-known-good data) - see fetchLivePage below.
const LIVE_CHECK_FETCH_TIMEOUT_MS = 10000;

// Confirmed in production, across a full night of testing: cycles
// checking around 155-162+ churches in one invocation fail 100% of the
// time (one church hangs for many minutes, well past its own per-church
// timeout budget), regardless of how the stagger delay between churches
// is tuned - 500ms, 750ms, 1000ms, and 1800ms were all tested. But 150
// churches in one invocation, at any of those same stagger values, passed
// 100% of the time across many consecutive cycles. That points at a
// request-COUNT ceiling (most likely YouTube's own anti-bot detection),
// not a pace/rate one - so the real fix is keeping any single cycle's
// request count safely under that line, not adjusting speed.
//
// IMPORTANT UPDATE: that night-time testing was done with few or no
// churches actually live. Confirmed in production on a heavy Sunday
// morning (many churches simultaneously live) that 150 was NOT safe
// under real load: cycles ran the full length of a generously-raised
// overlap guard (20 minutes - see LIVE_CHECK_OVERLAP_GUARD_MS) and still
// only reached 100-128 of 150 churches, never completing, 100% of the
// time for over an hour straight. So the original 150 ceiling was really
// "150 not-live/fast churches," not "150 churches regardless of how many
// are actually live" - an actually-live church's page apparently takes
// meaningfully longer to fetch/parse than a not-live one, and enough of
// those clustered in one batch compounds far past what any reasonable
// guard window can absorb. Cut substantially (150 -> 50) to restore a
// safe margin under real Sunday-morning load, not just the quiet-night
// case this was originally tuned for. Trade-off: each church's own
// freshness cadence stretches from ~2 batches (roughly 20 min full
// rotation) to ~6 batches (roughly 60 min) at 293 total churches - a
// real cost, but a live indicator that's an hour stale beats one that
// hasn't updated all morning because the whole system is stuck retrying
// batch 1 forever.
//
// This is what actually replaces the old single-pass-over-everyone
// design: instead of one cycle trying to check every eligible church,
// the eligible list is split into batches of this size, and each cron
// tick checks ONE batch, rotating to the next on the following tick (see
// loadBatchState/LIVE_CHECK_BATCH_STATE_KV_KEY below). A church not in
// this cycle's batch keeps showing its last known result (see
// LIVE_CHECK_MERGED_RESULTS_KV_KEY below) rather than going blank, so the
// public site always reflects every church's most recent real check -
// just on a rotating cadence (roughly batchCount x 10 minutes per church)
// instead of every single cycle. This also scales automatically as more
// churches are added: batch COUNT grows on its own (ceil(total / this
// value)), so this number shouldn't need to change just because the
// church list grows - only if the actual safe-count ceiling turns out to
// be different from ~50 under real live-heavy load.
const LIVE_CHECK_BATCH_SIZE = 50;

// How often a cycle saves its progress record (what the Live Debug panel's
// progress bar and "checking <church>" text read). It used to be saved after
// EVERY church - about 50 KV writes per 2-minute cycle, which was most of the
// account's KV writes and pushed the monthly total past the 1M included
// (2026-10: 1.16M, a $5.00 overage). Now it is saved at the start, after every
// Nth church, and at the end - about 6 writes per cycle. The start and end
// writes (the running:true / running:false markers the overlap guard and the
// "stalled cycle" check rely on) are unchanged; if a cycle throws, the finally
// block still saves the exact count it reached. Set to 1 to restore the old
// every-church behavior.
const LIVE_CHECK_PROGRESS_WRITE_EVERY = 10;

// If a previous cycle's progress record still says running:true and was
// started more recently than this, a new cron tick skips its run rather
// than starting a second, overlapping invocation on top of it. There is
// no actual overlap-prevention lock in this codebase (confirmed and
// intentionally ruled out early in this debugging effort, when the
// working theory was a STUCK lock silently blocking every future tick -
// see Live-Check-Debug.md step #5). The problem turned out to be the
// opposite: with no lock of any kind, nothing stops Cloudflare's cron
// (which starts each scheduled() invocation independently, without
// waiting for the previous one to finish - confirmed via Cloudflare's
// own docs) from piling a second full cycle on top of a first one that's
// still legitimately in progress, especially if a cycle runs anywhere
// close to the full 10-minute gap between ticks.
//
// Originally set to 8 minutes, comfortably above the ~5 minute duration a
// normal clean cycle took in testing - but that testing happened with
// few or no churches actually live at once. Confirmed in production on a
// Sunday morning with many churches simultaneously live: real cycles ran
// long enough to cross 8 minutes (91-96% through the batch, never
// finishing), so every next cron tick saw "still running" and killed it
// as presumed-dead, restarting the SAME batch from zero - which then hit
// the same slowdown and got killed again, forever, all morning, without
// ever once actually completing. Raised well above the 10-minute cron
// interval so a cycle that's merely slow (not actually wedged) gets the
// runway to finish for real. Trade-off: a truly wedged cycle (crashed,
// hung forever) now takes up to ~2 missed cron ticks to recover instead
// of ~1 - an acceptable cost against the alternative of never finishing
// under real Sunday-morning load.
//
// This is a best-effort heuristic, not a hard distributed lock - KV
// doesn't offer atomic compare-and-swap, so two invocations checking this
// within the same instant could theoretically still both proceed. That's
// an acceptable, rare edge case; it doesn't need to be airtight to fix
// the actual pattern being seen (every-10-minutes pileup), just to stop
// the common case.
const LIVE_CHECK_OVERLAP_GUARD_MS = 20 * 60 * 1000; // 20 minutes

function sleep(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

// Records a visible marker in the debug history when the overlap guard
// (see LIVE_CHECK_OVERLAP_GUARD_MS below) decides a previous cycle has
// been running too long to plausibly still be legitimate, and is about
// to let a fresh cycle start anyway. Without this, an overridden stall
// just leaves a silent, unexplained gap in the "Recent Cycles" trend -
// exactly the kind of gap that made earlier stalls hard to diagnose from
// the debug panel alone. This makes the event itself show up as its own
// row instead of something that has to be inferred from timestamps.
// Best-effort: a failed write here should never block the new cycle from
// starting - see the try/catch at the call site.
async function recordStalledCycleNote(env, progress, elapsedMs) {
  const debugRaw = await env.CHURCHES_KV.get(LIVE_CHECK_DEBUG_KV_KEY);
  let debugPrevious = { history: [] };
  if (debugRaw) {
    try {
      const parsed = JSON.parse(debugRaw);
      if (parsed) debugPrevious = parsed;
    } catch (err) {
      // Fall through to the empty default above.
    }
  }
  const history = Array.isArray(debugPrevious.history) ? debugPrevious.history : [];
  history.push({
    checkedAt: new Date().toISOString(),
    stalledPreviousCycle: true,
    previousStartedAt: progress.startedAt,
    previousCompletedCount: typeof progress.completedCount === 'number' ? progress.completedCount : null,
    previousTotalCandidates: typeof progress.totalCandidates === 'number' ? progress.totalCandidates : null,
    previousChurchName: progress.currentChurchName || null,
    previousBatchIndex: typeof progress.batchIndex === 'number' ? progress.batchIndex : null,
    previousBatchCount: typeof progress.batchCount === 'number' ? progress.batchCount : null,
    stuckForMs: elapsedMs
  });
  while (history.length > LIVE_CHECK_HISTORY_MAX_CYCLES) history.shift();
  // Object.assign preserves latestCycle (the last real completed cycle's
  // full summary) untouched - this note only ever appends to history,
  // never overwrites the "what actually happened last" section the rest
  // of the debug panel reads from.
  await env.CHURCHES_KV.put(LIVE_CHECK_DEBUG_KV_KEY, JSON.stringify(Object.assign({}, debugPrevious, { history: history })));
}

// Diagnostic-only capture (see LIVE_CHECK_DEBUG_SAMPLES_KV_KEY above) for
// two distinct failure shapes checkChurchLive can hit: "isLive:true but no
// videoId, even after the retry" (reason: 'no-videoid') and "isLive:true,
// videoId DID resolve, but title/description/startDate are still missing"
// (reason: 'live-but-missing-metadata'). Stores a truncated snippet of the
// raw HTML plus landmark/videoId-occurrence scans, so the debug panel can
// show whether YouTube served a normal-but-incomplete page (some other
// metadata still present, just not the fields we check) or something else
// entirely (e.g. a consent/interstitial page with almost nothing on it).
//
// IMPORTANT: this used to do its own KV read-modify-write on every single
// call. With 'live-but-missing-metadata' capturing on nearly every live
// church (a much higher-volume trigger than the no-videoid case this was
// originally built for), that meant one KV write per affected church per
// cycle - confirmed to risk Cloudflare KV's per-key write-rate limit under
// real Sunday-morning load with many churches live at once. This now just
// pushes into an in-memory array for the current cycle; the actual KV
// write happens exactly once per cycle, in flushLiveCheckDebugSamples
// below, called after checkAllChurchesLive's loop finishes. No I/O here
// means nothing to await and nothing that can throw from KV itself, but
// this still stays wrapped in try/catch - diagnostic capture failing is
// never allowed to break the actual live check.
function recordLiveCheckDebugSample(pendingDebugSamples, sample) {
  try {
    if (Array.isArray(pendingDebugSamples)) {
      pendingDebugSamples.push(Object.assign({ capturedAt: new Date().toISOString() }, sample));
    }
  } catch (err) {
    // Diagnostic capture failing is never allowed to break the actual
    // live check - swallow it.
  }
}

// The single, once-per-cycle KV read-modify-write that actually persists
// whatever recordLiveCheckDebugSample collected into pendingDebugSamples
// during this cycle's checkChurchLive calls (see the batching note above).
// Best-effort, same as the old per-call version: a lost write under rare
// concurrent access is acceptable here - this never affects what the
// public site shows, only the admin debug panel's sample history.
async function flushLiveCheckDebugSamples(env, pendingDebugSamples) {
  if (!pendingDebugSamples || !pendingDebugSamples.length) return;
  try {
    const raw = await env.CHURCHES_KV.get(LIVE_CHECK_DEBUG_SAMPLES_KV_KEY);
    let samples = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) samples = parsed;
      } catch (err) {
        // Corrupt/unexpected value - start fresh rather than throwing.
      }
    }
    samples = samples.concat(pendingDebugSamples);
    while (samples.length > LIVE_CHECK_DEBUG_SAMPLES_MAX) samples.shift();
    await env.CHURCHES_KV.put(LIVE_CHECK_DEBUG_SAMPLES_KV_KEY, JSON.stringify(samples));
  } catch (err) {
    // Diagnostic capture failing is never allowed to break the actual
    // live check - swallow it.
  }
}

async function loadStaggerState(env) {
  const raw = await env.CHURCHES_KV.get(LIVE_CHECK_STAGGER_STATE_KV_KEY);
  if (!raw) return { staggerMs: LIVE_CHECK_STAGGER_DEFAULT_MS };
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed.staggerMs === 'number' && !isNaN(parsed.staggerMs)) {
      return parsed;
    }
  } catch (err) {
    // Fall through to default on any parse issue - safer to under-guess
    // than to carry forward corrupted state.
  }
  return { staggerMs: LIVE_CHECK_STAGGER_DEFAULT_MS };
}

// Which batch (see LIVE_CHECK_BATCH_SIZE) gets checked THIS cycle. Starts
// at 0 and rotates forward by one each cycle, wrapping back to 0 once
// every batch has had a turn - see checkAllChurchesLive for exactly how
// the effective index is computed (it's taken modulo the CURRENT batch
// count, not just incremented blindly, so this stays valid even if the
// church list grows/shrinks enough to change how many batches there are
// between one cycle and the next).
async function loadBatchState(env) {
  const raw = await env.CHURCHES_KV.get(LIVE_CHECK_BATCH_STATE_KV_KEY);
  if (!raw) return { batchIndex: 0 };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.batchIndex === 'number' && !isNaN(parsed.batchIndex)) {
      return parsed;
    }
  } catch (err) {
    // Fall through to default on any parse issue.
  }
  return { batchIndex: 0 };
}

// The full map of every church's last actually-checked result, keyed by
// churchId (see LIVE_CHECK_MERGED_RESULTS_KV_KEY above for why this
// exists). Defaults to an empty map - meaning every church starts out as
// "never checked yet" until its batch's first turn comes around, which
// resolves itself naturally within one full rotation after a fresh
// deploy or the first time a new church is added.
async function loadMergedResults(env) {
  const raw = await env.CHURCHES_KV.get(LIVE_CHECK_MERGED_RESULTS_KV_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    // Fall through to an empty map on any parse issue - worst case, every
    // church looks "never checked" until its next batch turn, rather than
    // crashing the cycle over old corrupted state.
  }
  return {};
}

// Adjusts the stagger delay based on how the just-finished cycle went, and
// persists it for the next cron run to read. Errs on the side of caution:
// growth is faster (2x) than decay (0.9x), so a single bad cycle raises
// the delay noticeably, while trust is rebuilt gradually only after
// several fully clean cycles in a row.
function nextStaggerMs(currentMs, checked, errored) {
  if (checked === 0) return currentMs;
  const errorRate = errored / checked;
  let next = currentMs;
  if (errorRate > LIVE_CHECK_ERROR_RATE_THRESHOLD) {
    next = currentMs * LIVE_CHECK_STAGGER_GROWTH_FACTOR;
  } else if (errorRate === 0) {
    next = currentMs * LIVE_CHECK_STAGGER_DECAY_FACTOR;
  }
  // Otherwise (some errors, but under the threshold): hold steady rather
  // than adjusting on a small, possibly-noisy sample.
  return Math.max(LIVE_CHECK_STAGGER_MIN_MS, Math.min(LIVE_CHECK_STAGGER_MAX_MS, Math.round(next)));
}

// Accepts whatever format an admin pasted into youtubeUrl - a bare
// @handle URL, a /streams URL, a /videos URL, a /live URL, or a
// /channel/UC... URL - and returns the correct "/live" URL to check.
//
// Confirmed in production: an admin-entered URL that already ended in
// /live (e.g. https://m.youtube.com/@somechannel/live) wasn't recognized
// by the strip list below, which only handled /streams, /videos,
// /featured, /community, /about - so it fell through untouched and then
// got a SECOND /live appended, producing a malformed
// .../live/live path. That one church consistently behaved differently
// from every other candidate in the list (the same church stalling out
// repeatedly, rather than a rotating cast) - a strong sign this was about
// its specific stored URL, not scale or list position. Adding "live" to
// the strip list makes this function idempotent - safe to call on a URL
// that's already correctly formatted, not just ones that need a /live
// suffix added.
function buildLiveCheckUrl(youtubeUrl) {
  let url = youtubeUrl.trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  url = url.replace(/\/(streams|videos|featured|community|about|live)\/?$/i, '');
  url = url.replace(/\/+$/, '');
  return url + '/live';
}

async function fetchLivePage(liveUrl) {
  // Deliberately NOT identifying as a bot here (the old User-Agent literally
  // said "CCAFinderBot") - confirmed in production that YouTube can serve a
  // stripped-down page (missing meta tags AND the videoDetails JSON we fall
  // back to) to requests that don't look like a real browser, even for a
  // channel whose real page has everything. Using a realistic browser UA
  // plus the Accept headers a real browser sends isn't an attempt to
  // deceive anyone about what this is - it's a publicly viewable page - it
  // just avoids opting INTO a reduced-content path that only exists for
  // actual bot traffic.
  const controller = new AbortController();
  const timeoutId = setTimeout(function() { controller.abort(); }, LIVE_CHECK_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(liveUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error('Live page fetch failed with status ' + response.status);
    }
    // IMPORTANT: response.text() reads and buffers the ENTIRE response
    // body - this is a separate operation from fetch() itself resolving,
    // which only means headers arrived. Confirmed in production: churches
    // hanging for 5+ minutes at a time, well past the 10s timeout, with
    // fetch() apparently having already resolved - the previous version
    // of this function cleared the timeout in a finally block wrapping
    // ONLY the fetch() call above, which meant the timeout was already
    // disarmed by the time response.text() ran, leaving the body-read
    // phase completely unbounded (e.g. a connection that opens fine but
    // then trickles data in very slowly, or stalls partway through).
    // Awaiting response.text() inside this same try, with the timeout not
    // cleared until the finally block below, keeps the ENTIRE
    // connect-plus-read under one shared budget instead of just the
    // connect phase.
    return await response.text();
  } catch (err) {
    // AbortController rejects with a generic "AbortError", not anything
    // that mentions a timeout - rethrow with a clearer message since this
    // error can end up in the debug panel where "aborted" alone wouldn't
    // tell an admin what actually happened.
    if (err.name === 'AbortError') {
      throw new Error('Live page fetch timed out after ' + LIVE_CHECK_FETCH_TIMEOUT_MS + 'ms');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Wraps fetchLivePage with a single retry after a short backoff. Most
// failures here are transient YouTube rate-limiting (429s), not permanent
// errors, so one retry recovers the majority of cases without materially
// slowing down the cron run.
async function fetchLivePageWithRetry(liveUrl) {
  try {
    return await fetchLivePage(liveUrl);
  } catch (err) {
    await sleep(LIVE_CHECK_RETRY_DELAY_MS);
    return fetchLivePage(liveUrl);
  }
}

async function checkChurchLive(youtubeUrl, env, churchId, churchName, pendingDebugSamples) {
  const liveUrl = buildLiveCheckUrl(youtubeUrl);
  const html = await fetchLivePageWithRetry(liveUrl);

  // IMPORTANT: itemprop="isLiveBroadcast" (schema.org) turned out to mark
  // "this video is a livestream-type broadcast" as a category - true for
  // scheduled/upcoming streams and old past broadcasts too, NOT just
  // ones airing right now. Confirmed via real production false positives
  // (churches with startDate days in the future, and years-old test
  // videos, both showing isLiveBroadcast=True). The stricter, real-time
  // signal is the internal videoDetails JSON field below, which was
  // verified via actual diffed LIVE vs NOT-LIVE test files to be
  // completely ABSENT (not just false) on a genuinely not-live page.
  // IMPORTANT: "isLive":true (checked below) is present on BOTH a
  // genuinely-airing page AND a "waiting for the stream to start" page -
  // confirmed via real diffed test files (see YOUTUBE_LIVE_PAGE_WAITING
  // vs YOUTUBE_LIVE_PAGE_NOT_WAITING) that it appears inside the SAME
  // videoViewCountRenderer block either way. The one reliable difference
  // is what that block's viewer-count text actually SAYS:
  //   genuinely live:  "runs":[{"text":"36"},{"text":" watching now"}]
  //   waiting/scheduled: "runs":[{"text":"1 waiting"}]
  // So this check runs FIRST, ahead of the generic isLive gate below,
  // and short-circuits to 'waiting' on its own terms rather than relying
  // on isLive to have already ruled it out (it can't - both say true).
  // Confirmed in production this was leaking scheduled-but-not-yet-started
  // churches into the public Live Now list as if they were genuinely
  // airing (e.g. Calvary Chapel OKC, matched against a real listener
  // waiting-room count of 1, not actual concurrent viewers).
  const waitingViewCountMatch = html.match(/"videoViewCountRenderer":\{"viewCount":\{"runs":\[\{"text":"\d+\s*waiting"\}\]/);
  if (waitingViewCountMatch) {
    // scheduledStartTime is Unix epoch SECONDS as a string (confirmed in
    // production, inside a playerOverlayVideoDetailsRenderer/
    // StreamOfflineSlateRenderer block) - NOT the same format as the
    // itemprop="startDate"/liveBroadcastDetails ISO-string sources used
    // as a fallback below, so it needs converting to line up with how
    // startDate is used elsewhere (new Date(startDate)).
    const scheduledStartTimeMatch = html.match(/"scheduledStartTime":"(\d+)"/);
    let waitingStartDate = null;
    if (scheduledStartTimeMatch) {
      const asDate = new Date(Number(scheduledStartTimeMatch[1]) * 1000);
      if (!isNaN(asDate.getTime())) waitingStartDate = asDate.toISOString();
    }
    if (!waitingStartDate) {
      // Fall back to the same sources the below-the-fold "isLive:true in
      // the future" branch uses, in case a waiting page ever lacks its
      // own slateRenderer for some reason.
      const fallbackStartDateMetaMatch = html.match(/itemprop="startDate" content="([^"]+)"/);
      const fallbackStartDateJsonMatch = html.match(/"liveBroadcastDetails":\{"isLiveNow":true,"startTimestamp":"([^"]+)"/);
      waitingStartDate = fallbackStartDateMetaMatch ? fallbackStartDateMetaMatch[1] : (fallbackStartDateJsonMatch ? fallbackStartDateJsonMatch[1] : null);
    }

    // IMPORTANT (confirmed via a real production side-by-side comparison,
    // Calvary Boise vs. Calvary Chapel Salmon): scheduledStartTime above
    // is NOT reliably "the next time this church goes live" - it turned
    // out to just be whatever value was last present in that slate
    // renderer, which for most churches most of the time is a stale
    // leftover from months or years ago (Salmon's was 2,211 hours in the
    // PAST at the time this was checked). YouTube's own human-readable
    // countdown text is no better - it confidently said "a few moments"
    // for that same 3-months-overdue value, so display text can't be
    // used as a sanity check either.
    //
    // What actually distinguishes the two cases: this SEPARATE field,
    // `liveBroadcastDetails`, which sits in the page's standard video-
    // metadata block rather than a UI-rendering component. For Boise (a
    // genuinely upcoming stream), it was
    // `{"isLiveNow":false,"startTimestamp":"<ISO date>"}` - the ISO value
    // agreed exactly with scheduledStartTime's own epoch value once
    // converted, cross-validating each other. For Salmon (stale), it was
    // JUST `{"isLiveNow":false}` - no startTimestamp key at all. So its
    // presence/absence, not a "does this date look sane" guess, is the
    // signal: only trust a next-live-service time when this field is
    // actually there.
    const confirmedUpcomingMatch = html.match(/"liveBroadcastDetails":\{"isLiveNow":false,"startTimestamp":"([^"]+)"\}/);
    const confirmedUpcomingStart = confirmedUpcomingMatch ? confirmedUpcomingMatch[1] : null;

    const waitingCanonicalMatch = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([^"&]+)"/);
    const waitingVideoIdJsonMatch = html.match(/"videoDetails":\{"videoId":"([a-zA-Z0-9_-]{11})"/);
    const waitingTitleMetaMatch = html.match(/<meta property="og:title" content="([^"]*)">/);
    const waitingDescriptionMetaMatch = html.match(/<meta property="og:description" content="([^"]*)">/);
    const waitingAuthorMatch = html.match(/"author":"([^"]*)"/);

    return {
      isLive: false,
      status: 'waiting',
      videoId: waitingCanonicalMatch ? waitingCanonicalMatch[1] : (waitingVideoIdJsonMatch ? waitingVideoIdJsonMatch[1] : null),
      startDate: waitingStartDate,
      confirmedUpcomingStart: confirmedUpcomingStart,
      title: waitingTitleMetaMatch ? decodeEntities(waitingTitleMetaMatch[1]) : null,
      description: waitingDescriptionMetaMatch ? decodeEntities(waitingDescriptionMetaMatch[1]) : null,
      author: waitingAuthorMatch ? waitingAuthorMatch[1] : null
    };
  }

  const isLive = html.includes('"isLive":true');
  if (!isLive) return { isLive: false, status: 'not_live' };

  // Loosely matched on purpose: only require the href value itself, not an
  // exact immediate ">" after it. YouTube's markup for this tag isn't
  // perfectly consistent across channels/pages (self-closing "/>", other
  // attributes after href, etc.) - a stricter match here was silently
  // failing for at least one real church's page, leaving videoId null and
  // producing a broken thumbnail on the frontend even though the church
  // really was live.
  // Loosely matched on purpose: only require the href value itself, not an
  // exact immediate ">" after it. YouTube's markup for this tag isn't
  // perfectly consistent across channels/pages (self-closing "/>", other
  // attributes after href, etc.).
  const canonicalMatch = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([^"&]+)"/);
  const startDateMetaMatch = html.match(/itemprop="startDate" content="([^"]+)"/);
  const titleMetaMatch = html.match(/<meta property="og:title" content="([^"]*)">/);
  const descriptionMetaMatch = html.match(/<meta property="og:description" content="([^"]*)">/);
  const authorMatch = html.match(/"author":"([^"]*)"/);
  const uploadDateMetaMatch = html.match(/itemprop="(?:datePublished|uploadDate)" content="([^"]+)"/);

  // IMPORTANT: this is NOT the same field as a bare "viewCount":"N" match
  // would find - that pattern hits videoDetails.viewCount, which is the
  // video's lifetime/cumulative view count (confirmed in production: it
  // climbs indefinitely across a broadcast - one church showed 549 there
  // while the real concurrent audience was 23). The actual live
  // concurrent-viewer count lives in a completely different, deeper part
  // of the page - videoPrimaryInfoRenderer's own viewCount block.
  //
  // The "runs" array's internal shape varies between videos/sessions -
  // confirmed in production BOTH of these are real:
  //   "runs":[{"text":"1 watching now"}]              (one combined run)
  //   "runs":[{"text":"36"},{"text":" watching now"}]  (split into two)
  // An earlier version of this regex assumed exactly one run and silently
  // failed to match the split-run shape at all, leaving viewCount null
  // for a genuinely live, real church. Matching one-or-more
  // {"text":"..."} entries (rather than assuming a fixed count) handles
  // both. Anchored on the "isLive":true co-occurring in the SAME nested
  // object (not just "originalViewCount" alone) specifically to avoid
  // matching a similar-looking renderer for an unrelated recommended/
  // sidebar video elsewhere on the page - same anchoring discipline
  // already used for the videoId match above, for the same reason.
  //
  // UPDATE 2026-11-15: the single regex that used to be here (it required
  // "originalViewCount" immediately after "isLive":true) silently stopped
  // matching around Nov 9-10 2026 when YouTube added extra fields between
  // them, so every viewCount became null. The reading now lives in
  // src/youtube-viewers.js as a tolerant reader (same anchoring, three
  // fallbacks) - see the comment there and live-stream-detection-notes.md
  // section 10. Returns a number or null, exactly as the old code did.
  const concurrentViewers = extractConcurrentViewers(html);

  // Fallback source: the page's embedded videoDetails/microformat JSON.
  // Confirmed via a real production case (Calvary Chapel Gresham) where the
  // <meta>/<link>/itemprop tags above were ALL absent, yet the church was
  // genuinely live - author (matched above via its own JSON field) still
  // came through fine, meaning this JSON blob was present and reliable even
  // though the page's <head> tags weren't. "videoId" is consistently the
  // first key inside the videoDetails object, so anchoring on that object
  // (rather than a bare "videoId" match, which could hit an unrelated
  // recommended-video ID elsewhere on the page) keeps this specific to the
  // actual broadcast.
  const videoIdJsonMatch = html.match(/"videoDetails":\{"videoId":"([a-zA-Z0-9_-]{11})"/);
  const titleJsonMatch = html.match(/"videoDetails":\{"videoId":"[a-zA-Z0-9_-]{11}","title":"((?:[^"\\]|\\.)*)"/);
  const descriptionJsonMatch = html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
  const startDateJsonMatch = html.match(/"liveBroadcastDetails":\{"isLiveNow":true,"startTimestamp":"([^"]+)"/);
  const uploadDateJsonMatch = html.match(/"publishDate":"([^"]+)"/);

  // Second fallback source, for a page shape where even the videoDetails
  // JSON above is entirely absent (confirmed in production, 2026-09,
  // Golgota Delpest: canonical link, videoDetails-with-videoId, and every
  // other field this function normally relies on were ALL missing, yet
  // the page plainly had a live broadcast on it). Diagnosed via the admin
  // debug panel's "every videoId in the page" search: the page had
  // several different videoId values, but only one - tagged
  // updatedMetadataEndpoint - stayed IDENTICAL across two fetches a
  // second and a half apart, and was independently confirmed against the
  // real /live page's own videoId. Every OTHER occurrence was a
  // recommended/autoplay-next suggestion (tracking param decodes to
  // "related-auto") that changed between the two fetches - exactly the
  // kind of unrelated match a bare "videoId" search would risk grabbing.
  // updatedMetadataEndpoint is YouTube's live viewer-count refresh
  // mechanism, which only exists for the video actually being watched -
  // a suggested/related video has no reason to need one - so anchoring on
  // it keeps this specific to the real broadcast the same way the
  // videoDetails anchor above does for the shape it covers.
  const updatedMetadataVideoIdMatch = html.match(/"updatedMetadataEndpoint":\{"videoId":"([a-zA-Z0-9_-]{11})"/);

  // Third fallback source for TITLE only, for the page shape confirmed in
  // production (2026-09, live-but-missing-metadata diagnostic samples,
  // Calvary Chapel Romoland and Calvary Chapel Edmonds) where videoDetails
  // no longer has a bare "videoId"/"title" pair at all - it's nested one
  // level deeper, inside playerOverlayVideoDetailsRenderer, which is a
  // completely different shape than titleJsonMatch above anchors on. Only
  // consulted when the primary og:title/videoDetails.title sources below
  // both come up empty - see the `title` assignment below.
  const titleOverlayJsonMatch = html.match(/"playerOverlayVideoDetailsRenderer":\{"title":\{"simpleText":"((?:[^"\\]|\\.)*)"/);

  let videoId = canonicalMatch ? canonicalMatch[1] : (videoIdJsonMatch ? videoIdJsonMatch[1] : (updatedMetadataVideoIdMatch ? updatedMetadataVideoIdMatch[1] : null));

  // "isLive:true but no videoId" is its own failure condition, distinct
  // from the outright fetch failures fetchLivePageWithRetry already
  // guards against above - this is a "successful" 200 response that
  // happens to be the stripped shape YouTube sometimes serves our
  // datacenter IP (see the videoIdJsonMatch comment above: confirmed in
  // production to omit videoId/title/everything else while still saying
  // isLive:true). Confirmed 2026-09 in production: this can persist
  // across multiple 2-minute cron cycles for a given church rather than
  // clearing on its own, silently defeating the Live Now embed (no
  // videoId means the frontend can't embed OR thumbnail the stream, and
  // falls back to a bare channel link) for however long it lasts. One
  // extra fetch, specifically gated on this exact combination, gives it
  // a second chance within the SAME check rather than only across cron
  // cycles. If this retry also comes up empty, videoId simply stays
  // null exactly as it did before this change - no new failure mode,
  // just one more chance to avoid the existing one.
  //
  // Waits LIVE_CHECK_RETRY_DELAY_MS first, same as fetchLivePageWithRetry's
  // own retry above - confirmed in production (2026-09) that firing the
  // retry back-to-back with no gap wasn't saving every case. Also matches
  // the "Fourth real-world false-positive pattern" a few lines up
  // (isLive:true with nothing else, seen across SEVERAL churches at
  // once - Casa Grande/Antelope Valley/South OC then, four different
  // churches in one Live Now snapshot now): this looks like a
  // time-windowed condition on our Worker's own IP/session rather than
  // something particular to any one church's page, so a short pause
  // before trying again is at least aimed at the right thing - though
  // if the degraded window runs longer than this delay, it won't help
  // every time, and that's worth watching rather than assuming solved.
  if (!videoId) {
    let retryHtml = null;
    let retryFetchError = null;
    try {
      await sleep(LIVE_CHECK_RETRY_DELAY_MS);
      retryHtml = await fetchLivePage(liveUrl);
      const retryCanonicalMatch = retryHtml.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([^"&]+)"/);
      const retryVideoIdJsonMatch = retryHtml.match(/"videoDetails":\{"videoId":"([a-zA-Z0-9_-]{11})"/);
      const retryUpdatedMetadataVideoIdMatch = retryHtml.match(/"updatedMetadataEndpoint":\{"videoId":"([a-zA-Z0-9_-]{11})"/);
      videoId = retryCanonicalMatch ? retryCanonicalMatch[1] : (retryVideoIdJsonMatch ? retryVideoIdJsonMatch[1] : (retryUpdatedMetadataVideoIdMatch ? retryUpdatedMetadataVideoIdMatch[1] : null));
    } catch (err) {
      // Retry fetch itself failed (timeout, network error) - leave
      // videoId null, same as if this retry didn't exist.
      retryFetchError = err && err.message ? err.message : String(err);
    }

    // Still no videoId after both attempts - capture what we actually got
    // back so the admin debug panel can show it (see
    // recordLiveCheckDebugSample above). `pendingDebugSamples` is only
    // passed in from the real cron/manual-check path (see
    // checkAllChurchesLive) - guarded so this never throws if
    // checkChurchLive is ever called without it.
    if (!videoId && pendingDebugSamples) {
      recordLiveCheckDebugSample(pendingDebugSamples, {
        reason: 'no-videoid',
        churchId: churchId != null ? churchId : null,
        churchName: churchName || null,
        youtubeUrl: youtubeUrl,
        liveUrl: liveUrl,
        firstAttemptHtmlLength: html.length,
        firstAttemptPrefix: html.slice(0, LIVE_CHECK_DEBUG_PREFIX_CHARS),
        firstAttemptLandmarks: findLiveCheckDiagnosticLandmarks(html),
        firstAttemptVideoIdOccurrences: findAllVideoIdOccurrences(html),
        retryFetchError: retryFetchError,
        retryAttemptHtmlLength: retryHtml ? retryHtml.length : null,
        retryAttemptPrefix: retryHtml ? retryHtml.slice(0, LIVE_CHECK_DEBUG_PREFIX_CHARS) : null,
        retryAttemptLandmarks: retryHtml ? findLiveCheckDiagnosticLandmarks(retryHtml) : null,
        retryAttemptVideoIdOccurrences: retryHtml ? findAllVideoIdOccurrences(retryHtml) : null
      });
    }
  }
  // The og: meta tags are raw HTML attribute content, so they can contain
  // entities like &amp; or &#39; that need decoding before display -
  // confirmed in production (a church's description showed literal
  // "&amp;" and "&#39;" instead of "&" and "'"). The JSON fallback path
  // already handled this correctly via decodeJsonString; this meta-tag
  // path just hadn't been given the same treatment.
  const title = titleMetaMatch ? decodeEntities(titleMetaMatch[1]) : (titleJsonMatch ? decodeJsonString(titleJsonMatch[1]) : (titleOverlayJsonMatch ? decodeJsonString(titleOverlayJsonMatch[1]) : null));
  const description = descriptionMetaMatch ? decodeEntities(descriptionMetaMatch[1]) : (descriptionJsonMatch ? decodeJsonString(descriptionJsonMatch[1]) : null);
  const startDate = startDateMetaMatch ? startDateMetaMatch[1] : (startDateJsonMatch ? startDateJsonMatch[1] : (startDateFromRelativeStartedStreamingPhrase(html) || startDateFromAbsoluteStartedStreamingPhrase(html)));
  const uploadDate = uploadDateMetaMatch ? uploadDateMetaMatch[1] : (uploadDateJsonMatch ? uploadDateJsonMatch[1] : null);

  // Belt-and-suspenders: if a startDate is present and is still in the
  // future, this is a scheduled/upcoming stream, not a live one, whatever
  // the isLive field said. This used to just return { isLive: false },
  // discarding all the title/description/startDate we'd just parsed and
  // making a genuinely-scheduled stream indistinguishable from a channel
  // with nothing going on at all - now surfaced as its own "waiting"
  // status so the admin debug view (and, if useful later, the public
  // side) can actually tell the two apart.
  if (startDate) {
    const startTime = new Date(startDate).getTime();
    if (!isNaN(startTime) && startTime > Date.now()) {
      return {
        isLive: false,
        status: 'waiting',
        videoId: videoId,
        startDate: startDate,
        title: title,
        description: description,
        author: authorMatch ? authorMatch[1] : null
      };
    }
  }

  // Second real-world false-positive pattern found in production: a
  // broadcast that was never properly "ended" on YouTube's side can stay
  // flagged isLive:true indefinitely, even years later, with nobody
  // actually streaming (confirmed via real results: a 2021 video, several
  // "test" videos, all with viewCount 0). A genuinely-live-right-now
  // video was just published, so require the video's publish date to be
  // recent - this is the strongest signal we've found so far for telling
  // "actually live" apart from "stuck live" without needing to inspect
  // the actual video stream data itself.
  // Prefer the CURRENT broadcast's start time (liveBroadcastDetails.
  // startTimestamp, captured above as startDate) over the video's original
  // publishDate/uploadDate. A channel that reuses one persistent stream/
  // video ID across multiple services (rather than creating a fresh video
  // per service) will always show a stale uploadDate even while genuinely
  // airing right now - confirmed in production: Calvary Chapel Stone
  // Mountain reuses the same videoId across multiple Sundays, so its
  // publishDate stays fixed at whenever that video was first created while
  // liveBroadcastDetails.startTimestamp tracks the actual current airtime.
  // Falling back to uploadDate when no current-broadcast timestamp exists
  // preserves the original stuck-live protection: a genuinely stuck
  // broadcast has no fresh startTimestamp either, so it still falls through
  // to the uploadDate check below and gets caught.
  const recencyAnchor = startDate || uploadDate;
  if (recencyAnchor) {
    const anchorTime = new Date(recencyAnchor).getTime();
    if (!isNaN(anchorTime) && (Date.now() - anchorTime) > LIVE_CHECK_RECENT_WINDOW_MS) {
      return { isLive: false, status: 'not_live' };
    }
  }

  // Third real-world false-positive pattern found in production: a church
  // can end a genuine service without ever stopping the YouTube broadcast,
  // leaving isLive:true (and a fresh-looking startDate) for many hours
  // afterward with no one actually watching - confirmed in production:
  // CalvaryCG's Sunday service left running ~21 hours later, "1 watching
  // now" the whole time (that "1" is just the automated check itself, not
  // a real viewer).
  //
  // A flat duration cutoff can't tell that apart from a legitimately long
  // stream (e.g. a multi-hour Pastor's conference) - and a viewer-count
  // cutoff on its own can't tell it apart from a small church that
  // legitimately only ever draws a couple of live viewers. Combining both
  // signals avoids either false positive: past SOFT_DURATION_CAP_MS, we
  // only cut the stream if the audience also looks essentially empty. A
  // real, still-populated stream is left alone until the much longer
  // RECENT_WINDOW_MS hard ceiling above, so it still can't linger forever.
  if (startDate) {
    const startTime = new Date(startDate).getTime();
    const viewCount = concurrentViewers;
    if (!isNaN(startTime) && (Date.now() - startTime) > LIVE_CHECK_SOFT_DURATION_CAP_MS &&
        viewCount !== null && viewCount < LIVE_CHECK_MIN_REAL_AUDIENCE) {
      return { isLive: false, status: 'not_live' };
    }
  }

  // Diagnostic-only capture (see recordLiveCheckDebugSample above) for the
  // "confirmed live, videoId resolved, but title/description/startDate
  // still missing" case - a DIFFERENT failure shape than the no-videoid
  // capture above: by this point every false-positive guard above has
  // already passed, so this really is a genuine, currently-airing
  // broadcast - it's just missing some of the metadata the Live Now cards
  // want to show. Fires on ANY of the three fields being missing, not
  // only when all three are, so a partial miss (e.g. startDate resolves
  // but title doesn't) still gets captured. `pendingDebugSamples` is only
  // passed in from the real cron/manual-check path (see
  // checkAllChurchesLive) - guarded so this never throws if
  // checkChurchLive is ever called without it.
  if (pendingDebugSamples && (!title || !description || !startDate)) {
    recordLiveCheckDebugSample(pendingDebugSamples, {
      reason: 'live-but-missing-metadata',
      churchId: churchId != null ? churchId : null,
      churchName: churchName || null,
      youtubeUrl: youtubeUrl,
      liveUrl: liveUrl,
      resolvedVideoId: videoId,
      missingTitle: !title,
      missingDescription: !description,
      missingStartDate: !startDate,
      firstAttemptHtmlLength: html.length,
      firstAttemptPrefix: html.slice(0, LIVE_CHECK_DEBUG_PREFIX_CHARS),
      firstAttemptLandmarks: findLiveCheckDiagnosticLandmarks(html),
      firstAttemptVideoIdOccurrences: findAllVideoIdOccurrences(html)
    });
  }

  return {
    isLive: true,
    status: 'live',
    videoId: videoId,
    startDate: startDate,
    title: title,
    description: description,
    author: authorMatch ? authorMatch[1] : null,
    viewCount: concurrentViewers
  };
}

// Runs on the Cron Trigger schedule. Each invocation checks ONE BATCH of
// eligible churches (see LIVE_CHECK_BATCH_SIZE above for why), rotating
// to the next batch on the following tick, and merges the freshly-
// checked batch with every other church's last known result before
// writing the combined public live-status snapshot.
//
// Three things this builds on, all aimed at the same root cause (YouTube
// rate-limiting/anti-bot detection tripping on our own traffic pattern):
//
// 1. Churches within a batch are checked one at a time with a stagger
//    delay between each, instead of all at once.
// 2. If a church's fetch still fails after the retry in
//    fetchLivePageWithRetry, we fall back to whatever that church's
//    status was the last time it was ACTUALLY checked (from the
//    persisted merged-results map), rather than forcing isLive: false.
// 3. Batching (the newest piece): confirmed in production that neither
//    of the above alone was enough once the eligible church count
//    crossed roughly 155-162 - cycles failed 100% of the time at that
//    count regardless of stagger delay (500ms/750ms/1000ms/1800ms all
//    tested), but passed 100% of the time when capped at 150, at every
//    stagger value tried. So instead of one cycle trying to check every
//    eligible church, the list is split into batches, and only one batch
//    is actually checked per cycle - every other church just keeps
//    showing its last known result until its own batch's turn comes back
//    around.
// ---- Live-check watch list (extra checks for programs about to start) ----
//
// The rotating batches (LIVE_CHECK_BATCH_SIZE) mean any one church is only
// re-checked about every 17-34 minutes, so a Steady or Building weekly
// program could start and wait that long for its LIVE NOW pill. To shrink
// that, every cycle also checks a short "watch list" FIRST: churches whose
// recorded program is due to start from 5 minutes before to 30 minutes after
// now and that don't already show live (see selectWatchList in
// program-schedule.js for the exact rules, window and ordering).
//
//  - A watch-list church is checked ONLY in the watch part of the cycle: it is
//    skipped when its normal batch turn comes up (skipped at check time - the
//    batch membership itself never changes, so the rotation stays stable).
//  - The cap is WATCH_LIST_MAX (12), lowered further when the adaptive
//    stagger delay has grown, so the extra checks can never push a cycle past
//    its 2-minute tick: cap = floor(TIME_BUDGET / (stagger + assumed fetch)).
//  - No extra KV writes: the results are saved with the normal once-per-cycle
//    writes. Cost is a few YouTube requests plus reading the recorded program
//    sessions (which the end-of-cycle recorder already read - it now reuses
//    this copy instead of reading them a second time).
//  - Sundays are never recorded, so they get no watch list. Wednesdays are
//    recorded only for starts before 2:00 PM church time (see
//    PROGRAM_WEDNESDAY_CUTOFF_MIN in program-schedule.js), so Wednesday
//    mornings and midday programs can be on the watch list; evenings never are.
//  - To switch the whole thing off, set LIVE_CHECK_WATCH_LIST_ENABLED to false.
const LIVE_CHECK_WATCH_LIST_ENABLED = true;
const LIVE_CHECK_WATCH_LIST_TIME_BUDGET_MS = 30000;
const LIVE_CHECK_WATCH_LIST_ASSUMED_FETCH_MS = 1000;

// Decides who is on this cycle's watch list. Never throws: any problem just
// means an empty list (the normal rotation is unaffected) plus an error note
// that Live Debug shows. Also returns the program store it loaded so the
// end-of-cycle program recorder can reuse it.
async function planWatchList(env, churches, candidates, mergedResults, staggerMs, nowMs) {
  const plan = {
    enabled: LIVE_CHECK_WATCH_LIST_ENABLED,
    selected: [], dueCount: 0, overCap: 0, cap: 0, capByStagger: 0,
    error: null, programStore: null
  };
  if (!LIVE_CHECK_WATCH_LIST_ENABLED) return plan;
  try {
    plan.capByStagger = Math.max(0, Math.floor(LIVE_CHECK_WATCH_LIST_TIME_BUDGET_MS / (staggerMs + LIVE_CHECK_WATCH_LIST_ASSUMED_FETCH_MS)));
    plan.cap = Math.min(WATCH_LIST_MAX, plan.capByStagger);

    const programRaw = await env.CHURCHES_KV.get(PROGRAM_SESSIONS_KV_KEY);
    let store = null;
    if (programRaw) {
      try { store = JSON.parse(programRaw); } catch (parseErr) { store = null; }
    }
    if (!store || typeof store !== 'object' || !store.sessions) return plan; // nothing recorded yet
    plan.programStore = store;

    const churchesById = {};
    churches.forEach(function(c) { churchesById[c.id] = c; });
    const overrides = await loadProgramOverrides(env);
    const programs = buildProgramSchedule(store, churchesById, overrides, nowMs);

    const eligible = {};
    candidates.forEach(function(c) { eligible[c.id] = true; });
    const live = {};
    Object.keys(mergedResults).forEach(function(id) {
      if (mergedResults[id] && mergedResults[id].isLive) live[id] = true;
    });

    const sel = selectWatchList(programs, nowMs, { max: plan.cap, eligibleChurchIds: eligible, liveChurchIds: live });
    plan.selected = sel.selected;
    plan.dueCount = sel.dueCount;
    plan.overCap = sel.overCap;
  } catch (err) {
    plan.error = (err && err.message) || 'watch list failed';
    plan.selected = [];
    console.log('Watch list planning failed (normal checks unaffected): ' + plan.error);
  }
  return plan;
}

async function checkAllChurchesLive(env) {
  // Overlap guard - see LIVE_CHECK_OVERLAP_GUARD_MS above for the full
  // reasoning. Skip this entire invocation if the progress record left
  // by a previous cycle still says running:true and was started recently
  // enough to plausibly still be legitimately in progress.
  try {
    const progressRaw = await env.CHURCHES_KV.get(LIVE_CHECK_PROGRESS_KV_KEY);
    if (progressRaw) {
      const progress = JSON.parse(progressRaw);
      if (progress && progress.running && progress.startedAt) {
        const startedAtMs = new Date(progress.startedAt).getTime();
        if (!isNaN(startedAtMs)) {
          const elapsedMs = Date.now() - startedAtMs;
          if (elapsedMs < LIVE_CHECK_OVERLAP_GUARD_MS) {
            console.log('Skipping live-check cycle - previous cycle still in progress (started ' + progress.startedAt + ')');
            return;
          }
          // Past the guard window - this looks stuck rather than just
          // slow. Record a visible note before proceeding, so the "Recent
          // Cycles" trend shows what actually happened here instead of an
          // unexplained gap.
          console.log('Previous live-check cycle appears stalled (started ' + progress.startedAt + ', ' + Math.round(elapsedMs / 1000) + 's ago) - starting a new cycle and recording a note.');
          try {
            await recordStalledCycleNote(env, progress, elapsedMs);
          } catch (noteErr) {
            // Swallow - this is a visibility nice-to-have, not worth
            // blocking the new cycle over.
          }
        }
      }
    }
  } catch (err) {
    // If we can't tell whether a previous cycle is still running (bad
    // JSON, missing key, etc.), err on the side of proceeding rather than
    // silently skipping every future cycle over an unreadable guard.
  }

  const churches = await loadChurches(env);
  const candidates = churches.filter(function(c) { return c.livestreamsEnabled && c.youtubeUrl; });
  // Stable, deterministic ordering is required for batch membership to
  // stay consistent cycle to cycle - without this, whatever order
  // loadChurches happens to return could shuffle which churches land in
  // which batch, undermining the "each batch stays safely small" premise.
  candidates.sort(function(a, b) {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });

  const batchCount = Math.max(1, Math.ceil(candidates.length / LIVE_CHECK_BATCH_SIZE));
  const batchState = await loadBatchState(env);
  // Modulo against the CURRENT batch count, not just whatever was stored -
  // if the church list has grown or shrunk enough to change how many
  // batches there are since the index was last written, this keeps the
  // index valid instead of pointing past the end.
  const batchIndex = ((batchState.batchIndex % batchCount) + batchCount) % batchCount;
  const batchCandidates = candidates.slice(batchIndex * LIVE_CHECK_BATCH_SIZE, (batchIndex + 1) * LIVE_CHECK_BATCH_SIZE);
  const batchIds = {};
  batchCandidates.forEach(function(c) { batchIds[c.id] = true; });

  // The full map of every church's last actually-checked result - lets
  // churches OUTSIDE this cycle's batch keep showing their real last-
  // known status instead of going blank, and doubles as the per-church
  // fallback source when a fresh check in THIS batch fails.
  const mergedResults = await loadMergedResults(env);

  // Guarantees isLive defaults to false, then a prior result (if any)
  // fills in the real fields, then any explicit overrides win last -
  // used everywhere a church's fresh check couldn't be completed this
  // cycle, so "no prior data at all" and "had prior data" both land on
  // sensible values instead of an accidental `isLive: undefined`.
  function carryForward(prior, overrides) {
    return Object.assign({ isLive: false }, prior, overrides);
  }

  const staggerState = await loadStaggerState(env);
  const staggerMs = staggerState.staggerMs;

  // Watch list (see the block comment above planWatchList): checked FIRST,
  // then this cycle's regular batch minus anyone already on the watch list.
  // checkList is what the loop below actually walks.
  const watchPlan = await planWatchList(env, churches, candidates, mergedResults, staggerMs, Date.now());
  const candidatesById = {};
  candidates.forEach(function(c) { candidatesById[c.id] = c; });
  const watchIds = {};
  const watchCandidates = [];
  watchPlan.selected.forEach(function(sel) {
    const c = candidatesById[sel.churchId];
    if (c && !watchIds[c.id]) {
      watchIds[c.id] = true;
      watchCandidates.push(c);
    }
  });
  const checkList = watchCandidates.concat(batchCandidates.filter(function(c) { return !watchIds[c.id]; }));

  const cycleStartedAt = Date.now();

  // Writes the live in-progress snapshot the admin debug panel polls for a
  // real progress bar/ETA. Best-effort - a failed KV write here shouldn't
  // ever take down the actual live-check cycle, so errors are swallowed.
  // totalCandidates/completedCount are scoped to THIS BATCH (what's
  // actually being iterated this cycle) - batchIndex/batchCount ride
  // along so the panel can show "batch 2 of 3" instead of a bare count
  // that could otherwise read as if it covered every church.
  async function writeProgress(completedCount, currentChurchName, running) {
    try {
      await env.CHURCHES_KV.put(LIVE_CHECK_PROGRESS_KV_KEY, JSON.stringify({
        running: running,
        startedAt: new Date(cycleStartedAt).toISOString(),
        updatedAt: new Date().toISOString(),
        totalCandidates: checkList.length,
        completedCount: completedCount,
        currentChurchName: currentChurchName || null,
        batchIndex: batchIndex,
        batchCount: batchCount
      }));
    } catch (err) {
      // Swallow - progress display is a nice-to-have, not worth failing
      // the actual check over.
    }
  }

  // True after church index i (0-based) when its progress should be saved:
  // every LIVE_CHECK_PROGRESS_WRITE_EVERY-th church, but never the last one -
  // the end-of-cycle write below already records that.
  function shouldWriteProgressAfter(i) {
    return (i + 1) % LIVE_CHECK_PROGRESS_WRITE_EVERY === 0 && (i + 1) < checkList.length;
  }

  await writeProgress(0, checkList.length ? checkList[0].name : null, true);

  let erroredCount = 0;
  // Churches that were never actually attempted this cycle because we'd
  // already exhausted Cloudflare's subrequest budget - distinct from
  // erroredCount (a real, attempted fetch that failed).
  let notCheckedCount = 0;
  // Set the moment we hit Cloudflare's own per-invocation subrequest
  // ceiling. Hard platform limit, not a YouTube rate-limit signal - once
  // hit, every further fetch() this invocation fails instantly regardless
  // of target or delay.
  let hitSubrequestLimit = false;
  // Tracked purely as a safety net for the finally block below - if the
  // cycle throws partway through, this is how far it actually got.
  let lastCompletedCount = 0;
  let completedNormally = false;

  // Accumulates every diagnostic sample checkChurchLive captures during
  // this cycle (see recordLiveCheckDebugSample/flushLiveCheckDebugSamples
  // above) - written to KV exactly once, in the finally block below,
  // rather than once per matching church.
  const pendingDebugSamples = [];

  try {
    for (let i = 0; i < checkList.length; i++) {
      const c = checkList[i];

      if (hitSubrequestLimit) {
        // Record the rest as not-checked rather than attempting (and
        // failing) each one identically - carries forward whatever was
        // already known for this church rather than attempting anything.
        notCheckedCount++;
        const prior = mergedResults[c.id];
        mergedResults[c.id] = carryForward(prior, {
          churchId: c.id,
          name: c.name,
          error: 'Not attempted - subrequest budget exhausted this cycle',
          usedStaleData: !!prior,
          notChecked: true
        });
        if (shouldWriteProgressAfter(i)) await writeProgress(i + 1, checkList[i + 1] ? checkList[i + 1].name : null, true);
        lastCompletedCount = i + 1;
        continue;
      }

      try {
        const churchCheckStartedAt = Date.now();
        const status = await checkChurchLive(c.youtubeUrl, env, c.id, c.name, pendingDebugSamples);
        const churchCheckMs = Date.now() - churchCheckStartedAt;
        // channelUrl is the fallback the frontend links to when videoId is
        // null (confirmed in production: YouTube can serve a stripped page
        // to our datacenter-IP requests that has the isLive:true signal but
        // omits videoId/title/everything else). A generic "go watch on their
        // channel" link is far better than a dead, unclickable card.

        // Fourth real-world false-positive pattern, found in production
        // (confirmed via /api/debug/check-live-now: Calvary Chapel Casa
        // Grande, Calvary Chapel Antelope Valley, and Calvary South OC all
        // showing this exact shape at once): for some channels, our
        // Worker's fetch gets a page with isLive:true and a parseable
        // viewCount (consistently "1" - our own check, no real audience),
        // but NO startDate at all - videoId/title/author/startDate all
        // null. Neither of checkChurchLive's own staleness guards above
        // has anything to measure against in that case (both are gated on
        // startDate/uploadDate being present), so a broadcast permanently
        // stuck in this exact response shape would otherwise show as live
        // forever, with no way to ever cut it off.
        //
        // This same "isLive:true, nothing else" shape is also a KNOWN,
        // legitimate one-off response for a genuinely fresh live church
        // (see the frontend's live-now-thumb-fallback handling) - so
        // treating it as not-live on the very first sighting risks hiding
        // a real, brand-new stream that just happened to get an
        // incomplete response. Instead, track how long a given church has
        // continuously shown this specific low-confidence pattern using
        // our own merged-results check history (unresolvedLiveSince,
        // carried forward cycle to cycle the same way any other field is)
        // and only give up on it - fall through to not_live - once it's
        // persisted past the same LIVE_CHECK_SOFT_DURATION_CAP_MS/
        // LIVE_CHECK_MIN_REAL_AUDIENCE threshold checkChurchLive itself
        // uses for the startDate case above. A transient one-cycle blip
        // self-heals the moment a normal full-metadata check succeeds,
        // which clears the marker in the else branch below.
        if (status.isLive && !status.startDate &&
            status.viewCount !== null && status.viewCount !== undefined &&
            status.viewCount < LIVE_CHECK_MIN_REAL_AUDIENCE) {
          const priorEntry = mergedResults[c.id];
          const unresolvedSince = (priorEntry && priorEntry.unresolvedLiveSince) || new Date().toISOString();
          const unresolvedMs = Date.now() - new Date(unresolvedSince).getTime();
          if (unresolvedMs > LIVE_CHECK_SOFT_DURATION_CAP_MS) {
            status.isLive = false;
            status.status = 'not_live';
            status.unresolvedLiveSince = null;
          } else {
            status.unresolvedLiveSince = unresolvedSince;
          }
        } else {
          status.unresolvedLiveSince = null;
        }

        mergedResults[c.id] = Object.assign({
          churchId: c.id,
          name: c.name,
          channelUrl: buildLiveCheckUrl(c.youtubeUrl),
          checkMs: churchCheckMs,
          lastCheckedAt: new Date().toISOString(),
          error: null,
          // Admin link-problem alert bookkeeping (see computeLinkAlerts):
          // a good check wipes the failure streak.
          consecutiveErrors: 0,
          errorSince: null,
          errorUrl: null,
          usedStaleData: false,
          stale: false,
          notChecked: false
        }, status);
      } catch (err) {
        // Both the original fetch and the retry failed - fall back to the
        // last known-good status for this church instead of assuming it
        // went offline. If we've never seen this church before, this is
        // just an ordinary "not live" result.
        const prior = mergedResults[c.id];
        // err.message is what actually carries the HTTP status code (see
        // fetchLivePage's "...failed with status " + response.status) -
        // this is the one place that distinguishes a 429 from a timeout
        // from a 5xx, so keep it verbatim. Cloudflare's own subrequest-
        // limit error text is checked for separately since it needs
        // different handling (see hitSubrequestLimit above).
        if (/too many subrequests/i.test(err.message || '')) {
          hitSubrequestLimit = true;
          notCheckedCount++;
          mergedResults[c.id] = carryForward(prior, {
            churchId: c.id,
            name: c.name,
            error: err.message,
            usedStaleData: !!prior,
            notChecked: true
          });
        } else {
          erroredCount++;
          // Failure streak for the admin link-problem alert: counts checks
          // in a row that failed for THIS address. If the saved YouTube
          // address was edited since the last failure (errorUrl differs),
          // the streak starts over - an edit is a fresh start.
          const failUrl = buildLiveCheckUrl(c.youtubeUrl);
          const continuing = !!(prior && prior.error && prior.errorUrl === failUrl && prior.consecutiveErrors > 0);
          mergedResults[c.id] = carryForward(prior, {
            churchId: c.id,
            name: c.name,
            error: err.message,
            consecutiveErrors: continuing ? prior.consecutiveErrors + 1 : 1,
            errorSince: continuing && prior.errorSince ? prior.errorSince : new Date().toISOString(),
            errorUrl: failUrl,
            usedStaleData: !!prior,
            stale: !!prior,
            notChecked: false,
            lastCheckedAt: new Date().toISOString()
          });
        }
      }

      if (shouldWriteProgressAfter(i)) await writeProgress(i + 1, checkList[i + 1] ? checkList[i + 1].name : null, true);
      lastCompletedCount = i + 1;

      // Stagger requests to YouTube instead of firing them all at once.
      // Skip the delay after the last item, or once we've already hit the
      // subrequest ceiling - no point waiting to attempt something we know
      // will fail identically.
      if (i < checkList.length - 1 && !hitSubrequestLimit) {
        await sleep(staggerMs);
      }
    }

    // The FULL merged view across every eligible church, not just this
    // cycle's batch - a church whose turn didn't come up this cycle still
    // needs to appear, using whatever's already in the merged map (or a
    // "never checked yet" placeholder for a brand-new church that hasn't
    // had its first turn since being added). checkedThisCycle is computed
    // fresh here from actual batch membership THIS cycle, rather than
    // being a value carried in the persisted map - a church checked three
    // batch-rotations ago shouldn't still claim "checked this cycle" just
    // because that field was left over from whenever it last ran.
    // batchNumber (1-based, for display) is this church's position in the
    // same sorted `candidates` list the batch was sliced from above -
    // Math.floor(index / LIVE_CHECK_BATCH_SIZE) always lands on the exact
    // batch that church's turn comes up in, since both use the identical
    // stable id-sorted ordering. Recomputed fresh every cycle for every
    // eligible church (not just this cycle's batch), so it stays correct
    // as churches are added/removed and batchCount shifts.
    const fullResults = candidates.map(function(c, index) {
      const entry = mergedResults[c.id];
      const checkedThisCycle = !!batchIds[c.id] || !!watchIds[c.id];
      const watchedThisCycle = !!watchIds[c.id];
      const batchNumber = Math.floor(index / LIVE_CHECK_BATCH_SIZE) + 1;
      if (entry) return Object.assign({}, entry, { checkedThisCycle: checkedThisCycle, watchedThisCycle: watchedThisCycle, batchNumber: batchNumber });
      return { churchId: c.id, name: c.name, isLive: false, neverChecked: true, checkedThisCycle: checkedThisCycle, watchedThisCycle: watchedThisCycle, batchNumber: batchNumber };
    });

    const liveOnly = fullResults.filter(function(r) { return r.isLive; });

    // Single soonest confirmed upcoming start across every eligible church
    // (fullResults, not just this cycle's batch - with batching, most
    // churches' latest known status was carried forward from a previous
    // cycle, and this countdown should reflect all of them, not just the
    // ~50 freshly checked this time) - only ever ONE value, never a
    // per-church list, since the frontend only ever needs "what's next,"
    // not every waiting church's data (see Mobile-First-Design.md for why).
    // Deliberately only trusts confirmedUpcomingStart (the
    // liveBroadcastDetails-backed field), never the plain
    // startDate/scheduledStartTime value on its own - that field is what
    // turned out to be unreliable in the first place.
    let nextUpcomingStart = null;
    fullResults.forEach(function(r) {
      if (r.status !== 'waiting' || !r.confirmedUpcomingStart) return;
      const t = new Date(r.confirmedUpcomingStart).getTime();
      if (isNaN(t)) return;
      if (nextUpcomingStart === null || t < new Date(nextUpcomingStart).getTime()) {
        nextUpcomingStart = r.confirmedUpcomingStart;
      }
    });

    const cycleDurationMs = Date.now() - cycleStartedAt;
    // actuallyChecked/errored/notChecked below are scoped to THIS BATCH -
    // checkList.length (this cycle's batch plus any watch-list extras), not candidates.length, is the denominator,
    // so the adaptive stagger system and "Recent Cycles" trend reflect
    // the real sample size actually exercised this cycle.
    const actuallyCheckedCount = checkList.length - notCheckedCount;

    await env.CHURCHES_KV.put(LIVE_STATUS_KV_KEY, JSON.stringify({
      checkedAt: new Date().toISOString(),
      live: liveOnly,
      // Only meaningful when `live` is empty - see handleGetLiveStatus and
      // the frontend's updateLiveNowUi for how this becomes the "Next live
      // service begins in..." countdown. Null just means no church
      // currently has a confirmed upcoming start time, not that the field
      // failed to compute.
      nextUpcomingStart: nextUpcomingStart,
      // Cycle-level stats for observability - lets us see the *actual*,
      // empirical error rate for our own traffic over time in KV, rather
      // than guessing at what YouTube's threshold is.
      stats: {
        totalCandidates: checkList.length,
        actuallyChecked: actuallyCheckedCount,
        errored: erroredCount,
        notChecked: notCheckedCount,
        staggerMsUsed: staggerMs,
        batchIndex: batchIndex,
        batchCount: batchCount,
        totalChurches: candidates.length,
        watchListChecked: watchCandidates.length
      }
    }));

    await env.CHURCHES_KV.put(LIVE_CHECK_MERGED_RESULTS_KV_KEY, JSON.stringify(mergedResults));

    // Public-facing concurrent-live-stream history (see LIVE_STREAM_STATS_KV_KEY
    // above) - one sample per cycle, built from the exact same liveOnly array
    // the public live-status snapshot above uses, so the two can never
    // disagree. Each live church's viewCount is nullable (scraped from
    // YouTube's page HTML); null/non-numeric contributes 0 to the summed
    // total rather than breaking the sum, so this under-counts total
    // viewers whenever a live church's count couldn't be parsed that cycle,
    // never over-counts.
    const statsRaw = await env.CHURCHES_KV.get(LIVE_STREAM_STATS_KV_KEY);
    let statsPrevious = { samples: [], allTimePeak: null };
    if (statsRaw) {
      try {
        const parsed = JSON.parse(statsRaw);
        if (parsed) statsPrevious = parsed;
      } catch (err) {
        // Fall through to the empty default above.
      }
    }
    const statsSamples = Array.isArray(statsPrevious.samples) ? statsPrevious.samples : [];
    const sampleTimestamp = new Date().toISOString();
    const sampleCount = liveOnly.length;
    const sampleViewers = liveOnly.reduce(function(sum, r) {
      return sum + (typeof r.viewCount === 'number' && !isNaN(r.viewCount) ? r.viewCount : 0);
    }, 0);
    statsSamples.push({ t: sampleTimestamp, count: sampleCount, viewers: sampleViewers });
    const statsCutoffMs = Date.now() - LIVE_STREAM_STATS_RETENTION_MS;
    while (statsSamples.length && new Date(statsSamples[0].t).getTime() < statsCutoffMs) {
      statsSamples.shift();
    }

    // Never trimmed, never reset - only ever moves forward when a new
    // sample's count beats (not ties) the stored record, so the very
    // first sample recorded always becomes the initial all-time peak.
    let allTimePeak = statsPrevious.allTimePeak || null;
    if (!allTimePeak || sampleCount > allTimePeak.count) {
      allTimePeak = { count: sampleCount, viewers: sampleViewers, t: sampleTimestamp };
    }

    // Per-day live-check health tally for the weekly email. It rides inside
    // this record (already written every cycle), so it costs no extra write.
    const statsHealth = addHealth(statsPrevious.health, pacificDateString(Date.now()), {
      checked: actuallyCheckedCount,
      total: checkList.length,
      limitHit: hitSubrequestLimit,
      errors: erroredCount
    });

    await env.CHURCHES_KV.put(LIVE_STREAM_STATS_KV_KEY, JSON.stringify({
      samples: statsSamples,
      allTimePeak: allTimePeak,
      health: statsHealth
    }));

    // Weekly summary data (see Weekly-Report.md): once the Pacific week has
    // closed (Monday 12:00-3:00 AM), store that week's snapshot while the
    // 7-day sample history still covers all of it. Outside that window this
    // costs nothing (a clock check only). Own try/catch - never fails the
    // live check.
    try {
      await maybeTakeWeeklySnapshot(env, Date.now(), statsSamples, statsHealth);
    } catch (err) {
      console.error('Weekly snapshot failed (live check unaffected):', err);
    }

    // Sunday / Wednesday weekly stats (see LIVE_STREAM_WEEKDAY_KV_KEY).
    // Own try/catch on purpose - a side feature that must never be able to
    // fail the live check. Only writes when something actually changed
    // (every other weekday the stored record is returned untouched).
    try {
      const weekdayRaw = await env.CHURCHES_KV.get(LIVE_STREAM_WEEKDAY_KV_KEY);
      let weekdayExisting = null;
      if (weekdayRaw) {
        try { weekdayExisting = JSON.parse(weekdayRaw); } catch (err) { weekdayExisting = null; }
      }
      const weekdayNext = JSON.stringify(nextWeekdayRecords(weekdayExisting, statsSamples));
      if (weekdayNext !== weekdayRaw) {
        await env.CHURCHES_KV.put(LIVE_STREAM_WEEKDAY_KV_KEY, weekdayNext);
      }
    } catch (err) {
      console.error('Weekday stats update failed (live check unaffected):', err);
    }

    // Weekly program schedule recorder (admin-only preview for now - see
    // program-schedule.js and weekly-program-schedule-notes.md). Logs one
    // "session" per broadcast, keyed by church + YouTube's own start time,
    // from the same liveOnly array as everything above. Wrapped in its own
    // try/catch on purpose: this is a data-gathering side feature, and a
    // problem in it must never be able to fail the live check itself. Only
    // writes to KV when something actually changed.
    try {
      // Reuses the copy the watch list already read at the start of this
      // cycle (nothing else writes it mid-cycle - the overlap guard sees to
      // that); falls back to reading it here when the watch list didn't.
      let programStore = watchPlan.programStore;
      if (!programStore) {
        const programRaw = await env.CHURCHES_KV.get(PROGRAM_SESSIONS_KV_KEY);
        if (programRaw) {
          try { programStore = JSON.parse(programRaw); } catch (parseErr) { programStore = null; }
        }
      }
      if (!programStore || typeof programStore !== 'object' || !programStore.sessions) {
        programStore = emptyProgramStore(Date.now());
      }
      const churchesById = {};
      churches.forEach(function(c) { churchesById[c.id] = c; });
      if (recordProgramSessions(programStore, liveOnly, churchesById, Date.now())) {
        await env.CHURCHES_KV.put(PROGRAM_SESSIONS_KV_KEY, JSON.stringify(programStore));
      }
    } catch (programErr) {
      console.log('Program schedule recorder failed (live check unaffected): ' + (programErr && programErr.message));
    }

    // Full admin debug snapshot: every eligible church's result (not just
    // live ones, and not just this cycle's batch), plus a rolling history
    // of recent cycles' summary stats so a trend is visible, not just the
    // latest cycle in isolation.
    const debugRaw = await env.CHURCHES_KV.get(LIVE_CHECK_DEBUG_KV_KEY);
    let debugPrevious = { history: [] };
    if (debugRaw) {
      try {
        const parsed = JSON.parse(debugRaw);
        if (parsed) debugPrevious = parsed;
      } catch (err) {
        // Fall through to the empty default above.
      }
    }
    const history = Array.isArray(debugPrevious.history) ? debugPrevious.history : [];
    history.push({
      checkedAt: new Date().toISOString(),
      totalCandidates: checkList.length,
      actuallyChecked: actuallyCheckedCount,
      errored: erroredCount,
      notChecked: notCheckedCount,
      staggerMsUsed: staggerMs,
      durationMs: cycleDurationMs,
      hitSubrequestLimit: hitSubrequestLimit,
      batchIndex: batchIndex,
      batchCount: batchCount,
      watchChecked: watchCandidates.length,
      watchDue: watchPlan.dueCount,
      watchOverCap: watchPlan.overCap
    });
    while (history.length > LIVE_CHECK_HISTORY_MAX_CYCLES) history.shift();

    await env.CHURCHES_KV.put(LIVE_CHECK_DEBUG_KV_KEY, JSON.stringify({
      latestCycle: {
        checkedAt: new Date().toISOString(),
        totalCandidates: checkList.length,
        actuallyChecked: actuallyCheckedCount,
        errored: erroredCount,
        notChecked: notCheckedCount,
        staggerMsUsed: staggerMs,
        durationMs: cycleDurationMs,
        hitSubrequestLimit: hitSubrequestLimit,
        batchIndex: batchIndex,
        batchCount: batchCount,
        totalChurches: candidates.length,
        // Watch list (see planWatchList): who got extra checks this cycle
        // and why, plus the numbers needed to tell whether the cap is ever
        // too small (due > checked) or the stagger-based limit kicked in.
        watchList: {
          enabled: watchPlan.enabled,
          checked: watchCandidates.length,
          due: watchPlan.dueCount,
          overCap: watchPlan.overCap,
          cap: watchPlan.cap,
          capByStagger: watchPlan.capByStagger,
          error: watchPlan.error,
          churches: watchPlan.selected.map(function(sel) {
            return { id: sel.churchId, name: sel.churchName, status: sel.status, offsetMin: sel.offsetMin };
          })
        },
        results: fullResults
      },
      history: history
    }));

    // Rotate to the next batch for the following cycle, regardless of how
    // this one went - even a batch with errors should still hand off to
    // the next batch next time, rather than getting stuck retrying the
    // same batch indefinitely.
    await env.CHURCHES_KV.put(LIVE_CHECK_BATCH_STATE_KV_KEY, JSON.stringify({
      batchIndex: (batchIndex + 1) % batchCount,
      updatedAt: new Date().toISOString()
    }));

    // Adjust the delay for next cycle based on how THIS BATCH went, and
    // persist it. Skipped entirely if this cycle hit Cloudflare's
    // subrequest ceiling - that failure mode reflects a platform limit no
    // amount of delay can fix, not YouTube's actual rate-limiting
    // behavior, and a truncated cycle isn't a representative sample of
    // the real error rate anyway.
    if (!hitSubrequestLimit) {
      const updatedStaggerMs = nextStaggerMs(staggerMs, checkList.length, erroredCount);
      if (updatedStaggerMs !== staggerMs) {
        await env.CHURCHES_KV.put(LIVE_CHECK_STAGGER_STATE_KV_KEY, JSON.stringify({
          staggerMs: updatedStaggerMs,
          updatedAt: new Date().toISOString(),
          reason: erroredCount / Math.max(checkList.length, 1) > LIVE_CHECK_ERROR_RATE_THRESHOLD
            ? 'error-rate-above-threshold'
            : 'clean-cycle-decay'
        }));
      }
    }

    await writeProgress(checkList.length, null, false);
    completedNormally = true;
  } finally {
    // Confirmed in production: without this, a cycle that throws anywhere
    // above leaves the progress record permanently stuck at running:true
    // (whatever completedCount it last reached), since the ONLY other
    // write that ever sets running:false was the one directly above -
    // never reached if something threw first.
    if (!completedNormally) {
      await writeProgress(lastCompletedCount, null, false);
    }
    // Flush whatever diagnostic samples this cycle collected, exactly
    // once, regardless of whether the cycle completed normally or threw -
    // a cycle that dies partway through shouldn't lose the samples
    // already gathered from the churches it did get to.
    await flushLiveCheckDebugSamples(env, pendingDebugSamples);
  }
}

// Public, read-only endpoint - just returns whatever the last cron run
// cached. No YouTube requests happen here; safe to call on every page
// load.
async function handleGetLiveStatus(request, env) {
  const raw = await env.CHURCHES_KV.get(LIVE_STATUS_KV_KEY);
  const data = raw ? JSON.parse(raw) : { checkedAt: null, live: [] };
  return new Response(JSON.stringify(data), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    }
  });
}

// Public, read-only endpoint for the Live Now pane's two charts ("Today"
// and rolling "Last 7 Days" - see LIVE_STREAM_STATS_KV_KEY above). Both
// charts are built client-side from this one same `samples` array -
// "Today" just filters it down to the visitor's own local midnight-to-now,
// "Last 7 Days" uses the whole thing - so there's no separate endpoint or
// query param per chart. No YouTube requests happen here; safe to call on
// every page load, same as handleGetLiveStatus above.
async function handleGetLiveStreamStats(request, env) {
  const raw = await env.CHURCHES_KV.get(LIVE_STREAM_STATS_KV_KEY);
  const data = raw ? JSON.parse(raw) : { samples: [], allTimePeak: null };
  // Sunday / Wednesday weekly stats ("weekdays" field, see
  // LIVE_STREAM_WEEKDAY_KV_KEY). Built here, read-only, from the stored
  // weekday records plus the 7-day samples (which fill in anything the
  // records don't have yet). Wrapped so a problem here can only ever hide
  // the two weekly blocks, never the existing Today / Last 7 Days charts.
  try {
    const weekdayRaw = await env.CHURCHES_KV.get(LIVE_STREAM_WEEKDAY_KV_KEY);
    let weekdayRecords = null;
    if (weekdayRaw) {
      try { weekdayRecords = JSON.parse(weekdayRaw); } catch (err) { weekdayRecords = null; }
    }
    data.weekdays = buildWeekdayViews(weekdayRecords, Array.isArray(data.samples) ? data.samples : [], Date.now());
  } catch (err) {
    console.error('Weekday stats view failed (charts unaffected):', err);
    data.weekdays = null;
  }
  return new Response(JSON.stringify(data), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    }
  });
}

// Admin-only. Manually runs the same check the Cron Trigger runs
// automatically, so live status can be tested immediately after deploy
// without waiting up to 10 minutes for the real schedule to fire.
async function handleDebugCheckLiveNow(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  await checkAllChurchesLive(env);
  const raw = await env.CHURCHES_KV.get(LIVE_STATUS_KV_KEY);
  return new Response(raw || '{}', {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// Admin-only, read-only - just returns whatever the last cron cycle wrote
// to LIVE_CHECK_DEBUG_KV_KEY (see checkAllChurchesLive). Never triggers a
// real check itself (unlike handleDebugCheckLiveNow above) - safe to poll
// repeatedly from an open debug panel without generating any extra
// YouTube traffic.
async function handleDebugLiveCheckStatus(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const raw = await env.CHURCHES_KV.get(LIVE_CHECK_DEBUG_KV_KEY);
  const staggerRaw = await env.CHURCHES_KV.get(LIVE_CHECK_STAGGER_STATE_KV_KEY);
  const lastErrorRaw = await env.CHURCHES_KV.get(LIVE_CHECK_LAST_ERROR_KV_KEY);
  const debugSamplesRaw = await env.CHURCHES_KV.get(LIVE_CHECK_DEBUG_SAMPLES_KV_KEY);
  const data = raw ? JSON.parse(raw) : { latestCycle: null, history: [] };
  data.currentStaggerState = staggerRaw ? JSON.parse(staggerRaw) : { staggerMs: LIVE_CHECK_STAGGER_DEFAULT_MS };
  data.lastCronError = lastErrorRaw ? JSON.parse(lastErrorRaw) : null;
  // Most-recent-first - the panel cares about what's happening lately, not
  // the oldest still-retained sample.
  data.debugSamples = debugSamplesRaw ? JSON.parse(debugSamplesRaw).slice().reverse() : [];
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// ---- Admin link-problem alert (added 2026-11-26) ----
//
// The page shows a banner to a signed-in admin when a church's YouTube
// address looks broken, so it doesn't depend on someone opening Live Debug.
// This builds the list. A church is a "link problem" when its latest check
// failed AND either:
//   - YouTube said the page doesn't exist (status 404 or 410) - that is a
//     broken address, no need to wait, or
//   - any other error has now happened on 2+ checks in a row (checks for a
//     church are ~36 minutes apart, so that is a real pattern, not a blip).
// An error is ignored if the church's saved address was edited after it
// happened (errorUrl no longer matches), so a fix clears the alert at once.
// If MANY churches fail with non-404 errors at the same moment that is not
// broken links, it is YouTube refusing requests - reported as ONE system
// notice instead of a pile of per-church alerts.
// "System" notices: the cycle ran out of its request budget, or the
// background check itself threw an error.

const LINK_ALERT_REPEAT_THRESHOLD = 2;
const LINK_ALERT_WIDESPREAD_THRESHOLD = 6;

// Display name without a trailing "(frml ...)" / "(formerly ...)" note.
function cleanChurchDisplayName(name) {
  return String(name || '').replace(/\s*\((?:frml|formerly|fka|f\/k\/a)[^)]*\)\s*$/i, '').trim();
}

function describeLinkError(message) {
  const m = /status (\d{3})/i.exec(message || '');
  if (m) {
    const code = Number(m[1]);
    if (code === 404 || code === 410) return 'page not found (' + code + ')';
    if (code === 429) return 'YouTube refused the request (429)';
    if (code >= 500) return 'YouTube had a server error (' + code + ')';
    return 'YouTube answered with status ' + code;
  }
  if (/timed out/i.test(message || '')) return 'the page timed out';
  return 'the check failed';
}

function youtubeHandleLabel(url) {
  const m = /youtube\.com\/(@[^\/?#\s]+)/i.exec(String(url || ''));
  if (m) return m[1];
  const c = /youtube\.com\/(channel\/[^\/?#\s]+)/i.exec(String(url || ''));
  return c ? c[1] : String(url || '').replace(/^https?:\/\/(www\.|m\.)?/i, '');
}

async function computeLinkAlerts(env) {
  const churches = await loadChurches(env);
  const mergedRaw = await env.CHURCHES_KV.get(LIVE_CHECK_MERGED_RESULTS_KV_KEY);
  let merged = {};
  try { merged = mergedRaw ? (JSON.parse(mergedRaw) || {}) : {}; } catch (err) { merged = {}; }

  const failing = [];
  churches.forEach(function(c) {
    if (!c || !c.livestreamsEnabled || !c.youtubeUrl) return;
    const entry = merged[c.id];
    if (!entry || !entry.error || entry.notChecked) return;
    if (entry.errorUrl && entry.errorUrl !== buildLiveCheckUrl(c.youtubeUrl)) return; // edited since
    const is404 = /status (404|410)\b/.test(entry.error);
    const streak = entry.consecutiveErrors || 1;
    failing.push({ church: c, entry: entry, is404: is404, streak: streak });
  });

  const other = failing.filter(function(f) { return !f.is404 && f.streak >= LINK_ALERT_REPEAT_THRESHOLD; });
  const widespread = other.length >= LINK_ALERT_WIDESPREAD_THRESHOLD;

  const problems = failing.filter(function(f) {
    if (f.is404) return true;
    return !widespread && f.streak >= LINK_ALERT_REPEAT_THRESHOLD;
  }).map(function(f) {
    return {
      churchId: f.church.id,
      name: f.church.name,
      cleanName: cleanChurchDisplayName(f.church.name),
      youtubeUrl: f.church.youtubeUrl,
      handle: youtubeHandleLabel(f.church.youtubeUrl),
      error: f.entry.error,
      reason: describeLinkError(f.entry.error),
      is404: f.is404,
      consecutiveErrors: f.streak,
      since: f.entry.errorSince || f.entry.lastCheckedAt || null,
      lastCheckedAt: f.entry.lastCheckedAt || null
    };
  }).sort(function(a, b) {
    if (a.is404 !== b.is404) return a.is404 ? -1 : 1;
    return (b.consecutiveErrors - a.consecutiveErrors) || (a.churchId - b.churchId);
  });

  const system = [];
  if (widespread) {
    system.push({ kind: 'widespread', message: other.length + ' churches are failing to load from YouTube right now. That usually means YouTube is limiting requests, not that those links are broken.' });
  }
  try {
    const debugRaw = await env.CHURCHES_KV.get(LIVE_CHECK_DEBUG_KV_KEY);
    const debug = debugRaw ? JSON.parse(debugRaw) : null;
    if (debug && debug.latestCycle && debug.latestCycle.hitSubrequestLimit) {
      system.push({ kind: 'budget', message: 'The last live check ran out of its request budget, so some churches were not checked.' });
    }
  } catch (err) { /* ignore - alert is best-effort */ }
  try {
    const lastErrRaw = await env.CHURCHES_KV.get(LIVE_CHECK_LAST_ERROR_KV_KEY);
    if (lastErrRaw) {
      const lastErr = JSON.parse(lastErrRaw);
      system.push({ kind: 'cron', message: 'The background live check hit an error: ' + String((lastErr && lastErr.message) || 'unknown').slice(0, 160) });
    }
  } catch (err) { /* ignore */ }

  return { problems: problems, system: system, checkedAt: new Date().toISOString() };
}

async function handleGetLinkAlerts(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  return jsonResponse(await computeLinkAlerts(env));
}

// POST /api/admin/test-youtube-link  { url }
// Tries one YouTube address the same way the live check would (one fetch,
// no retry, nothing saved) so the admin can confirm a pasted link works
// BEFORE saving it. Only youtube.com addresses are accepted.
async function handleTestYoutubeLink(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  let body;
  try { body = await request.json(); } catch (err) { return jsonResponse({ error: 'Bad request body' }, 400); }
  const raw = String((body && body.url) || '').trim();
  if (!raw) return jsonResponse({ ok: false, message: 'Paste a YouTube link first.' });
  let liveUrl;
  try {
    liveUrl = buildLiveCheckUrl(raw);
    const host = new URL(liveUrl).hostname.toLowerCase();
    if (!/^(www\.|m\.)?youtube\.com$/.test(host)) {
      return jsonResponse({ ok: false, message: 'That does not look like a youtube.com link.' });
    }
  } catch (err) {
    return jsonResponse({ ok: false, message: 'That does not look like a valid link.' });
  }
  try {
    const html = await fetchLivePage(liveUrl);
    let title = null;
    const t = /<meta property="og:title" content="([^"]{1,200})"/i.exec(html) || /<title>([^<]{1,200})<\/title>/i.exec(html);
    if (t) title = t[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/ - YouTube$/i, '').trim();
    return jsonResponse({ ok: true, title: title, message: 'YouTube found this channel' + (title ? ': ' + title : '.') });
  } catch (err) {
    return jsonResponse({ ok: false, message: 'YouTube could not load that link (' + describeLinkError(err.message) + ').' });
  }
}

// Admin-only, read-only DIAGNOSTIC (added 2026-10-14). Churches saved with a
// /channel/UC... YouTube address all came back "429" from the live check,
// while @handle addresses (811 of them) came back clean - even though the very
// same addresses load fine in a normal browser. This tries several different
// ways of asking YouTube about ONE channel, from the Worker itself (the only
// place the 429 shows up), and reports what each one returned, so we can see
// whether any Channel-ID address form works. Writes nothing, changes nothing
// the live check uses, and is capped (one channel per call, ~10 requests, a gap
// between each) so it cannot cause a rate-limit problem of its own.
//
// Use: signed in as admin, open
//   /api/debug/probe-youtube?churchId=39
// or  /api/debug/probe-youtube?channelId=UC...  (24 characters, starts "UC")
// A control (church 1's normal @handle address) is always tried too: if the
// control also fails, YouTube is blocking the Worker in general right now and
// the other results mean little.
async function handleDebugProbeYoutube(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const params = new URL(request.url).searchParams;
  const churches = await loadChurches(env);
  let channelId = (params.get('channelId') || '').trim();
  let churchName = null;
  if (!channelId) {
    const id = Number(params.get('churchId'));
    const church = churches.find(function(c) { return c && c.id === id; });
    if (!church) return jsonResponse({ error: 'Give ?churchId=<id> or ?channelId=UC...' }, 400);
    churchName = church.name;
    const m = String(church.youtubeUrl || '').match(/\/channel\/(UC[\w-]{22})(?![\w-])/);
    if (!m) return jsonResponse({ error: 'That church does not have a /channel/UC... address saved', saved: church.youtubeUrl || null }, 400);
    channelId = m[1];
  }
  if (!/^UC[\w-]{22}$/.test(channelId)) return jsonResponse({ error: 'channelId must be UC followed by 22 characters' }, 400);

  const control = churches.find(function(c) { return c && c.id === 1 && /youtube\.com\/@/i.test(c.youtubeUrl || ''); });
  const chPath = 'https://www.youtube.com/channel/' + channelId;
  const variants = [
    { key: 'current', note: 'What the live check does today', url: chPath + '/live' },
    { key: 'streams', note: '/streams tab', url: chPath + '/streams' },
    { key: 'channel-page', note: 'channel home, no suffix', url: chPath },
    { key: 'no-www', note: 'youtube.com without www', url: 'https://youtube.com/channel/' + channelId + '/live' },
    { key: 'mobile', note: 'm.youtube.com', url: 'https://m.youtube.com/channel/' + channelId + '/live' },
    { key: 'embed', note: 'embed live_stream endpoint', url: 'https://www.youtube.com/embed/live_stream?channel=' + channelId },
    { key: 'consent-cookie', note: 'current address plus a consent cookie', url: chPath + '/live', cookie: 'SOCS=CAI; CONSENT=YES+1' },
    { key: 'hl-en', note: 'current address with ?hl=en', url: chPath + '/live?hl=en' }
  ];
  if (control) variants.push({ key: 'control-handle', note: 'Control: church 1 normal @handle address', url: buildLiveCheckUrl(control.youtubeUrl) });

  const results = [];
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const started = Date.now();
    const row = { key: v.key, note: v.note };
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(function() { controller.abort(); }, LIVE_CHECK_FETCH_TIMEOUT_MS);
      try {
        const headers = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9'
        };
        if (v.cookie) headers['Cookie'] = v.cookie;
        const response = await fetch(v.url, { headers: headers, signal: controller.signal });
        const text = await response.text();
        row.status = response.status;
        row.finalUrl = (response.url || '').split('?')[0].slice(0, 120);
        row.bytes = text.length;
        row.canonical = ((text.match(/<link rel="canonical" href="([^"]+)"/) || [])[1] || '').slice(0, 120) || null;
        row.hasVideoDetails = text.indexOf('"videoDetails"') !== -1;
        row.isLiveTrue = /"isLive":true/.test(text);
        row.looksLikeBlockPage = response.status === 429 || /unusual traffic|detected unusual|captcha/i.test(text.slice(0, 20000));
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (err) {
      row.error = err && err.name === 'AbortError' ? 'timed out' : String(err && err.message || err).slice(0, 160);
    }
    row.ms = Date.now() - started;
    results.push(row);
    if (i < variants.length - 1) await sleep(1200);
  }
  return jsonResponse({ channelId: channelId, church: churchName, ranAt: new Date().toISOString(), results: results });
}

// Admin-only, read-only - returns the live in-progress snapshot written
// DURING a cycle (see writeProgress() inside checkAllChurchesLive), so the
// debug panel can show a real progress bar/ETA instead of a simulated one.
// Reflects ANY currently-running cycle, whether it was triggered by the
// Cron Trigger or by this or another admin session's "Run Check Now" -
// the panel doesn't need to have personally started the run to see it.
async function handleDebugLiveCheckProgress(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const raw = await env.CHURCHES_KV.get(LIVE_CHECK_PROGRESS_KV_KEY);
  const data = raw ? JSON.parse(raw) : { running: false };
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// ---- Weekly program schedule (admin-only preview) ----
//
// Phase one: both endpoints are admin-only, so the recorded data never
// leaves the Worker for a non-admin (not even visible in the network tab).
// Going public later is a small, separate step - a read-only endpoint that
// returns the same builder output minus hidden rows - not a rewrite.

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// GET /api/app-version - a short fingerprint of the index.html that is
// currently deployed. The page (public/index.html, "App update check")
// records it when it loads and compares it again later, so an installed
// iPhone web app that has been sitting open for days can tell visitors "a
// new version is available" instead of silently showing an old copy.
//
// The fingerprint is the first 12 hex characters of the SHA-256 of the
// served index.html, so it changes on every deploy that changes the page
// and on no other deploy (Worker-only changes don't need a page reload).
// Computed from the real static asset rather than a hand-bumped number, so
// there is nothing to remember to update. Cached in memory for 60 seconds
// per Worker instance; a fresh deploy starts fresh instances anyway.
// no-store so a phone never answers from its own cached copy.
let appVersionCache = { version: null, at: 0 };
const APP_VERSION_CACHE_MS = 60 * 1000;

async function handleAppVersion(request, env) {
  const now = Date.now();
  if (!appVersionCache.version || now - appVersionCache.at > APP_VERSION_CACHE_MS) {
    const res = await env.ASSETS.fetch(new Request(new URL('/', request.url).toString()));
    if (!res.ok) return jsonResponse({ error: 'page unavailable' }, 503);
    const digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
    const hex = Array.from(new Uint8Array(digest)).map(function(b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
    appVersionCache = { version: hex.slice(0, 12), at: now };
  }
  return jsonResponse({ version: appVersionCache.version });
}

async function loadProgramOverrides(env) {
  const raw = await env.CHURCHES_KV.get(PROGRAM_OVERRIDES_KV_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return (parsed && parsed.overrides && typeof parsed.overrides === 'object') ? parsed.overrides : {};
  } catch (err) {
    return {};
  }
}

// Admin-only, read-only. Rebuilds the schedule from the recorded sessions on
// every call (a few thousand small records at most - cheap) so edits and new
// sightings show up immediately. No YouTube requests happen here.
async function handleGetProgramSchedule(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  const storeRaw = await env.CHURCHES_KV.get(PROGRAM_SESSIONS_KV_KEY);
  let store = null;
  if (storeRaw) {
    try { store = JSON.parse(storeRaw); } catch (err) { store = null; }
  }
  const now = Date.now();
  if (!store || !store.sessions) store = emptyProgramStore(now);
  const churches = await loadChurches(env);
  const churchesById = {};
  churches.forEach(function(c) { churchesById[c.id] = c; });
  const overrides = await loadProgramOverrides(env);
  const programs = buildProgramSchedule(store, churchesById, overrides, now);
  return jsonResponse({
    generatedAt: new Date(now).toISOString(),
    since: store.since || null,
    sessionCount: Object.keys(store.sessions).length,
    diag: store.diag || null,
    memorialSkipped: Object.keys(store.memorial || {}).length,
    snapGraceMin: PROGRAM_SNAP_EARLY_GRACE_MIN,
    programs: programs
  });
}

// ---- Weekly program schedule: the public (visitor) view ----
//
// GET /api/program-schedule is public but OFF until an admin turns it on
// (Site Management -> Weekly Schedule). While it is off the answer is just
// { enabled: false, programs: [] } - no schedule data leaves the Worker. When
// it is on, the answer is selectPublicPrograms() output (steady and building
// programs only, minimal fields - see program-schedule.js), cached for a
// minute in the Workers cache so a busy site costs one rebuild per minute.
// The on/off setting is read on every request, so switching it off takes
// effect immediately. An admin can add ?preview=1 to get the same visitor
// data even while the switch is off (never cached) - that is what the admin's
// "Preview as visitor" switch uses.
const PROGRAM_PUBLIC_KV_KEY = 'program-schedule-public';
const PROGRAM_PUBLIC_CACHE_SECONDS = 60;
const PROGRAM_PUBLIC_CACHE_URL = 'https://cca-finder.internal/program-schedule-public';

async function loadProgramPublicSetting(env) {
  try {
    const raw = await env.CHURCHES_KV.get(PROGRAM_PUBLIC_KV_KEY);
    if (!raw) return { enabled: false };
    const parsed = JSON.parse(raw);
    return { enabled: !!(parsed && parsed.enabled) };
  } catch (err) {
    return { enabled: false };
  }
}

async function buildPublicProgramPayload(env, nowMs) {
  const storeRaw = await env.CHURCHES_KV.get(PROGRAM_SESSIONS_KV_KEY);
  let store = null;
  if (storeRaw) {
    try { store = JSON.parse(storeRaw); } catch (err) { store = null; }
  }
  if (!store || !store.sessions) store = emptyProgramStore(nowMs);
  const churches = await loadChurches(env);
  const churchesById = {};
  churches.forEach(function(c) { churchesById[c.id] = c; });
  const overrides = await loadProgramOverrides(env);
  const programs = buildProgramSchedule(store, churchesById, overrides, nowMs);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    programs: selectPublicPrograms(programs, churchesById)
  };
}

async function handleGetPublicProgramSchedule(request, env, ctx) {
  const url = new URL(request.url);
  const setting = await loadProgramPublicSetting(env);
  const wantPreview = url.searchParams.get('preview') === '1';
  const isAdmin = wantPreview ? await isAdminRequest(request, env) : false;

  if (!setting.enabled && !isAdmin) {
    return jsonResponse({ enabled: false, programs: [] });
  }

  const nowMs = Date.now();
  if (isAdmin) {
    const payload = await buildPublicProgramPayload(env, nowMs);
    return jsonResponse(Object.assign({ enabled: setting.enabled, preview: true }, payload));
  }

  const cache = caches.default;
  const cacheKey = new Request(PROGRAM_PUBLIC_CACHE_URL);
  try {
    const cached = await cache.match(cacheKey);
    if (cached) return jsonResponse(await cached.json());
  } catch (err) { /* rebuild below */ }

  const body = Object.assign({ enabled: true }, await buildPublicProgramPayload(env, nowMs));
  try {
    ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(body), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=' + PROGRAM_PUBLIC_CACHE_SECONDS
      }
    })));
  } catch (err) { /* caching is best-effort */ }
  return jsonResponse(body);
}

// Admin-only. Turns the visitor schedule on or off.
async function handleSaveProgramPublicSetting(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return jsonResponse({ error: 'Bad request body' }, 400);
  }
  if (!body || typeof body.enabled !== 'boolean') {
    return jsonResponse({ error: 'enabled must be true or false' }, 400);
  }
  await env.CHURCHES_KV.put(PROGRAM_PUBLIC_KV_KEY, JSON.stringify({
    enabled: body.enabled,
    updatedAt: new Date().toISOString()
  }));
  try { await caches.default.delete(new Request(PROGRAM_PUBLIC_CACHE_URL)); } catch (err) { /* best-effort */ }
  return jsonResponse({ enabled: body.enabled });
}

// Admin-only. Hide/unhide a program row, or give it a title of your own
// (an empty title clears the override and goes back to the recorded one).
// Keyed church + church-local weekday + snapped slot, the same key the builder
// puts on every program.
async function handleSaveProgramOverride(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return jsonResponse({ error: 'Bad request body' }, 400);
  }
  const churchId = body && body.churchId;
  const weekday = body && body.weekday;
  const slotMin = body && body.slotMin;
  if (typeof churchId !== 'number' || !isFinite(churchId) ||
      !Number.isInteger(weekday) || weekday < 0 || weekday > 6 ||
      !Number.isInteger(slotMin) || slotMin < 0 || slotMin > 1439) {
    return jsonResponse({ error: 'Missing or invalid churchId/weekday/slotMin' }, 400);
  }
  const key = programOverrideKey(churchId, weekday, slotMin);
  const overrides = await loadProgramOverrides(env);
  const current = Object.assign({}, overrides[key]);
  if (typeof body.hidden === 'boolean') current.hidden = body.hidden;
  if (typeof body.title === 'string') {
    const t = body.title.trim().slice(0, 200);
    if (t) current.title = t; else delete current.title;
  }
  // Service language(s) for this program: ["es"], ["en"], ["en","es"], or
  // ["oth"] for some other language. Unlike a church tag, ["en"] IS kept here -
  // it is how a church tagged English + Spanish says "this program is English".
  // An empty list clears the override (back to automatic).
  if (Array.isArray(body.languages)) {
    const langs = [];
    body.languages.forEach(function(v) {
      const code = String(v == null ? '' : v).trim().toLowerCase();
      if (/^[a-z]{2,3}$/.test(code) && langs.indexOf(code) === -1 && langs.length < 4) langs.push(code);
    });
    if (langs.length) current.languages = langs; else delete current.languages;
  }
  if (!current.hidden) delete current.hidden;
  if (current.hidden || current.title || (current.languages && current.languages.length)) overrides[key] = current; else delete overrides[key];
  await env.CHURCHES_KV.put(PROGRAM_OVERRIDES_KV_KEY, JSON.stringify({ overrides: overrides, updatedAt: new Date().toISOString() }));
  return jsonResponse({ success: true, key: key, override: overrides[key] || null });
}

// ---- Manually added conferences (admin) ----
//
// Conferences the admin types in by hand (Site Management > Conferences),
// shown in the ticker alongside the ones scraped from calvarycca.org. Stored
// in KV under MANUAL_CONFERENCES_KV_KEY as { nextId, conferences: [ { id,
// title, church, location, startDate, endDate, linkText, link, createdAt,
// updatedAt } ] }. Dates are plain YYYY-MM-DD.
//
// Cleanup: a conference - manual OR scraped from calvarycca.org - stays in
// the ticker for CONFERENCE_KEEP_DAYS_AFTER_END full days after its last day
// (so on-demand sessions can be found), and is removed on the next day. Every
// time the conference list is built (see handleConferences) and whenever the
// admin opens the list, expired manual conferences are deleted from KV for
// good; expired scraped ones are simply left out of the response (the scrape
// itself is untouched). "Today" is the date in Pacific time. A scraped entry
// whose dates could not be read (null/null) can never expire this way.

const MANUAL_CONFERENCES_KV_KEY = 'manual-conferences';
const MANUAL_CONFERENCES_MAX = 50;
const MANUAL_CONFERENCE_DEFAULT_LINK_TEXT = 'More Info';
// How many full days after its last day a conference stays in the ticker
// (last day Oct 10 -> shown through Oct 14, gone on Oct 15).
const CONFERENCE_KEEP_DAYS_AFTER_END = 4;
const MONTH_LONG_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Today's date (YYYY-MM-DD) on the Pacific-time calendar.
function pacificDateString(nowMs) {
  return new Date(nowMs === undefined ? Date.now() : nowMs).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

// YYYY-MM-DD plus n days (n may be negative), as YYYY-MM-DD.
function addDaysToIsoDate(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// True once a conference's last day is more than CONFERENCE_KEEP_DAYS_AFTER_END
// days before `today` (both YYYY-MM-DD). Missing/invalid end dates never expire.
function isConferenceExpired(endDate, today) {
  if (!isValidIsoDate(endDate)) return false;
  return addDaysToIsoDate(endDate, CONFERENCE_KEEP_DAYS_AFTER_END) < today;
}

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = new Date(str + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === str;
}

function ordinalDay(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return n + 'th';
  switch (n % 10) {
    case 1: return n + 'st';
    case 2: return n + 'nd';
    case 3: return n + 'rd';
    default: return n + 'th';
  }
}

// "February 25th-27th", "February 28th-March 2nd", or "February 25th" - the
// same wording style as the entries scraped from calvarycca.org.
function formatConferenceDateRange(startDate, endDate) {
  const s = new Date(startDate + 'T00:00:00Z');
  const e = new Date((endDate || startDate) + 'T00:00:00Z');
  const sMonth = MONTH_LONG_NAMES[s.getUTCMonth()];
  const sDay = ordinalDay(s.getUTCDate());
  if (s.getTime() === e.getTime()) return sMonth + ' ' + sDay;
  const eMonth = MONTH_LONG_NAMES[e.getUTCMonth()];
  const eDay = ordinalDay(e.getUTCDate());
  if (s.getUTCMonth() === e.getUTCMonth() && s.getUTCFullYear() === e.getUTCFullYear()) return sMonth + ' ' + sDay + '-' + eDay;
  return sMonth + ' ' + sDay + '-' + eMonth + ' ' + eDay;
}

// Validates and cleans one conference submitted by the admin. Returns
// { error } or { value } (without id/createdAt/updatedAt).
function sanitizeManualConference(input) {
  const src = input && typeof input === 'object' ? input : {};
  const str = function(v, max) { return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : ''; };
  const title = str(src.title, 120);
  const church = str(src.church, 80);
  const location = str(src.location, 60);
  const startDate = typeof src.startDate === 'string' ? src.startDate.trim() : '';
  let endDate = typeof src.endDate === 'string' ? src.endDate.trim() : '';
  const linkText = str(src.linkText, 40) || MANUAL_CONFERENCE_DEFAULT_LINK_TEXT;
  let link = typeof src.link === 'string' ? src.link.trim().slice(0, 500) : '';

  if (!title) return { error: 'Conference name is required' };
  if (!isValidIsoDate(startDate)) return { error: 'A valid start date is required' };
  if (!endDate) endDate = startDate;
  if (!isValidIsoDate(endDate)) return { error: 'The end date is not valid' };
  if (endDate < startDate) return { error: 'The end date cannot be before the start date' };
  if (link) {
    let parsed;
    try { parsed = new URL(link); } catch (err) { parsed = null; }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
      return { error: 'The link must be a full web address starting with http:// or https://' };
    }
    link = parsed.toString();
  }
  return { value: { title: title, church: church, location: location, startDate: startDate, endDate: endDate, linkText: linkText, link: link } };
}

// The ticker entry for a stored manual conference - same shape as the
// scraped entries (see parseConferences), so the front end treats them
// identically, countdown and all.
function buildManualConferenceEntry(rec) {
  const prefixParts = [];
  if (rec.church) prefixParts.push('at ' + rec.church);
  if (rec.location) prefixParts.push(rec.location);
  const locationPrefix = prefixParts.length ? prefixParts.join(', ') : null;
  const dates = formatConferenceDateRange(rec.startDate, rec.endDate);
  return {
    id: rec.id,
    title: rec.title,
    detail: locationPrefix ? (locationPrefix + ', ' + dates) : dates,
    link: rec.link || null,
    linkText: rec.link ? (rec.linkText || MANUAL_CONFERENCE_DEFAULT_LINK_TEXT) : null,
    startDate: rec.startDate,
    endDate: rec.endDate,
    locationPrefix: locationPrefix,
    manual: true
  };
}

async function loadManualConferenceStore(env) {
  const raw = await env.CHURCHES_KV.get(MANUAL_CONFERENCES_KV_KEY);
  let store = null;
  if (raw) {
    try { store = JSON.parse(raw); } catch (err) { store = null; }
  }
  if (!store || typeof store !== 'object') store = {};
  if (!Array.isArray(store.conferences)) store.conferences = [];
  if (!Number.isInteger(store.nextId) || store.nextId < 1) {
    store.nextId = store.conferences.reduce(function(m, c) { return Math.max(m, Number(c && c.id) || 0); }, 0) + 1;
  }
  return store;
}

async function saveManualConferenceStore(env, store) {
  await env.CHURCHES_KV.put(MANUAL_CONFERENCES_KV_KEY, JSON.stringify({ nextId: store.nextId, conferences: store.conferences }));
}

// Deletes manual conferences past their keep window (see
// CONFERENCE_KEEP_DAYS_AFTER_END). Writes to KV only when something was
// actually removed. Returns the store.
async function pruneManualConferences(env, nowMs) {
  const store = await loadManualConferenceStore(env);
  const today = pacificDateString(nowMs);
  const kept = store.conferences.filter(function(c) {
    return c && isValidIsoDate(c.endDate) && !isConferenceExpired(c.endDate, today);
  });
  if (kept.length !== store.conferences.length) {
    store.conferences = kept;
    await saveManualConferenceStore(env, store);
  }
  return store;
}

function sortManualConferences(list) {
  return list.slice().sort(function(a, b) {
    if (a.startDate !== b.startDate) return a.startDate < b.startDate ? -1 : 1;
    return String(a.title).localeCompare(String(b.title));
  });
}

// Puts each manual entry into the scraped list in start-date order WITHOUT
// reordering the scraped entries: it goes just before the first scraped
// entry that starts later, or at the end if none does. A manual entry whose
// title already appears in the scraped list (calvarycca.org has caught up)
// is left out of the ticker; it stays stored until it expires.
function mergeManualConferences(scraped, manualEntries) {
  const list = (scraped || []).slice();
  // Apostrophes are dropped (not turned into spaces) so a curly and a straight
  // one - or none - still read as the same title.
  const norm = function(t) { return String(t || '').toLowerCase().replace(/['\u2018\u2019`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); };
  const scrapedTitles = {};
  list.forEach(function(c) { scrapedTitles[norm(c.title)] = true; });
  manualEntries.forEach(function(m) {
    if (scrapedTitles[norm(m.title)]) return;
    const idx = list.findIndex(function(c) { return c.startDate && c.startDate > m.startDate; });
    if (idx === -1) list.push(m); else list.splice(idx, 0, m);
  });
  return list;
}

// Final chronological sort applied to the merged (scraped + manual) list
// right before it's returned - see handleConferences. Needed because
// nothing upstream sorts by date: parseConferences() keeps calvarycca.org's
// own page order (grouped by conference type, NOT by date - e.g. "2027
// South Conference" (March) is listed on the source page ahead of "2027
// Youth Workers Conference" (January)), and mergeManualConferences()
// deliberately leaves that scraped order untouched, only slotting manual
// entries in relative to it. A dated entry always sorts before an undated
// one (startDate/endDate null - see parseConferences) since there's no
// date to sort an undated entry by; undated entries keep their relative
// order via Array.prototype.sort's guaranteed stability, same as same-date
// entries.
function sortConferencesByDate(list) {
  return (list || []).slice().sort(function(a, b) {
    const aHas = !!(a && a.startDate);
    const bHas = !!(b && b.startDate);
    if (aHas && bHas) return a.startDate < b.startDate ? -1 : (a.startDate > b.startDate ? 1 : 0);
    if (aHas !== bHas) return aHas ? -1 : 1;
    return 0;
  });
}

// Scraped (calvarycca.org) conferences, edge-cached for CACHE_SECONDS.
// Returns { conferences, source, fetchedAt, error? }.
async function getScrapedConferences(request, ctx) {
  const cache = caches.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.searchParams.set('cacheVersion', String(CACHE_VERSION));
  const cacheKey = new Request(cacheUrl.toString(), request);
  const cached = await cache.match(cacheKey);
  if (cached) {
    try { return await cached.json(); } catch (err) { /* fall through and re-scrape */ }
  }

  const jsonHeaders = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=' + CACHE_SECONDS
  };

  try {
    const pageRes = await fetch(SOURCE_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CCA-Map-Ticker/1.0)' }
    });
    if (!pageRes.ok) throw new Error('Source site returned ' + pageRes.status);

    const html = await pageRes.text();
    const conferences = parseConferences(html);
    if (!conferences.length) throw new Error('Parsed zero conference entries');

    const data = {
      conferences: conferences,
      source: SOURCE_URL,
      fetchedAt: new Date().toISOString()
    };
    ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(data), { headers: jsonHeaders })));
    return data;
  } catch (err) {
    return {
      conferences: [],
      error: err.message,
      source: SOURCE_URL,
      fetchedAt: new Date().toISOString()
    };
  }
}

async function handleConferences(request, ctx, env) {
  const scraped = await getScrapedConferences(request, ctx);
  // Drop scraped entries past their keep window. Done here, on every request,
  // not inside the edge-cached scrape, so the cutoff is always today's date.
  const todayPacific = pacificDateString();
  const scrapedKept = (scraped.conferences || []).filter(function(c) {
    return !(c && isConferenceExpired(c.endDate, todayPacific));
  });
  let manualEntries = [];
  try {
    const store = await pruneManualConferences(env);
    manualEntries = sortManualConferences(store.conferences).map(buildManualConferenceEntry);
  } catch (err) {
    manualEntries = []; // a KV hiccup must never take the ticker down
  }
  const body = Object.assign({}, scraped, {
    conferences: sortConferencesByDate(mergeManualConferences(scrapedKept, manualEntries))
  });
  return new Response(JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      // The scraped part is edge-cached above; the merged result is not,
      // so a conference the admin just added or deleted shows right away.
      'Cache-Control': 'no-store'
    }
  });
}

// Admin: list the manually added conferences (also prunes the expired ones).
async function handleGetManualConferences(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  const store = await pruneManualConferences(env);
  return jsonResponse({
    today: pacificDateString(),
    conferences: sortManualConferences(store.conferences).map(function(c) {
      return Object.assign({}, c, {
        detail: buildManualConferenceEntry(c).detail,
        // Last day this conference is still shown; it is deleted after that.
        removeAfter: addDaysToIsoDate(c.endDate, CONFERENCE_KEEP_DAYS_AFTER_END)
      });
    })
  });
}

// Admin: add (no id) or edit (id) a manual conference.
async function handleSaveManualConference(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  let body;
  try { body = await request.json(); } catch (err) { return jsonResponse({ error: 'Bad request body' }, 400); }
  const result = sanitizeManualConference(body);
  if (result.error) return jsonResponse({ error: result.error }, 400);
  const value = result.value;
  if (value.endDate < pacificDateString()) {
    return jsonResponse({ error: 'That conference has already ended, so it would be removed right away' }, 400);
  }
  const store = await pruneManualConferences(env);
  const now = new Date().toISOString();
  const id = body && body.id !== undefined && body.id !== null ? Number(body.id) : null;
  let saved;
  if (id !== null) {
    const idx = store.conferences.findIndex(function(c) { return c.id === id; });
    if (idx === -1) return jsonResponse({ error: 'That conference was not found (it may have already been removed)' }, 404);
    saved = Object.assign({}, store.conferences[idx], value, { updatedAt: now });
    store.conferences[idx] = saved;
  } else {
    if (store.conferences.length >= MANUAL_CONFERENCES_MAX) {
      return jsonResponse({ error: 'Too many manual conferences (limit ' + MANUAL_CONFERENCES_MAX + ')' }, 400);
    }
    saved = Object.assign({ id: store.nextId, createdAt: now, updatedAt: now }, value);
    store.nextId += 1;
    store.conferences.push(saved);
  }
  await saveManualConferenceStore(env, store);
  return jsonResponse({ success: true, conference: Object.assign({}, saved, { detail: buildManualConferenceEntry(saved).detail }) });
}

// Admin: delete a manual conference now (before it would expire).
async function handleDeleteManualConference(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  let body;
  try { body = await request.json(); } catch (err) { return jsonResponse({ error: 'Bad request body' }, 400); }
  const id = body && body.id !== undefined && body.id !== null ? Number(body.id) : NaN;
  if (!Number.isInteger(id)) return jsonResponse({ error: 'Missing conference id' }, 400);
  const store = await loadManualConferenceStore(env);
  const kept = store.conferences.filter(function(c) { return c.id !== id; });
  if (kept.length === store.conferences.length) return jsonResponse({ error: 'That conference was not found' }, 404);
  store.conferences = kept;
  await saveManualConferenceStore(env, store);
  return jsonResponse({ success: true });
}

// ---- Radio "Now Playing" ticker ----
//
// Same overall shape as the Conference ticker above (edge-cached JSON,
// graceful per-item failure) but sourced from each station's own streaming
// platform instead of scraping an HTML page. Cache TTL is deliberately much
// shorter than Conferences (20s vs 6 hours) - now-playing data changes
// every few minutes, while conference listings barely change at all.

const RADIO_CACHE_SECONDS = 60;
const RADIO_CACHE_VERSION = 1;

// Longest any ONE station's now-playing lookup may take before it is given
// up on (added 2026-11-28). handleRadio waits for every station at once, so
// without this a single dead feed held the whole station list back: Renew
// FM's server stopped answering and Cloudflare reported it as a 522 only
// after ~90 seconds, which is how long visitors saw "Loading stations...".
// A station that times out is returned like any other failed station
// (blank title) and the rest load normally.
const RADIO_STATION_TIMEOUT_MS = 5000;

// Config-driven station list. Adding a new station is just adding one entry
// here (assuming it's on a provider already handled by RADIO_PROVIDERS below;
// see the note there for what's involved in adding a new provider).
//
//   displayName - what visitors see in the ticker. May differ from the
//                 station's own internal/technical call sign - e.g. Dove FM
//                 is set up internally as "DOVEMAIN", but should never show
//                 that publicly.
//   provider    - key into RADIO_PROVIDERS below; decides how we fetch/parse
//                 this station's now-playing data, and which of the
//                 provider-specific fields below apply.
//   streamUrl   - the actual raw audio stream URL the mini-player plays.
//                 Required for every provider.
//   cityState   - OPTIONAL, hand-entered, display-only (e.g. "Vero Beach,
//                 FL"). Shown in the browse panel only - the ticker never
//                 renders anything beyond displayName + now-playing text.
//                 Fine to leave off entries that don't have it yet.
//   homePage    - OPTIONAL, hand-entered, display-only - the station's own
//                 website, shown as a link in the browse panel only.
//
//   SecureNetSystems stations also need:
//   subdomain   - the streamdbXweb.securenetsystems.net host serving this
//                 station's now-playing XML feed.
//   callSign    - the technical station identifier used in the now-playing
//                 XML endpoint's URL path (NOT necessarily the same as
//                 displayName - see Dove FM above).
//
//   Icecast stations also need:
//   host        - the host:port serving the station's status-json.xsl feed.
//   mount       - the mount point (without leading slash) identifying this
//                 station's stream on that Icecast server.
//   noArtistSplit (optional) - set true only for talk/teaching stations
//                 whose real titles have been CONFIRMED to contain " - "
//                 without meaning "Artist - Track" (e.g. KQIP's scripture
//                 references like "Jeremiah 49 - Jeremiah") - skips
//                 parseIcecastJson's normal split so the first half isn't
//                 misreported as an artist name. Defaults to false/absent
//                 for every other Icecast station - don't set this
//                 speculatively, only after seeing a real bad split.
//   programFromTitleParts (optional) - set true only for a station whose
//                 titles are "CODE - Program - Host - Host - File-ID"
//                 (CCVB, a LibreTime station). Shows the program name, plus
//                 the host when it is clearly present - see
//                 parseCodeProgramHostTitle. Titles with only two parts
//                 ("Artist - Track") are left to the normal split.
//
//   Futuri/streamon.fm stations also need:
//   mount       - identifies this station on yp.cdnstream1.com's metadata
//                 API (e.g. "7077_24k" -> .../metadata/7077_24k/current.json).
//                 Found in the station's own player page JS as
//                 "cfg_yp_mount" or in the "currentapi" URL. Unlike the
//                 other two providers, streamUrl here is the plain
//                 continuous-stream ("iceaac") format from that same page's
//                 "streams" config array, NOT the HLS ("hlsaac"/.m3u8) one -
//                 a plain <audio> tag can't play HLS without an extra
//                 library, but the iceaac format works exactly like a
//                 SecureNetSystems/Icecast stream.
//
//   SoCast stations also need:
//   domain      - the station's OWN website domain hosting the
//                 "/api/music/currentProgram" WordPress REST route (e.g.
//                 "www.radiobygrace.com") - NOT a shared SoCast
//                 infrastructure host. Found by waiting ~10 minutes after
//                 pressing Play on the station's own player page with
//                 DevTools Network (filter: JS or All, search "program")
//                 open - this call is only made once every 10 minutes and
//                 not immediately on page load, easy to miss.
//   accountId   - PlayerData.accountID in the station's player page JS;
//                 also appears as the accountID query param on the above
//                 endpoint. NOTE: an earlier, DIFFERENT SoCast endpoint
//                 (np_{accountId}_{streamId}.js, hosted on
//                 socast-public.s3.amazonaws.com) looked plausible at
//                 first and returns real data too, but tracks background
//                 song/music cues, NOT who's actually on air - confirmed
//                 wrong in production (showed a song's artist instead of
//                 "Ed Taylor", the actual live host). currentProgram is
//                 the one that actually reflects on-air host/show info.
//
//   wpshowplaying stations also need:
//   npUrl       - the FULL now-playing URL, stored whole rather than
//                 decomposed into a host+path pattern (unlike the other
//                 providers), since this format has been seen on exactly
//                 one WordPress theme ("radiostation") so far with no
//                 confirmed shared structure across stations. Response is
//                 plain HTML (not XML/JSON) - a `<div id="nowPlaying">`
//                 containing "Played earlier" / "Now playing" / "Up next"
//                 sections, each line formatted as "{title} by {artist}".
//                 We only care about the bolded "Now playing" line.
//
//   Live365 (live365json) stations also need:
//   mountId     - Live365's mount ID, e.g. "a96507" (from the station's
//                 streamUrl or its live365.com/station/{slug}-{mountId}
//                 URL). Now-playing comes from a single clean fetch to
//                 api.live365.com/station/{mountId} - see the provider
//                 notes doc for why this is preferred over live365hls.
//   splitCombinedTitle (optional) - set true only for stations CONFIRMED
//                 to cram "artist - title" into the title field itself
//                 with artist left empty (e.g. WGLJ), rather than
//                 populating both fields separately like WRDJ does.
//                 Defaults to false/absent - most Live365 stations don't
//                 need this, don't set it speculatively.
//
//   Aiir stations also need:
//   wsUrl       - always "wss://metadata.aiir.net/now-playing" so far
//                 (shared across all Aiir-hosted stations, not station-
//                 specific) - kept as a per-station field rather than
//                 hardcoded in case that ever changes.
//   serviceId   - Aiir's numeric station ID (e.g. "3628"). Found in the
//                 station's player.aiir.com page source as
//                 data-station-metadata-id-value or gm.properties.service_id.
//                 NOT discoverable via a plain HTTP fetch of any kind -
//                 the actual data source is a WebSocket, only found by
//                 watching the browser's own Network > Socket traffic
//                 while the player page was open. See fetchAiirNowPlaying
//                 for the full mechanism (subscribe over WebSocket, take
//                 the first real payload, close - not a polled HTTP URL).
//
//   ElasticPlayer stations also need:
//   radioId     - numeric station ID on elasticplayer.xyz (e.g. "300").
//                 The SAME id works for both the metadata endpoint
//                 (.../api/v1/radio/{id}/history) and a plain station-info
//                 endpoint (.../api/v1/radio/{id}, no "/history") that
//                 conveniently also returns stream_url, title, and other
//                 station config in one shot - handy for finding the
//                 audio stream when the station's own site is otherwise
//                 unreachable (e.g. bot-blocked). Now-playing has no
//                 separate title/artist fields - see parseElasticPlayerJson
//                 for why the whole "meta" string is kept as title as-is.
//
//   streamingrad.io stations also need:
//   idPlayer    - numeric player ID on streamingrad.io (e.g. "9"), found
//                 in the station's own embedded player page source as
//                 id_player= in the MRP.insert(...) config and the
//                 live.php?action=metadata&id_player= calls it makes.
//                 Now-playing IS a single clean object (not an array like
//                 ElasticPlayer) with separate title/artist fields already
//                 split out - see parseStreamingRadIoJson.
//
//   Radio.co stations also need:
//   stationId   - Radio.co's station ID (e.g. "s914ba6b9a"), found in the
//                 embed config's "stream":{"station ":"..."} field (note:
//                 that key has a trailing space in their own JS - a typo
//                 on their end, harmless, just surprising if you go
//                 looking for it) or directly in the streaming_url.
//                 IMPORTANT: current_track has no separate artist field -
//                 see parseRadioCoJson for why the whole title string is
//                 kept as-is rather than split (mixes two inconsistent
//                 internal formats: real songs vs. station liners/promos).
//
//   RadioKing stations also need:
//   slug        - RadioKing's station slug (e.g. "calvary-chapel-radio"),
//                 found in the embedded iframe's src
//                 (player.radioking.io/{slug}/...) or directly in the
//                 metadata API URL itself. Now-playing has title/artist
//                 already properly split into separate fields - no
//                 combined-string parsing needed, unlike most other
//                 providers in this file. streamUrl is NOT the metadata
//                 API's own domain - it's a separate redirect chain
//                 (play.radioking.io/{slug} -> listen.radioking.com/...),
//                 only found by watching actual Network > Media traffic
//                 while the embedded player was playing.
//
//   citrus3 stations also need:
//   panelHost   - the host:port serving this station's own citrus3 panel
//                 (e.g. "fast.citrus3.com:2020") - a multi-tenant platform,
//                 so this varies per station/account, NOT a shared constant
//                 (WorshipLifeRadio uses fast.citrus3.com:2020; a totally
//                 different station on the same platform, WJWD, uses
//                 lunar.citrus3.com:8034 - always confirm per station).
//   slug        - the station's own path segment on that panel host (e.g.
//                 "worshipliferadio"), used in both endpoints below.
//                 Now-playing: https://{panelHost}/AudioPlayer/{slug}/
//                 playerInfo -> {"connections":N,"nowplaying":"Artist -
//                 Title"} (one combined string, split on the first literal
//                 " - "). Cover art needs a SEPARATE call:
//                 https://{panelHost}/AudioPlayer/{slug}/albumCover ->
//                 {"coverImage":"<url>"} (a JSON wrapper around an iTunes/
//                 Apple Music CDN artwork URL - NOT a raw image itself, easy
//                 to assume wrongly by analogy with RadioBoss). Confirmed via
//                 the panel's own playerConfig response that the underlying
//                 stream server is Icecast-KH ("type":"icecast_kh"), but the
//                 now-playing shape here is citrus3's own custom wrapper, not
//                 the standard status-json.xsl the existing icecast provider
//                 parses - hence a separate provider rather than reusing it.
//
//   publishedschedule stations also need:
//   schedule    - a { timezone, saturday, sunday, weekday,
//                 weekdayOverridesByDay } object (see one per station under
//                 src/radioSchedules/) - NOT a live feed at all. This
//                 provider makes zero HTTP requests for now-playing data;
//                 "now playing" is computed purely from the current time in
//                 `schedule.timezone` against a one-time, hand-transcribed
//                 copy of the station's own published weekly schedule. See
//                 radio-station-published-schedule-notes.md for the full
//                 rationale, the transcription format, and why this exists
//                 as a separate provider instead of trying to scrape a
//                 fresh copy of the page on every poll.
//   staticCoverUrl (optional, any provider) - a fixed image URL/path shown
//                 in the mini player as a fallback when the provider's own
//                 parse/fetchAndParse doesn't return a coverUrl for the
//                 current track - for a station with a real logo but no
//                 per-track artwork source (like a publishedschedule
//                 station, which always returns coverUrl: null, so this is
//                 effectively always shown) or a live-metadata station
//                 whose feed only sometimes populates its own cover art
//                 (like KBLD - see fetchStationNowPlaying). The provider's
//                 own live coverUrl wins whenever it's actually present.
//   staticCoverThumbUrl (optional, any provider) - a small (128x128 or
//                 under) version of staticCoverUrl, used ONLY for the
//                 CarPlay/Lock Screen/Control Center artwork (see the Media
//                 Session integration in public/index.html). iOS Safari's
//                 MediaSession implementation renders artwork above ~128px
//                 as a blurry/grey box instead of resizing it down, so the
//                 mini player keeps using the bigger staticCoverUrl while
//                 this smaller one goes to the OS-level "now playing"
//                 surfaces instead. Not needed for stations relying on a
//                 provider's own live coverUrl - those are passed through
//                 as-is (see coverThumbUrl in fetchStationNowPlaying) since
//                 there's no way to know or control their real dimensions.
const RADIO_STATIONS = [
  {
    // streamUrl inferred from the status endpoint's own URL pattern
    // (".../stream/status-json.xsl" -> ".../stream/{mount}") since the
    // page only embeds a third-party (LibreTime) player iframe with no
    // visible audio src to confirm against directly - verify playback
    // next time before assuming this is exactly right.
    id: 'ccvb',
    displayName: 'CCVB',
    cityState: 'Vero Beach, FL',
    homePage: 'https://ccvb.fm/',
    provider: 'icecast',
    host: 'wwsh.ccvb.fm/stream',
    mount: 'main',
    // Added 2026-10-31: the feed title looks like
    // "SAS - Sword And Spirit - Zak Vazquez - Zak Vazquez  - SAS-2026.10.30"
    // (code - program - host - host - file id). The station's own player
    // (wwsh.ccvb.fm/newlibre/embed/radio) shows only the program by taking
    // the second part when there are more than two. We show the program and,
    // when the feed clearly carries it, the host: "Sword And Spirit - Zak
    // Vazquez". See parseCodeProgramHostTitle.
    programFromTitleParts: true,
    streamUrl: 'https://wwsh.ccvb.fm/stream/main'
  },
  {
    id: 'truefm',
    displayName: 'TrueFM',
    cityState: 'Wichita, KS',
    homePage: 'http://www.truefm.net',
    provider: 'icecast',
    host: 'radio.shoutcheap.com/proxy/kaxzann1',
    mount: 'live',
    streamUrl: 'https://radio.shoutcheap.com/proxy/kaxzann1/stream'
  },
  {
    // Same rationale as GraceFM above - WJWD/WJCZ/WTZY (Calvary Radio
    // Network) has no live metadata feed either, so this is inferred from
    // its own published schedule instead. streamUrl below is unchanged and
    // confirmed live/playable independent of this change - see
    // radio-station-published-schedule-notes.md for the transcription
    // itself, the two judgment calls made in it (a real overnight gap, and
    // a genuine Sunday/Monday schedule conflict), and src/radioSchedules/wjwd.js.
    id: 'wjwd',
    displayName: 'WJWD',
    cityState: 'Marshall, WI',
    homePage: 'https://jesuspeoplefm.com',
    provider: 'publishedschedule',
    schedule: WJWD_SCHEDULE,
    streamUrl: 'https://lunar.citrus3.com:8034/stream',
    // Static station logo, not per-program art - same reasoning as
    // GraceFM's staticCoverUrl above. Built from Larry's own WJWD badge
    // image (low-res source, ~186x183) using the same rounded-square
    // treatment.
    staticCoverUrl: '/wjwd-icon.png',
    staticCoverThumbUrl: '/wjwd-icon-128.png'
  },
  {
    // Added 2026-10-01. Same network/site as WJWD above (Calvary Radio
    // Network, jesuspeoplefm.com) but its OWN genuinely separate simulcast
    // group and schedule page - confirmed distinct, not a duplicate of
    // WJWD's, after Larry reported hearing different audio on the two
    // stations at the same moment (see src/radioSchedules/whlp.js for the
    // full side-by-side comparison and the handful of real differences
    // found). citrus3's own live playerInfo/albumCover feed for this station
    // was checked and found to be a dead one (just echoes the station's own
    // name, generic stock cover art - same as some other citrus3 stations
    // already passed over in this project) - published-schedule is the only
    // usable now-playing source here, same as WJWD.
    id: 'whlp',
    displayName: 'WHLP',
    cityState: 'Hanna, IN',
    homePage: 'https://jesuspeoplefm.com',
    provider: 'publishedschedule',
    schedule: WHLP_SCHEDULE,
    // citrus3 panel URL Larry gave (https://lunar.citrus3.com:2020/public/
    // whlp899fm) is the station's listen/status PAGE, not the raw stream -
    // confirmed live/playable 2026-10-01 (200, audio/mpeg) by following that
    // page's own "Tune in" PLS link to the actual mount below.
    streamUrl: 'https://lunar.citrus3.com:8030/stream',
    // Built 2026-09-30 from a WHLP badge image Larry provided (circular
    // glossy sphere w/ fish icon, same house style as WJWD's, but with
    // "WHLP" as a separate solid-black text line above the sphere rather
    // than baked into it - a real difference in the source art, not a
    // processing slip). Same rounded-square canvas geometry as WJWD's
    // icons (~63px corner radius on the 512px canvas, badge content
    // scaled to fill the canvas at the same padding WJWD's sphere uses),
    // but WHITE background rather than WJWD's black - a first attempt
    // used black to match WJWD exactly, but WHLP's "WHLP" lettering is
    // solid black (meant to read against white), so on black it nearly
    // disappeared (only the anti-aliased edge pixels stayed visible,
    // as a ghost outline) - Larry flagged this and asked for white
    // instead. Larry's source was already on a plain white background,
    // so the fix was simple: crop to content, scale, and paste directly
    // onto a white canvas rather than cutting out a transparent badge
    // shape - no alpha-matting needed since both backgrounds are the
    // same white.
    staticCoverUrl: '/whlp-icon.png',
    staticCoverThumbUrl: '/whlp-icon-128.png'
  },
  {
    id: 'equipfm',
    displayName: 'EQUIP FM',
    cityState: 'Lynchburg, VA',
    homePage: 'https://equipfm.org/sponsors/calvary-chapel-lynchburg/',
    provider: 'securenetsystems',
    subdomain: 'streamdb9web.securenetsystems.net',
    callSign: 'EQUIPFM',
    streamUrl: 'https://ice66.securenetsystems.net/EQUIPFM'
  },
  {
    id: 'wiam',
    displayName: 'WIAM',
    cityState: 'Knoxville, TN',
    homePage: 'https://thewaymedia.net/calvary-knoxville',
    provider: 'securenetsystems',
    subdomain: 'streamdb3web.securenetsystems.net',
    callSign: 'WIAM',
    streamUrl: 'https://ice42.securenetsystems.net/WIAM'
  },
  {
    id: 'dovefm',
    displayName: 'DOVE FM',
    cityState: 'Russell, PA',
    homePage: 'https://www.dovefm.org/',
    provider: 'securenetsystems',
    subdomain: 'streamdb7web.securenetsystems.net',
    callSign: 'DOVEMAIN',
    streamUrl: 'https://ice64.securenetsystems.net/DOVEMAIN'
  },
  {
    // NOTE: displayName deliberately left as-is (not renamed to "REVIVE FM
    // (TX)") even though the person's cityState note suggested that -
    // renaming would silently un-favorite this station for anyone who's
    // already starred it (favorites are matched by exact displayName), and
    // this one wasn't part of the earlier explicit EQUIP FM/WIAM/DOVE FM
    // rename request. Flag if a rename is actually wanted.
    id: 'revivefm',
    displayName: 'REVIVE FM',
    cityState: 'Houston, TX',
    homePage: 'https://revive953.com/',
    // Changed 2026-12-12: the station moved off SecureNetSystems' own hosts.
    // The player on revive953.com/listen now plays
    // https://listen.calvaryh.org/kephlp (AAC) and reads now-playing from
    // https://listen.calvaryh.org/player_status_update/KEPHLP.xml - the same
    // XML layout as before (title/artist/album/cover), so the existing
    // securenetsystems provider still parses it; only the host changed.
    provider: 'securenetsystems',
    subdomain: 'listen.calvaryh.org',
    callSign: 'KEPHLP',
    streamUrl: 'https://listen.calvaryh.org/kephlp'
  },
  {
    id: 'truth-tn',
    displayName: 'The Truth (TN)',
    cityState: 'Greeneville, TN',
    homePage: 'https://www.truthfm.net/',
    provider: 'securenetsystems',
    subdomain: 'streamdb00web.securenetsystems.net',
    callSign: 'WZTH',
    streamUrl: 'https://ice7.securenetsystems.net/WZTH'
  },
  {
    id: 'truth-ga',
    displayName: 'The Truth (GA)',
    cityState: 'Clayton, GA',
    homePage: 'https://www.truthfm.net/',
    provider: 'securenetsystems',
    subdomain: 'streamdb4web.securenetsystems.net',
    callSign: 'WZTG',
    streamUrl: 'https://ice26.securenetsystems.net/WZTG'
  },
  {
    id: 'klht-fm',
    displayName: 'KLHT FM',
    cityState: 'Honolulu, HI',
    homePage: 'https://fm.klight.org',
    provider: 'icecast',
    host: 'klht.rhemastreams.net:8443',
    mount: 'klhtfm',
    streamUrl: 'https://klht.rhemastreams.net:8443/klhtfm'
  },
  {
    id: 'klht-am',
    displayName: 'KLHT AM',
    cityState: 'Honolulu, HI',
    homePage: 'https://am.klight.org',
    provider: 'icecast',
    host: 'klht.rhemastreams.net:8443',
    mount: 'klhtam',
    streamUrl: 'https://klht.rhemastreams.net:8443/klhtam'
  },
  {
    id: 'wtsw-lp',
    displayName: 'WTSW-LP',
    cityState: 'Manitowoc, WI',
    homePage: 'https://wtswlp.org/',
    provider: 'futuri',
    mount: '7077_24k',
    streamUrl: 'https://ais-sa1.streamon.fm/7077_24k.aac'
  },
  {
    id: 'realhoperadio',
    displayName: 'Real Hope Radio',
    cityState: 'Grangeville, ID',
    homePage: 'https://realhoperadio.com/',
    provider: 'futuri',
    mount: '7066_24k',
    streamUrl: 'https://ais-sa1.streamon.fm/7066_24k.aac'
  },
  {
    id: 'radiobygrace',
    displayName: 'Radio by Grace',
    cityState: 'Amarillo, TX',
    homePage: 'http://www.radiobygrace.com',
    provider: 'socast',
    domain: 'www.radiobygrace.com',
    accountId: '1023',
    streamUrl: 'https://stream-radiobygrace.streamguys1.com/rbga.aac'
  },
  {
    id: 'renewfm',
    displayName: 'Renew FM',
    cityState: 'Fitchburg, MA',
    homePage: 'https://renewfm.org',
    provider: 'wpshowplaying',
    npUrl: 'https://renewfm.org/wp-content/themes/radiostation/showPlaying.php?device=web',
    streamUrl: 'https://streams.radio.co/s34b0aa3a7/listen'
  },
  {
    id: 'truthfm',
    displayName: 'Truth FM',
    cityState: 'Hagerstown, MD',
    homePage: 'https://www.calvarycumberland.com/Listen-on-line',
    provider: 'securenetsystems',
    subdomain: 'streamdb4web.securenetsystems.net',
    callSign: 'WZTM',
    streamUrl: 'https://ice26.securenetsystems.net/WZTM'
  },
  {
    id: 'ksgr',
    displayName: 'KSGR',
    cityState: 'Corpus Christi, TX',
    homePage: 'https://ksgr.org',
    provider: 'icecast',
    host: 'ksgr.ddns.net:1841',
    mount: 'stream.mp3',
    streamUrl: 'https://ksgr.ddns.net:1841/stream.mp3'
  },
  {
    id: 'wgss',
    displayName: 'WGSS',
    cityState: 'Copiague, NY',
    homePage: 'https://www.godstillspeaks.com/',
    provider: 'radiomast',
    streamUrl: 'https://streams.radiomast.io/bbe3faf2-3aa6-440a-9e1f-06b766d9bd70'
  },
  {
    id: 'theword',
    displayName: 'The Word',
    cityState: 'Farmington, NY',
    homePage: 'https://wzxv.org/',
    provider: 'live365hls',
    host: 'streaming.live365.com',
    stationId: 'a10665',
    streamUrl: 'https://streaming.live365.com/a10665'
  },
  {
    id: 'wleb',
    displayName: 'WLEB',
    cityState: 'Lebanon, PA',
    homePage: 'https://truthmedianetwork.org/',
    provider: 'shoutcast',
    host: 'broadcast.shoutcheap.com/proxy/wleblpt1',
    streamUrl: 'https://broadcast.shoutcheap.com/proxy/wleblpt1/stream'
  },
  {
    id: 'crossover',
    displayName: 'Crossover',
    cityState: 'Cedar City, UT',
    homePage: 'https://crossoverfm.org/',
    provider: 'securenetsystems',
    subdomain: 'streamdb7web.securenetsystems.net',
    callSign: 'KCHG',
    streamUrl: 'https://ice8.securenetsystems.net/KCHG'
  },
  {
    id: 'kcpv',
    displayName: 'KCPV',
    cityState: 'Pahrump, NV',
    homePage: 'https://justforjesus.us/',
    provider: 'securenetsystems',
    subdomain: 'streamdb4web.securenetsystems.net',
    callSign: 'KCPVLP',
    streamUrl: 'https://ice25.securenetsystems.net/KCPVLP'
  },
  {
    id: 'kouj',
    displayName: 'KOUJ',
    cityState: 'Norman, OK',
    homePage: 'http://www.kouj.org/',
    provider: 'securenetsystems',
    subdomain: 'streamdb6web.securenetsystems.net',
    callSign: 'KOUJ',
    streamUrl: 'https://ice41.securenetsystems.net/KOUJ'
  },
  {
    id: 'kept',
    displayName: 'KEPT',
    cityState: 'Hayward, CA',
    homePage: 'https://www.keptfm.com/',
    provider: 'securenetsystems',
    subdomain: 'streamdb7web.securenetsystems.net',
    callSign: 'KEPT',
    streamUrl: 'https://ice9.securenetsystems.net/KEPT'
  },
  {
    id: 'wrdj',
    displayName: 'WRDJ',
    cityState: 'Merritt Island, FL',
    homePage: 'http://www.wrdj.com',
    provider: 'live365json',
    mountId: 'a96507',
    streamUrl: 'https://streaming.live365.com/a96507'
  },
  {
    id: 'thebridge',
    displayName: 'The Bridge',
    cityState: 'Old Bridge, NJ',
    homePage: 'https://www.bridgeradio.org',
    provider: 'aiir',
    wsUrl: 'wss://metadata.aiir.net/now-playing',
    serviceId: '3628',
    streamUrl: 'https://stream.aiir.com/tmpilbymbrwtv'
  },
  {
    id: 'thevoice',
    displayName: 'The Voice',
    cityState: 'Lima, OH',
    homePage: 'https://wttpfm.com/',
    provider: 'elasticplayer',
    radioId: '300',
    streamUrl: 'https://www.ophanim.net:8444/s/8730',
    // Static "WTTP FM RADIO" logo (Larry's own branding for this station -
    // he still calls it WTTP day-to-day even though displayName stays "The
    // Voice" per his choice). Source had a black background filling the
    // frame with the text block cramped in the upper-left and a big empty
    // gap below the underline accent - tightly cropped to the visible
    // content (10px margin) and re-centered on a black square canvas
    // before resizing, so the logo reads as centered rather than
    // top-heavy. Fallback only, same as every other staticCoverUrl in this
    // file - history's image_url has been null in every sample seen for
    // this station, so this is effectively always what's shown.
    staticCoverUrl: '/wttp-icon.png',
    staticCoverThumbUrl: '/wttp-icon-128.png'
  },
  {
    id: 'wlxm',
    displayName: 'WLXM',
    cityState: 'Lexington, SC',
    homePage: 'https://cclexington.org/radio-and-tv/',
    provider: 'shoutcast',
    host: 'broadcast.shoutcheap.com/proxy/jossco00',
    streamUrl: 'https://broadcast.shoutcheap.com/proxy/jossco00/;stream.mp3'
  },
  {
    id: 'thelamp',
    displayName: 'The Lamp',
    cityState: 'Fredericksburg, VA',
    homePage: 'https://ccfred.org/the-lamp-radio',
    provider: 'futuri',
    mount: '7087_24k',
    streamUrl: 'https://ais-sa1.streamon.fm/7087_24k.aac'
  },
  {
    id: 'kvng',
    displayName: 'KVNG',
    cityState: 'Casa Grande, AZ',
    homePage: 'https://grace911.com/',
    provider: 'securenetsystems',
    subdomain: 'streamdb8web.securenetsystems.net',
    callSign: 'KVNG',
    streamUrl: 'https://ice8.securenetsystems.net/KVNG'
  },
  {
    // Added 2026-09-03. Single real-title snapshot at add-time ("The Word
    // For Today", a genuine syndicated program - not blank/generic like
    // the GraceFM/KGPS dead-feed cases) - same bar WXMB passed before it
    // was later found stale. Per the notes' policy for teaching-heavy
    // SecureNetSystems stations, worth a deliberate second look in about
    // a week to confirm the title/programStartTS are actually moving.
    id: 'csninternational',
    displayName: 'CSN International',
    cityState: 'Twin Falls, ID',
    homePage: 'https://csnradio.com/',
    provider: 'securenetsystems',
    subdomain: 'streamdb4web.securenetsystems.net',
    callSign: 'CSNAAC',
    streamUrl: 'https://ice7.securenetsystems.net/CSNAAC'
  },
  {
    id: 'klyt',
    displayName: 'KLYT',
    cityState: 'Albuquerque, NM',
    homePage: 'https://klyt.fm/',
    provider: 'radioco',
    stationId: 's914ba6b9a',
    streamUrl: 'https://s5.radio.co/s914ba6b9a/listen'
  },
  {
    id: 'kptg',
    displayName: 'KPTG',
    cityState: 'Adelanto, CA',
    homePage: 'https://www.ccadelanto.com/radio',
    provider: 'radiocov2',
    stationId: 'sf4a5da436',
    streamUrl: 'https://s5.radio.co/sf4a5da436/listen'
  },
  {
    // Added 2026-10-30. Radio.co station, v2 track API (same "radiocov2"
    // provider as KPTG - the feed returns clean track_artist/track_title
    // fields). Station self-identifies as "SON-SALT-LIGHT RADIO"; displayed
    // under the name Larry gave it.
    //
    // streamUrl host is "streams.radio.co" (plural) - taken from the status
    // JSON's own "streaming_hostname" field, NOT the s5.radio.co host used
    // by KLYT/KPTG (see the Radio.co notes: the host varies per station).
    // Confirmed the .../listen URL loads as playable MP3 audio.
    //
    // homePage is the station's own schedule page. That page is only logo
    // images linking to external program sites (no times), so there is no
    // published schedule to import - now-playing metadata is the data source.
    id: 'sonsaltlightradio',
    displayName: 'SonSaltLight Radio',
    cityState: 'Devine, TX',
    homePage: 'https://www.sonsaltlightradio.com/schedule.html',
    provider: 'radiocov2',
    stationId: 's1df711a7e',
    // Added 2026-10-31: its feed text is file labels ("BBT20260807.1"), so
    // the readable program name comes from the station's Broadcast Schedule
    // widget feed instead - see the RADIO_SCHEDULE_FEED block above
    // fetchStationNowPlaying. Falls back to the feed when no event covers now.
    scheduleFeedStationId: 's1df711a7e',
    streamUrl: 'https://streams.radio.co/s1df711a7e/listen'
  },
  {
    // Added 2026-10-03. Larry gave this one as "Simple Truths Radio" -
    // not the station's call-sign/city branding on its own homepage (that
    // page markets the on-demand "Keep It Simple Talk Show" program, hosted
    // by Xavier Ries), but confirmed as the actual internet-radio stream's
    // own self-identification: its liner drops in the real Radio.co status
    // JSON Larry pasted say "Simple Truths Radio - ..." directly, and the
    // live embed player's own page title (https://embed.radio.co/player/
    // 4bbd025.html, found via the station's radio page source) is literally
    // "Simple Truths Radio". Same homePage as KPTG's own radio page in
    // spirit (a Calvary Chapel's own "/radio" page embedding a Radio.co
    // player), but a different church (Pasadena, not Adelanto).
    //
    // Uses the older v1 "radioco" provider (see parseRadioCoJson) rather
    // than KPTG's v2 - the status JSON Larry pasted is the v1 shape (single
    // combined "title" field under current_track, no separate
    // track_artist/track_title), not v2's cleanly-split fields.
    //
    // IMPORTANT: streamUrl is NOT the "s5.radio.co" host used by KLYT/KPTG/
    // CSN above - that was a bad guess-by-pattern here, caught by actually
    // testing it (direct navigation returned a real HTTP 403 from
    // s5.radio.co for this station's ID, while KLYT's own s5 URL loaded
    // fine side-by-side - proving the subdomain isn't a fixed convention
    // across all Radio.co stations). The status JSON's own
    // "streaming_hostname":"stream.radio.co" field was the real clue;
    // confirmed by finding "https://stream.radio.co/s6b48fcaa7" directly in
    // the live embed player's own script output, then confirming
    // .../listen on that host loads as real audio/mpeg (not an error page).
    id: 'simpletruthsradio',
    displayName: 'Simple Truths Radio',
    cityState: 'Pasadena, CA',
    homePage: 'https://calvarychapelpasadena.com/radio',
    provider: 'radioco',
    stationId: 's6b48fcaa7',
    streamUrl: 'https://stream.radio.co/s6b48fcaa7/listen'
  },
  {
    id: 'radiocalvario',
    displayName: 'Radio Calvario (Español)',
    cityState: 'Oxnard, CA',
    homePage: 'https://calvaryoxnard.org/radio',
    provider: 'radioco',
    stationId: 'se1a2c45d4',
    streamUrl: 'https://s2.radio.co/se1a2c45d4/listen'
  },
  {
    id: 'kqip',
    displayName: 'KQIP',
    cityState: 'Chico, CA',
    homePage: 'https://ccchico.com/1071',
    provider: 'icecast',
    host: 'kqip-streamt.ccchico.com',
    mount: 'stream.mp3',
    streamUrl: 'https://kqip-streamt.ccchico.com/stream.mp3',
    // This station's teaching/talk content reports titles like
    // "Jeremiah 49 - Jeremiah" (a scripture reference, not an
    // Artist - Track pair) - without this flag, parseIcecastJson's normal
    // split would misreport "Jeremiah 49" as if it were a musical artist.
    noArtistSplit: true
  },
  {
    id: 'wglj',
    displayName: 'WGLJ',
    cityState: 'Gainesville, FL',
    homePage: 'https://www.ccgainesville.com/radio/',
    provider: 'live365json',
    mountId: 'a81734',
    streamUrl: 'https://streaming.live365.com/a81734',
    // This station's automation crams "artist - title" into the title
    // field as one lowercase string and leaves artist genuinely empty
    // (e.g. "laura story - who is like our god"), unlike WRDJ which
    // populates both fields separately - see parseLive365Json for why
    // this needs an explicit opt-in rather than being the default.
    splitCombinedTitle: true
  },
  {
    id: 'ccukradio',
    displayName: 'CC UK Radio',
    cityState: 'United Kingdom',
    homePage: 'https://www.calvarychapel.uk/radio',
    provider: 'radioking',
    slug: 'calvary-chapel-radio',
    streamUrl: 'https://listen.radioking.com/radio/482243/stream/538778'
  },
  {
    // Added 2026-09-03. First 'radioboss' station - see the notes doc for
    // the full provider writeup. currenttrack_title looks like a bare code
    // ("SAR20260902") but is confirmed real, not a dead-pipeline filename:
    // "SAR" = "Sandy Adams Radio" (a real show on this station's own
    // published schedule) + that day's airdate - this station's
    // automation just names blocks {ShowInitials}{YYYYMMDD} instead of
    // spelling the show out. Terse, but legitimate metadata.
    id: 'kchpradio',
    displayName: 'KCHP Radio',
    cityState: 'Humboldt Co, CA',
    homePage: 'https://telioschurch.com/kchpradio/',
    provider: 'radioboss',
    stationId: '77',
    streamUrl: 'https://c5.radioboss.fm:8077/stream'
  },
  {
    // Added 2026-09-03. First 'triton' station - Triton Digital is a large,
    // well-documented radio-hosting/streaming platform (same tier of
    // legitimacy as Radio.co/RadioKing already in this file), not something
    // reverse-engineered from scratch. mount 'WROJ_LPAAC' = this station's
    // Triton station_id ("WROJ_LP", found in the page's own inline player
    // config) + codec suffix ("AAC") - confirmed correct by directly
    // fetching Triton's public nowplaying API with this value and getting
    // back real, current, non-frozen data (a specific song + artist, not a
    // stale placeholder).
    //
    // streamUrl deliberately does NOT use the exact URL captured from the
    // browser's network tab (an edge node like
    // "18003.live.streamtheworld.com/WROJ_LPAAC_SBM?sbmid=...", where sbmid
    // is a fresh session token generated per page load - not something a
    // static config string can supply). Instead it uses Triton/
    // StreamTheWorld's official redirect endpoint, which resolves to a
    // healthy edge server on its own and needs no session token. The "_SBM"
    // (session-based-metadata) stream variant exists so the player can read
    // now-playing info embedded in the stream itself - we don't need that,
    // since we already get now-playing data from Triton's separate API
    // above, so the plain redirect stream is both simpler and a better fit.
    // Worth a quick real playback check after this deploys.
    id: 'refugefm',
    displayName: 'Refuge FM',
    cityState: 'St. Cloud, MN',
    homePage: 'https://refuge.mn/refuge-fm',
    provider: 'triton',
    mount: 'WROJ_LPAAC',
    streamUrl: 'https://playerservices.streamtheworld.com/api/livestream-redirect/WROJ_LPAAC.aac'
  },
  {
    // Added 2026-09-03. Plain 'icecast' station - no new provider code
    // needed. The page's own player is a bespoke WordPress plugin
    // ("vmplayer") that fronts this station's real Icecast server through
    // its own admin-ajax.php + nonce, already pre-splitting title/artist
    // for its widget - but the underlying source is confirmed genuine
    // Icecast (vmplayer's own config says stream_type "icecast", matching
    // the "icecast-json" source label in its ajax response), so we go
    // straight to the real status-json.xsl endpoint instead of depending
    // on the WordPress site's ajax action/nonce. Confirmed directly: raw
    // title is "Pastor Chuck Smith - The Word for Today", the standard
    // "Host - Program" combined format our existing split-on-" - " logic
    // already handles correctly (matches the separate title/artist fields
    // vmplayer's own ajax response reported). streamUrl uses the clean
    // mount URL - the page's own stream_url/mounts[].url both carry a long
    // Google Analytics query string (_gl/_ga clickthrough params) that's
    // just front-end tracking, not needed to fetch the stream itself.
    id: 'kacm',
    displayName: 'KACM',
    cityState: 'Montrose, CO',
    homePage: 'https://calvarymontrose.com/kacm/',
    provider: 'icecast',
    host: 'streamer.calvarymontrose.com',
    mount: 'KACM',
    streamUrl: 'https://streamer.calvarymontrose.com/KACM'
  },
  {
    // Added 2026-09-04. Plain 'live365json' station, not 'live365hls' -
    // the captured traffic was an HLS chunklist (das-edge...cdnstream.com,
    // a fresh per-request listeningSessionId), which looks at first glance
    // like it needs the live365hls two-hop chase, but per the notes doc
    // policy, live365json's single clean api.live365.com/station/{mountId}
    // fetch should always be tried first for any new Live365 station - and
    // it worked here too. Confirmed with a live fetch that returned the
    // exact same track as the captured HLS snippet ("Pastor Joe Focht -
    // Straight from the Heart- Psalm 119"), so no need for the HLS chain
    // or its per-request session-ID churn.
    id: 'alohakihl',
    displayName: 'Aloha KIHL',
    cityState: 'Hilo, HI',
    homePage: 'https://calvarychapelhilo.org/kihl-radio',
    provider: 'live365json',
    mountId: 'a95022',
    streamUrl: 'https://streaming.live365.com/a95022'
  },
  {
    // GraceFM/KXGRFM was originally investigated (see the SecureNetSystems
    // section of radio-station-providers-notes.md) and rejected - its XML
    // now-playing feed's title/artist are permanently empty with a
    // programStartTS frozen at 2019, i.e. a dead metadata pipeline, not a
    // quiet moment. streamUrl below is confirmed live/playable (2026-09-10)
    // even though the metadata side is dead - those are two independent
    // things on SecureNetSystems (see the doc's "How to find
    // subdomain/callSign" note). Rather than skip the station entirely, its
    // publicly published weekly schedule (gracefm.com/schedule) stands in
    // for real-time metadata - see radio-station-published-schedule-notes.md
    // for the full rationale and the transcription itself in
    // src/radioSchedules/gracefm.js. A 60-day manual re-check against the
    // live page is scheduled for 2026-11-09.
    id: 'gracefm',
    displayName: 'GraceFM',
    cityState: 'Aurora, CO',
    homePage: 'https://www.gracefm.com/',
    provider: 'publishedschedule',
    schedule: GRACEFM_SCHEDULE,
    streamUrl: 'https://ice23.securenetsystems.net/KXGRFM',
    // Static station logo, not per-program art - this provider always
    // returns coverUrl: null (no artwork source in a published schedule),
    // and a per-program image wouldn't be accurate anyway since the
    // "now playing" data itself is inferred, not confirmed. Shadow-free,
    // square-cornered version of GraceFM's own icon (see the published-
    // schedule notes doc for why the shadowed original wasn't used).
    staticCoverUrl: '/gracefm-icon.png',
    staticCoverThumbUrl: '/gracefm-icon-128.png'
  },
  {
    // Same pattern as GraceFM above - KEWR's Live365 JSON endpoint
    // (api.live365.com/station/a36509) was checked first per the usual
    // policy and confirmed dead: current-track/last-played come back empty
    // even though the stream itself (streaming.live365.com/a36509) plays
    // fine. Its publicly published weekly schedule
    // (enduringwordradio.com/schedule) stands in for real-time metadata
    // instead - see radio-station-published-schedule-notes.md for the full
    // rationale (including the two source-page naming inconsistencies
    // resolved and the added Sunday-evening filler entry) and the
    // transcription itself in src/radioSchedules/kewr.js. A 60-day manual
    // re-check against the live page is scheduled for 2026-11-16.
    id: 'kewr',
    displayName: 'KEWR - Enduring Word Radio',
    cityState: 'Cedar Rapids, IA',
    homePage: 'https://enduringwordradio.com/',
    provider: 'publishedschedule',
    schedule: KEWR_SCHEDULE,
    streamUrl: 'https://streaming.live365.com/a36509',
    // Static station logo, not per-program art - same reasoning as
    // GraceFM's staticCoverUrl above. Shadow-free, rounded-square treatment
    // built from the station's own logo, matching the GraceFM/WJWD
    // convention (see the published-schedule notes doc).
    staticCoverUrl: '/kewr-icon.png',
    staticCoverThumbUrl: '/kewr-icon-128.png'
  },
  {
    // Previously investigated and rejected (see "KGPS 'The Way' (Kingman,
    // AZ)" in radio-station-providers-notes-consolidated.md) - its XML
    // now-playing feed (player_status_update/KGPS.xml) returns HTTP 200
    // with a soft-404 error page body ("The system cannot find the file
    // specified"), same dead-metadata-pipeline situation as GraceFM/KEWR
    // above, just confirmed via live Network traffic rather than a manual
    // fetch. Larry re-confirmed the same broken response 2026-09-18 and
    // supplied the station's published weekly schedule directly, so it's
    // wired up here the same way GraceFM/WJWD/KEWR were - see
    // radio-station-published-schedule-notes.md for the full rationale, the
    // seasonal Summer/Winter slot-swap judgment call, and the transcription
    // itself in src/radioSchedules/kgps.js. streamUrl below is unchanged
    // from the original investigation and confirmed live/playable
    // independent of the dead metadata feed. A 60-day manual re-check
    // against the live page is scheduled for 2026-11-17.
    id: 'kgps',
    displayName: 'KGPS',
    cityState: 'Kingman, AZ',
    homePage: 'https://www.kgps.org/',
    provider: 'publishedschedule',
    schedule: KGPS_SCHEDULE,
    streamUrl: 'https://ice5.securenetsystems.net/KGPS',
    // Static station logo, not per-program art - same reasoning as
    // GraceFM/WJWD/KEWR's staticCoverUrl above. Larry's own compass/GPS-pin
    // graphic (a nod to the call sign), given the same shadow-free,
    // rounded-square treatment as the other publishedschedule icons.
    staticCoverUrl: '/kgps-icon.png',
    staticCoverThumbUrl: '/kgps-icon-128.png'
  },
  {
    // New station, not previously investigated. Larry supplied the
    // /v5/WAYGLP SecureNetSystems page source directly along with proof the
    // now-playing XML feed (player_status_update/WAYGLP.xml) is dead - same
    // soft-404 "system cannot find the file specified" body as
    // GraceFM/WJWD/KEWR/KGPS above - plus the station's published weekly
    // schedule (three separate pages: Weekdays, Saturday, Sunday). Wired up
    // here the same way as the other publishedschedule stations - see
    // radio-station-published-schedule-notes.md for the full rationale, the
    // handful of spelling/casing corrections made across the three source
    // pages, and the transcription itself in
    // src/radioSchedules/godswayradio.js. streamUrl below is the
    // SecureNetSystems stream URL confirmed live in the page source. A
    // 60-day manual re-check against the live pages is scheduled for
    // 2026-11-17.
    id: 'godswayradio',
    displayName: "God's Way Radio",
    cityState: 'Miami, FL',
    homePage: 'https://www.godswayradio.com/',
    provider: 'publishedschedule',
    schedule: GODSWAYRADIO_SCHEDULE,
    streamUrl: 'https://ice25.securenetsystems.net/WAYGLP',
    // Static station logo, not per-program art - same reasoning as the
    // other publishedschedule stations' staticCoverUrl above. Larry's own
    // triangle/play-button graphic for the station, given the same
    // shadow-free, rounded-square treatment as the other publishedschedule
    // icons.
    staticCoverUrl: '/godswayradio-icon.png',
    staticCoverThumbUrl: '/godswayradio-icon-128.png'
  },
  {
    id: 'hopefm',
    displayName: 'Hope FM',
    cityState: 'Medford Lakes, NJ',
    homePage: 'https://hopefm.net/',
    provider: 'securenetsystems',
    subdomain: 'streamdb4web.securenetsystems.net',
    callSign: 'WVBV',
    streamUrl: 'https://ice26.securenetsystems.net/WVBV'
  },
  {
    // Public branding is "WLWG" (91.7 FM, "Grace FM - Living Waters of
    // Grace", licensed to Mount Pleasant, PA per Larry) but the technical
    // callSign used by the actual now-playing/stream pipeline is "WJLW" -
    // the original low-power sister station this simulcasts, per the
    // page's own text ("we turned on the new Grace FM WLWG... on 91.7 FM").
    // Same DOVEMAIN-style public-name-vs-technical-callSign split as Dove
    // FM above. subdomain/callSign found in the embed snippet on
    // calvarychapelonline.com/gracefm/ (page source Larry supplied):
    // `cirrusencore/embed/embed.js?stationCallSign=WJLW&playerlocation=
    // streamdb9web...`, i.e. the Cirrus Encore template, same family as
    // Hope FM above. streamUrl below is exactly what Larry confirmed
    // working. Larry confirmed the now-playing widget is live and updating
    // correctly on that page - couldn't independently re-poll
    // streamdb9web.securenetsystems.net/player_status_update/WJLW.xml
    // ourselves to double-check freshness (blocked by the site's
    // robots.txt for automated fetching, same limitation noted for CSN
    // International above), so this rests on Larry's direct confirmation
    // rather than our own snapshot.
    //
    // Note for future stations: this is now the THIRD distinctly different
    // station in this file with "Grace FM"/"GraceFM" branding - KXGRFM
    // (Aurora, CO - rejected, dead feed, later added via
    // publishedschedule), KVNG (Casa Grande, AZ, branded "Grace 91.1"), and
    // this one (Mount Pleasant/Greensburg, PA). Easy to mix up by name
    // alone - go by id/subdomain/callSign, not the branding, when in doubt.
    id: 'wlwg',
    displayName: 'WLWG',
    cityState: 'Mount Pleasant, PA',
    homePage: 'https://www.calvarychapelonline.com/gracefm/',
    provider: 'securenetsystems',
    subdomain: 'streamdb9web.securenetsystems.net',
    callSign: 'WJLW',
    streamUrl: 'https://ice64.securenetsystems.net/WJLW'
  },
  {
    // Added 2026-09-21 per Larry. subdomain/callSign/streamUrl confirmed
    // directly from the station's own /v5/ player page source (Larry
    // supplied it): stationCallSign = "EFXAAC", stationCallUrl =
    // "https://streamdb4web.securenetsystems.net", streamSRC =
    // "https://ice6.securenetsystems.net/EFXAAC?playSessionID=..." - the
    // playSessionID query param is per-visit/session-specific (regenerated
    // on every page load), so it's dropped here same as every other
    // SecureNetSystems entry in this file; the bare stream URL plays fine
    // continuously without it. Larry also supplied a live now-playing XML
    // sample from streamdb4web.securenetsystems.net/player_status_update/
    // EFXAAC.xml showing real <title>/<artist> data, confirming the feed
    // is live and in the standard shape parseSecureNetSystemsXml expects.
    id: 'effectradio',
    displayName: 'Effect Radio',
    cityState: 'Twin Falls, ID',
    homePage: 'https://effectradio.com/',
    provider: 'securenetsystems',
    subdomain: 'streamdb4web.securenetsystems.net',
    callSign: 'EFXAAC',
    streamUrl: 'https://ice6.securenetsystems.net/EFXAAC'
  },
  {
    // New station, not previously investigated. Its live player
    // (http://live.kkjc.net) runs on Radiojar - a provider never used
    // elsewhere in this file - streamName "4q1m6fsb0k8uv". Radiojar's own
    // now-playing feed returns valid JSON(P) but with every field
    // permanently empty (confirmed directly, and via KKJC's own "Now
    // playing" widget being permanently hidden in its page's own markup);
    // Larry separately confirmed the same blank response. Genuinely dead
    // metadata, same as every other publishedschedule station, so this goes
    // straight to publishedschedule rather than adding a whole new
    // "radiojar" provider for a feed that will never return anything - see
    // radio-station-published-schedule-notes.md and the transcription
    // itself in src/radioSchedules/kkjc.js for the full rationale, the
    // spelling corrections, and the one flagged-but-unresolved schedule
    // anomaly. streamUrl below is independently confirmed live/playable over
    // HTTPS (not a mixed-content dead end like KBOK/WRBP). A 60-day manual
    // re-check against the live schedule pages is scheduled for 2026-11-19.
    id: 'kkjc',
    displayName: 'KKJC',
    cityState: 'McMinnville, OR',
    homePage: 'https://kkjc.net/',
    provider: 'publishedschedule',
    schedule: KKJC_SCHEDULE,
    streamUrl: 'https://stream.radiojar.com/4q1m6fsb0k8uv',
    // Static station logo, not per-program art - same reasoning as the
    // other publishedschedule stations' staticCoverUrl above. Larry's own
    // CalvaryMac Radio badge - see src/radioSchedules/kkjc.js's header
    // comment for why this one wasn't given the usual rounded-square black
    // frame treatment.
    staticCoverUrl: '/kkjc-icon.png',
    staticCoverThumbUrl: '/kkjc-icon-128.png'
  },
  {
    // Previously added, then removed - see "KFLK 'The Flock' (Minot, ND)"
    // in radio-station-providers-notes-consolidated.md's `streamingradio`
    // section for the original investigation and the frozen-metadata
    // removal. Larry re-confirmed 2026-09-21 that the now-playing endpoint
    // still returns the exact same hardcoded response that got it pulled
    // the first time, and supplied the station's published schedule
    // instead (three embedded images, not a text table - see the
    // transcription itself and the flattening approach used for its
    // unusual 1st/2nd/3rd-Play repeat columns in
    // src/radioSchedules/kflk.js). streamUrl below is unchanged from the
    // original investigation and re-confirmed live/playable independent of
    // the dead metadata feed.
    id: 'kflk',
    displayName: 'KFLK "The Flock"',
    cityState: 'Minot, ND',
    homePage: 'https://calvarychapelminot.org/kflk-home',
    provider: 'publishedschedule',
    schedule: KFLK_SCHEDULE,
    streamUrl: 'https://server02.streamingrad.io:8443/listen/kflk_the_flock_95.9_fm/radio',
    // Static station logo, not per-program art - same reasoning as the
    // other publishedschedule stations' staticCoverUrl above. Larry's own
    // "The Flock 88.1 FM" badge - see src/radioSchedules/kflk.js's header
    // comment for why this one (like KKJC's) wasn't given the usual
    // rounded-square black frame treatment.
    staticCoverUrl: '/kflk-icon.png',
    staticCoverThumbUrl: '/kflk-icon-128.png'
  },
  {
    // Previously added, then removed - see "WXMB (Myrtle Beach, SC)" in
    // radio-station-providers-notes-consolidated.md's `securenetsystems`
    // section for the original investigation and the frozen-metadata
    // removal. Re-confirmed 2026-09-21 that player_status_update/WXMB.xml
    // still returns the exact same frozen programStartTS and
    // "Boldly Speaking" / "Ron Dozler" title/artist pair that got it
    // pulled the first time, so this goes straight to the station's own
    // published schedule instead (plain HTML text, not images - see
    // src/radioSchedules/wxmb.js). streamUrl below (from the page source
    // Larry supplied) was confirmed actually playing via the page's live
    // <audio> element, independent of the dead metadata feed.
    id: 'wxmb',
    displayName: 'WXMB',
    cityState: 'Myrtle Beach, SC',
    homePage: 'https://wxmbfm.com/',
    provider: 'publishedschedule',
    schedule: WXMB_SCHEDULE,
    streamUrl: 'https://ice25.securenetsystems.net/WXMB',
    // Static station logo, not per-program art - same reasoning as the
    // other publishedschedule stations' staticCoverUrl above. Larry's own
    // "WXMB 101.5 Myrtle Beach FM" badge - see src/radioSchedules/wxmb.js's
    // header comment for why this one (unlike KFLK/KKJC) needed no
    // background removal at all, just square padding.
    staticCoverUrl: '/wxmb-icon.png',
    staticCoverThumbUrl: '/wxmb-icon-128.png'
  },
  {
    // Broadcasts the identical programming on two separate FM signals -
    // 88.9 (Morris County/Central NJ) and 89.1 (Western Warren County, NJ
    // and Northampton County, PA) - each with its own Live365 mount
    // (88.9 = a63431, 89.1 = a62921). Confirmed with Larry 2026-09-22:
    // not two different shows, just ~10+ seconds of drift between the two
    // independent encodes/relays of the same feed, so one station entry
    // with one published schedule covers both. streamUrl below uses the
    // 88.9 mount, matching the supplied logo - see
    // src/radioSchedules/crossway.js for the full investigation,
    // including 89.1's prior (unrelated) now-playing-metadata rejection
    // in radio-station-providers-notes-consolidated.md.
    id: 'crossway',
    displayName: 'Crossway Radio',
    cityState: 'Dover, NJ',
    homePage: 'https://www.crosswayradio.com/',
    provider: 'publishedschedule',
    schedule: CROSSWAY_SCHEDULE,
    streamUrl: 'https://streaming.live365.com/a63431',
    // Static station logo, not per-program art - same reasoning as the
    // other publishedschedule stations' staticCoverUrl above. Larry's own
    // "Crossway Radio 88.9 FM" badge - see
    // src/radioSchedules/crossway.js's header comment for why this one
    // (like WXMB's) needed no background removal or padding at all.
    staticCoverUrl: '/crossway-icon.png',
    staticCoverThumbUrl: '/crossway-icon-128.png'
  },
  {
    // Faith FM was first wired up (2026-09-22) on the publishedschedule
    // provider because its now-playing call returned only a bare
    // {"cache-time":14} heartbeat. By 2026-12-22 the station had switched
    // metadata on (artist/title/image for every program and song, and its own
    // Now Playing page was correct while the published schedule pages were
    // out of date), so it now reads that live feed (provider 'aioradio').
    // No schedule fallback on purpose: the published schedule is the less
    // reliable source. src/radioSchedules/faithfm.js is kept on disk for
    // reference but is no longer imported.
    id: 'faithfm',
    displayName: 'Faith FM',
    cityState: 'Eastern Long Island, NY',
    homePage: 'https://hamptonschristian.com/faithfm/',
    provider: 'aioradio',
    host: 'us7.maindigitalstream.com',
    playerId: '2754',
    channel: 'Faith FM',
    streamUrl: 'https://us2.streamingpulse.com/ssl/7176',
    // Fallback logo for when the feed carries no image. A live per-program /
    // per-song image from the feed wins whenever it is present (see the
    // coverUrl line in fetchStationNowPlaying).
    staticCoverUrl: '/faithfm-icon.png',
    staticCoverThumbUrl: '/faithfm-icon-128.png'
  },
  {
    // Brand-new station, not a previous rejection/removal - Larry supplied
    // the station's own radio page, its Subsplash "Listen Now" link, and
    // the WJCX logo directly. The stream (https://ice7.securenetsystems.net
    // /WJCX, confirmed via the Subsplash player's <audio> element) is a
    // SecureNetSystems stream, but the now-playing metadata pipeline is
    // dead two different ways at once: the v5 player's own inline config
    // sets polling.enabled = false for this station, and calling the
    // now-playing endpoint by hand anyway still returns the same
    // HTTP-200-with-error-body "system cannot find the file specified" seen
    // for several other SecureNetSystems stations in this file. Went
    // straight to the published schedule instead - see
    // src/radioSchedules/wjcx.js for the full transcription notes,
    // including the site's single combined Saturday/Sunday "weekend"
    // schedule (unlike most stations here, which publish the two
    // separately) and the "Bil Gallatin"/"Bil Galatin" spelling
    // canonicalization.
    id: 'wjcx',
    displayName: 'WJCX',
    cityState: 'Bangor, ME',
    homePage: 'https://ccbangor.org/radio',
    provider: 'publishedschedule',
    schedule: WJCX_SCHEDULE,
    streamUrl: 'https://ice7.securenetsystems.net/WJCX',
    // Static station logo, not per-program art - same reasoning as the
    // other publishedschedule stations' staticCoverUrl above. Larry's own
    // "WJCX / Life Begins at the Cross" badge - solid black background
    // filling the whole frame (not a removable white background), so this
    // got the same pad-to-square-then-resize treatment as WXMB/Crossway's
    // already-finished badges, just padded onto black instead of being
    // square already (source was 457x368, not square).
    staticCoverUrl: '/wjcx-icon.png',
    staticCoverThumbUrl: '/wjcx-icon-128.png'
  },
  {
    // Brand-new station, not a previous rejection/removal. Larry supplied
    // the station's own site, its Cirrus Encore player page
    // (streamdb3web.securenetsystems.net/cirrusencore/KBLD - same template
    // as Hope FM/WVBV and WLWG/WJLW above), and a live sample of the
    // now-playing XML feed showing real, populated title/artist/duration
    // fields - no dead-feed investigation needed here, unlike most other
    // stations added recently. Independently reloaded the player page
    // ~6 minutes after Larry's sample and got a genuinely different
    // title/artist ("Only One Name" / Jordan Colle vs. the original
    // "Altar" / Forrest Frank), confirming the feed updates in real time
    // rather than being frozen. `streamUrl` taken from the player page's
    // own `streamSrcDB` variable, same convention as every other station
    // in this section. "Bold Christian Radio" is the on-air branding.
    id: 'kbld',
    displayName: 'KBLD',
    cityState: 'Kennewick, WA',
    homePage: 'https://www.kbld.com/',
    provider: 'securenetsystems',
    subdomain: 'streamdb3web.securenetsystems.net',
    callSign: 'KBLD',
    streamUrl: 'https://ice7.securenetsystems.net/KBLD',
    // Static station logo (Larry's teal/orange "KBLD Bold Christian Radio"
    // badge - already square, straight resize, no other processing
    // needed), used as a FALLBACK only - unlike every publishedschedule
    // station's staticCoverUrl, this doesn't win over live art. See the
    // coverUrl/coverThumbUrl priority flip in fetchStationNowPlaying,
    // made specifically for this station so it can keep showing real
    // per-track album art from its live feed when a track has it, and
    // only falls back to this badge on tracks like the one this station
    // was added with (<cover> empty).
    staticCoverUrl: '/kbld-icon.png',
    staticCoverThumbUrl: '/kbld-icon-128.png'
  },
  {
    id: 'worshipliferadio',
    displayName: 'WorshipLifeRadio',
    cityState: 'San Clemente, CA',
    homePage: 'https://worshipliferadio.com/',
    provider: 'citrus3',
    panelHost: 'fast.citrus3.com:2020',
    slug: 'worshipliferadio',
    streamUrl: 'https://fast.citrus3.com:8254/stream',
    // Static station logo (Larry's teal/blue wave-and-cross badge - plain
    // white background filling the whole frame, padded onto a white square
    // canvas rather than cropped, then resized), used as a FALLBACK only -
    // same live-art-wins priority as KBLD, since this station's own citrus3
    // feed can return real per-track album art via its albumCover endpoint.
    staticCoverUrl: '/worshipliferadio-icon.png',
    staticCoverThumbUrl: '/worshipliferadio-icon-128.png'
  },
  {
    // First 'azuracast' station - see the provider notes doc for the full
    // writeup. Added 2026-09-25 from Larry's own captured now-playing
    // response (https://www.koinonia-radio.de/api/nowplaying/koinonia_radio,
    // real populated artist/title/art, not a placeholder). Independently
    // re-fetched the same endpoint minutes later and got a genuinely
    // different track ("Supertones - escape from reason" vs. Larry's
    // original "KJ-52 feat. Funky - Fuego"), confirming the feed updates in
    // real time rather than being frozen. streamUrl is already HTTPS (no
    // KYYR/Calvary-PV-Radio-style mixed-content risk), taken directly from
    // the API's own station.listen_url field. homePage is the sponsoring
    // congregation's own site (Larry's link, koinonia-gemeinde.de) rather
    // than the radio platform's own domain (koinonia-radio.de) - the two
    // are related but distinct sites.
    //
    // NOT YET independently confirmed: actual audio playback once embedded
    // on the deployed (HTTPS) map page - only the metadata feed itself has
    // been verified live so far. Per the standard checklist, test real
    // playback on the deployed site before considering this fully done.
    id: 'koinoniaradio',
    displayName: 'Koinonia Radio',
    cityState: 'Hannover, Germany',
    homePage: 'https://www.koinonia-gemeinde.de/',
    provider: 'azuracast',
    host: 'www.koinonia-radio.de',
    shortcode: 'koinonia_radio',
    streamUrl: 'https://www.koinonia-radio.de/listen/koinonia_radio/radio.mp3'
  },
  {
    // Larry supplied this as "Phoenix, AZ" / reach.radio, but the site's
    // own <title> on every page and its About page ("690AM 106.7FM - ON
    // THE AIR IN TUCSON, AZ") both confirm it's actually "Reach Radio
    // Tucson" - flagged to Larry and confirmed correct.
    //
    // Now-playing endpoint (/api/stream-info-sse) found via the page's own
    // Network tab while it was open - not referenced anywhere in the
    // rendered HTML/page text, and Larry couldn't find it either. See
    // fetchReachRadioNowPlaying for the full writeup: this is a bespoke,
    // genuinely open Server-Sent Events connection, not a shared
    // third-party platform. Confirmed genuinely live: the feed's "LIVE THE
    // WORD Friday" / "Eric Souza" matched the site's own displayed
    // schedule at the same moment (next up: "Turning Point" / Dr. David
    // Jeremiah, 4:30-5:00 PM) - not a stale placeholder.
    //
    // scheduleUrl is a SECOND, separate endpoint (the teacher roster, used
    // only for the per-program photo) - added after Larry noticed the site
    // shows a photo and asked where it was coming from. It isn't in the SSE
    // payload; the site's own JS name-matches the live artist against this
    // roster. See fetchReachRadioTeacherRoster for the full writeup. (Was
    // /scheduled-list until the 2026-11 site rebuild - now /api/teachers-list.)
    //
    // streamUrl is Larry's own supplied direct stream URL
    // (reach.radio/api/audio-stream) - already HTTPS, same domain as the
    // page itself, confirmed returning 200 in the browser's own Network
    // tab (no KYYR/Calvary-PV-Radio-style mixed-content risk expected).
    // NOT YET independently confirmed: actual audio playback once embedded
    // on the deployed map page - per the standard checklist, test real
    // playback on the deployed site before considering this fully done.
    id: 'reachradio',
    displayName: 'Reach Radio',
    cityState: 'Tucson, AZ',
    homePage: 'https://reach.radio/',
    provider: 'reachradio',
    // UPDATED 2026-11-18: Reach Radio rebuilt their site (Next.js) and moved
    // both feeds. The old reach.radio/api/stream-info-sse now answers an
    // empty 204 and the old /scheduled-list fragment is gone from the page's
    // own traffic - Now Playing silently went blank on our site. The new
    // locations below were read from the rebuilt site's own Network tab.
    // streamUrl (reach.radio/api/audio-stream) was re-tested in the browser
    // on the same day and still plays, so it is deliberately unchanged.
    nowPlayingUrl: 'https://stream.reach.radio/api/stream-info-sse',
    scheduleUrl: 'https://reach.radio/api/teachers-list',
    streamUrl: 'https://reach.radio/api/audio-stream'
  },
  {
    // Added 2026-11-01. KTWD (Wallace, ID, 103.5 FM) simulcasts KRTM
    // "Bible School Radio" (Aledo, TX), whose own now-playing feeds are
    // meaningless (a frozen filler nowplaying.json and a looping station-ID
    // bumper on the Live365 API - see "KRTM" in
    // radio-station-providers-notes-consolidated.md), so this uses the
    // station's published Program Schedule page instead, transcribed into
    // src/radioSchedules/krtm.js (times assumed Pacific - see that file).
    // Named KTWD at Larry's request; the website and stream are KRTM's.
    // homePage is plain http on purpose: https://www.krtmradio.org refuses
    // connections, the http:// address is the one that loads. streamUrl is
    // the Live365 mount (a28002) from the station's own Listen page;
    // confirmed it reaches "canplay" in a real browser on 2026-11-01.
    id: 'ktwd',
    displayName: 'KTWD',
    cityState: 'Wallace, ID',
    homePage: 'http://www.krtmradio.org/',
    provider: 'publishedschedule',
    schedule: KRTM_SCHEDULE,
    streamUrl: 'https://streaming.live365.com/a28002'
  },
  {
    // Added 2026-11-28. KCZN 105.9 LPFM, an outreach of Calvary Chapel
    // McAllen Metro. The stream is a SHOUTcast v2 server on MyRadioStream
    // (s27, port 15446). Larry checked the station's own played.html page
    // (http://s27.myradiostream.com:15446/played.html?sid=1, the feed its
    // website player reads) and it lists real program and song titles, e.g.
    // "<Host> - Chapter & Verse 11-27-2026", so the live feed is the data
    // source; no published schedule was needed. (The site's schedule page
    // exists but its weekend table stops at 4:30 am.) The stream also plays
    // over HTTPS at the /15446/ path, so host + '/stats?json=1' is assumed
    // to work through the same path the way shoutcheap's /proxy/ ones do -
    // Larry to confirm https://s27.myradiostream.com/15446/stats?json=1
    // returns JSON with a "songtitle" field. Known feed quirks: some entries
    // are file labels or repeat themselves ("ACTO2 - ACTO2"), and talk
    // entries end in a date; shown as the station sends them.
    id: 'kczn',
    displayName: 'KCZN',
    cityState: 'McAllen, TX',
    homePage: 'https://kczncitizenradio.org/',
    provider: 'shoutcast',
    host: 's27.myradiostream.com/15446',
    streamUrl: 'https://s27.myradiostream.com/15446/listen.mp3'
  },
  {
    // Added 2026-12-12. KWLK, the radio ministry of Calvary Chapel
    // Susanville (Susanville, CA). A SecureNetSystems v5 station, but its
    // now-playing feed (player_status_update/KWLK.xml) answers HTTP 200 with
    // the soft-404 text "The system cannot find the file specified" - same
    // dead-feed case as KGPS/GraceFM - so this uses the station's published
    // Schedule grid instead, transcribed into src/radioSchedules/kwlk.js
    // (Pacific time, confirmed by Larry; see that file's header for the
    // judgment calls and the few names still to confirm). streamUrl was read
    // from the player page's own Network traffic (ice6 host, HTTP 200) and
    // in a test from a non-station page it loaded and reported "canplay" with
    // no error; real playback is still to be confirmed on the deployed site.
    // The 60-day published-schedule re-check task picks this station up on
    // its own (it reads RADIO_STATIONS for provider 'publishedschedule').
    // K-Book 93.3 (Reno) was rejected earlier for an HTTP-only stream; this
    // one is HTTPS, which is why KWLK could be added.
    id: 'kwlk',
    displayName: 'KWLK',
    cityState: 'Susanville, CA',
    homePage: 'https://www.kwlkradio.com/',
    provider: 'publishedschedule',
    schedule: KWLK_SCHEDULE,
    streamUrl: 'https://ice6.securenetsystems.net/KWLK',
    // Static station logo (the station has no per-program art and its XML
    // feed is dead). Larry saved the logo from the station's player page;
    // given the same rounded-square treatment as the other
    // publishedschedule icons (512 and 128 px).
    staticCoverUrl: '/kwlk-icon.png',
    staticCoverThumbUrl: '/kwlk-icon-128.png'
  },
  {
    // Added 2026-12-12. WDHP.faith - "We Declare His Praise by Faith Radio
    // Ministry", an internet-only station (no church operator, no city or
    // state stated anywhere on its site). Streams from Radiomast; the page
    // itself only shows the HLS (.m3u8) link, but Radiomast's plain
    // https://streams.radiomast.io/{streamId} URL for the same stream id
    // returns audio/mpeg and in a test from the station's own page it loaded
    // and reported "canplay" with no error, so a plain <audio> tag works
    // (no hls.js needed). Its /metadata feed answers with an empty title, so
    // this uses the published Schedule page instead, transcribed into
    // src/radioSchedules/wdhp.js. TIME ZONE IS AN ASSUMPTION (Mountain) -
    // the page names none; Larry noticed the site's contact phone number has
    // a Denver, CO area code. See that file's header.
    // Logo: Larry saved the station's black line-art logo (200x220,
    // transparent background); it sits on a white rounded square so it stays
    // visible on the dark player. The 60-day published-schedule re-check
    // picks this station up automatically.
    id: 'wdhp',
    displayName: 'WDHP',
    cityState: 'Internet only',
    homePage: 'https://www.wdhp.faith/',
    provider: 'publishedschedule',
    schedule: WDHP_SCHEDULE,
    streamUrl: 'https://streams.radiomast.io/b9c5bb13-cae1-4f22-b98c-aabd3bc215de',
    staticCoverUrl: '/wdhp-icon.png',
    staticCoverThumbUrl: '/wdhp-icon-128.png'
  }
  // KYYR "The Bridge of Hope" (Yakima, WA) was added here 2026-09-23, then
  // REMOVED the same day - the stream itself doesn't reliably play over
  // HTTPS (mixed-content block on the plain-HTTP URL; the platform's own
  // HTTPS-safe replacement returned a persistent 502). Schedule data and
  // logo are kept on disk (src/radioSchedules/kyyr.js, public/kyyr-icon*.png)
  // for a fast re-add once Larry hears back from the station's radio tech.
  // Full story: "KYYR 'The Bridge of Hope' (Yakima, WA)" in
  // radio-station-published-schedule-notes.md.
];

// Extracts <title>, <artist>, and <cover> from the small XML feed each
// SecureNetSystems station exposes. Deliberately simple regex extraction is
// fine here (unlike the Conference ticker's messy nested HTML) because this
// is clean, predictable, machine-generated XML with no nesting to worry
// about. <cover> is the station's own album-art/show-image URL - Icecast has
// no equivalent field, so coverUrl is SecureNetSystems-only and callers must
// treat it as optional.
function parseSecureNetSystemsXml(xml) {
  const titleMatch = xml.match(/<title>([\s\S]*?)<\/title>/i);
  const artistMatch = xml.match(/<artist>([\s\S]*?)<\/artist>/i);
  const coverMatch = xml.match(/<cover>([\s\S]*?)<\/cover>/i);
  const coverUrl = coverMatch ? decodeEntities(coverMatch[1]).trim() : '';
  return {
    title: titleMatch ? decodeEntities(titleMatch[1]).trim() : '',
    artist: artistMatch ? decodeEntities(artistMatch[1]).trim() : '',
    coverUrl: coverUrl || null
  };
}

// Extracts now-playing info from Live365's public station JSON endpoint
// (https://api.live365.com/station/{mountId}). Undocumented but stable -
// same shape confirmed by station page inspection. Talk/spoken segments
// report a real title with an empty artist string (e.g. "Revival_Radio"),
// which is expected, not a failure - only treat completely missing data as
// absent. The "art" field always points at a static Live365 placeholder
// image (".../blankart.jpg") when no real cover exists, so that specific
// URL is filtered out to null rather than shown as if it were real artwork.
function parseLive365Json(rawJson, station) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid Live365 JSON response');
  }

  const track = data && data['current-track'];
  const rawCover = track && typeof track.art === 'string' ? track.art.trim() : '';
  const isPlaceholderArt = /blankart\.jpg$/i.test(rawCover);

  let title = track && typeof track.title === 'string' ? track.title.trim() : '';
  let artist = track && typeof track.artist === 'string' ? track.artist.trim() : '';

  // Opt-in escape hatch: confirmed in production that not every Live365
  // station populates title/artist as genuinely separate fields the way
  // WRDJ does - WGLJ's automation instead crams "artist - title" into the
  // title field itself as one lowercase string, leaving artist genuinely
  // empty (e.g. title:"laura story - who is like our god", artist:"").
  // Only attempt the split when a station is flagged for it AND artist is
  // actually empty (so a station's own already-correct artist - like a
  // station-ID entry that happens to have "IID" as a real artist value -
  // is never overwritten by a guessed split). Also intentionally does NOT
  // attempt to fix the lowercase casing - guessing correct title-case for
  // arbitrary artist names (apostrophes, ampersands, initials) risks
  // introducing new wrong-looking mistakes, so it's displayed as-is.
  if (station && station.splitCombinedTitle && !artist) {
    const sepIndex = title.indexOf(' - ');
    if (sepIndex !== -1) {
      artist = title.slice(0, sepIndex).trim();
      title = title.slice(sepIndex + 3).trim();
    }
  }

  return {
    title: title,
    artist: artist,
    coverUrl: rawCover && !isPlaceholderArt ? rawCover : null
  };
}

// Extracts now-playing info from an Icecast status-json.xsl response. Unlike
// SecureNetSystems, Icecast reports a single combined "title" field rather
// than separate title/artist fields - by convention it's usually formatted
// as "Artist - Track" (or "Host - Program" for talk stations), so we split
// on the first " - " to recover both. If a station's title doesn't follow
// that convention, we fall back to treating the whole string as the title
// with no artist, rather than guessing wrong.
// CCVB-style titles (added 2026-10-31): "CODE - Program - Host - Host - File-ID",
// e.g. "SAS - Sword And Spirit - Zak Vazquez - Zak Vazquez  - SAS-2026.10.30".
// The station's own player takes part 2 (the program) when a title has more
// than two parts. We do the same, and add the host as "Program - Host" only
// when the feed clearly carries it: parts 3 and 4 are the same non-empty text
// (the host repeated) and the program name doesn't already contain it. In any
// other shape (episode titles, dates, missing fields) only the program name
// is shown, which is always at least what the station's own page shows.
// Returns '' when the title doesn't have more than two parts, so the caller
// falls back to the normal "Artist - Track" handling (songs etc.).
function parseCodeProgramHostTitle(rawTitle) {
  const parts = String(rawTitle).split(' - ').map(function(p) { return p.replace(/\s+/g, ' ').trim(); });
  if (parts.length <= 2) return '';
  const program = parts[1];
  if (!program) return '';
  const host = parts[2];
  const hostRepeated = parts.length >= 4 && host && host.toLowerCase() === parts[3].toLowerCase();
  if (hostRepeated && program.toLowerCase().indexOf(host.toLowerCase()) === -1) {
    return program + ' - ' + host;
  }
  return program;
}

function parseIcecastJson(rawJson, station) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid Icecast JSON response');
  }

  // status-json.xsl returns "source" as a single object when the server has
  // just one mount, but as an array when it has several. Requesting with
  // ?mount= should always give us a single object, but handle the array
  // shape too in case a server ever ignores that filter.
  let source = data && data.icestats && data.icestats.source;
  if (Array.isArray(source)) source = source[0];

  const rawTitle = source && typeof source.title === 'string' ? source.title.trim() : '';
  if (!rawTitle) return { title: '', artist: '', coverUrl: null };

  // Opt-in escape hatch for talk/teaching stations whose titles legitimately
  // contain " - " but aren't an "Artist - Track" pair at all (confirmed in
  // production - KQIP reports scripture references like "Jeremiah 49 -
  // Jeremiah", which the split below would otherwise misreport as if
  // "Jeremiah 49" were a musical artist's name). Defaults to the normal
  // split behavior for every other Icecast station - only set
  // noArtistSplit: true on a station when its real titles have been
  // confirmed to need this.
  if (station && station.noArtistSplit) {
    return { title: rawTitle, artist: '', coverUrl: null };
  }

  if (station && station.programFromTitleParts) {
    const programTitle = parseCodeProgramHostTitle(rawTitle);
    if (programTitle) return { title: programTitle, artist: '', coverUrl: null };
  }

  const sepIndex = rawTitle.indexOf(' - ');
  if (sepIndex !== -1) {
    return {
      artist: rawTitle.slice(0, sepIndex).trim(),
      title: rawTitle.slice(sepIndex + 3).trim(),
      coverUrl: null
    };
  }

  // Some stations (confirmed in production - WRBP 92.5FM) report an empty
  // artist as a bare leading "- Title" instead of omitting the separator
  // entirely. After trimming the string, that leaves a stray "- " prefix
  // that the split above won't catch (no leading space left to match
  // " - " against) - strip it here so the ticker doesn't show a dangling
  // dash with no artist before it.
  const bareTitle = rawTitle.replace(/^-\s+/, '').trim();
  return { title: bareTitle, artist: '', coverUrl: null };
}

// Extracts now-playing info from a Futuri/streamon.fm "current.json"
// metadata endpoint. Confirmed via a real response to return a one-element
// array (not a bare object like Icecast's single-mount case) using ID3
// frame names as keys: TIT2 for title, TPE1 for artist, WXXX_album_art for
// cover art. WXXX_album_art can be present but an empty string when the
// current program has no art configured (seen in production - a talk show
// with no art, vs. a music track that would have one), so treat blank the
// same as absent rather than showing a broken image.
function parseFuturiJson(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid Futuri JSON response');
  }

  const entry = Array.isArray(data) ? data[0] : data;
  if (!entry) return { title: '', artist: '', coverUrl: null };

  const title = typeof entry.TIT2 === 'string' ? entry.TIT2.trim() : '';
  const artist = typeof entry.TPE1 === 'string' ? entry.TPE1.trim() : '';
  const coverUrl = typeof entry.WXXX_album_art === 'string' && entry.WXXX_album_art.trim()
    ? entry.WXXX_album_art.trim()
    : null;

  return { title: title, artist: artist, coverUrl: coverUrl };
}

// Extracts now-playing info from a SoCast player's now-playing feed. Unlike
// the other providers, this isn't bare JSON - it's JSONP, a JS-callback
// wrapper around a JSON object (confirmed via a real response:
// `jsonpcallback({...});`), designed to be loaded via a <script> tag on the
// station's own player page rather than fetched and parsed directly. We
// don't execute it as script - just regex out the object literal and
// Extracts on-air program info from a SoCast station's "currentProgram" API
// - a WordPress REST route hosted on the STATION'S OWN domain (not the
// shared socast-public.s3.amazonaws.com infrastructure used by the
// song-tracking feed we tried first). Confirmed via a real response to be
// the correct source for actual show/host identity (e.g. "Pastor Ed
// Taylor / Abounding Grace") - the song-based np_x_x.js feed we originally
// wired up instead tracks background music cues, which for a talk station
// never reflects who's actually on air, even though both feeds technically
// "work" and return data.
//
// Response is JSONP (see parseSocastJsonp's comment for what that means),
// but with a dynamically-generated callback name unique per request
// (e.g. "jQuery19105312052787680952_1787330750766") rather than a fixed
// literal - the regex below matches any valid identifier as the wrapper
// function name rather than requiring one specific name.
function parseSocastProgramJsonp(raw) {
  const wrapperMatch = raw.match(/^\s*[\w$]+\(([\s\S]*)\)\s*;?\s*$/);
  if (!wrapperMatch) throw new Error('Unexpected SoCast program response format');

  let parsed;
  try {
    parsed = JSON.parse(wrapperMatch[1]);
  } catch (err) {
    throw new Error('Invalid SoCast program JSON payload');
  }

  if (!parsed || parsed.status !== 'success' || !parsed.data) {
    return { title: '', artist: '', coverUrl: null };
  }

  // No separate "artist" concept for a program schedule - program_name is
  // already the full descriptive string (e.g. "Host Name / Show Title"),
  // so it goes entirely into title with artist left blank. The frontend's
  // existing "no artist -> just show the title" fallback handles this the
  // same way it already does for Icecast stations with no artist data.
  const title = typeof parsed.data.program_name === 'string' ? parsed.data.program_name.trim() : '';

  // program_button has been the populated one in practice (a host photo);
  // program_header_img/program_mobile_img are alternate fields in the same
  // payload shape that were empty strings in the one real response we've
  // confirmed, but checked here in case a different program populates one
  // of those instead.
  let coverUrl = null;
  if (typeof parsed.data.program_button === 'string' && parsed.data.program_button.trim()) {
    coverUrl = parsed.data.program_button.trim();
  } else if (typeof parsed.data.program_header_img === 'string' && parsed.data.program_header_img.trim()) {
    coverUrl = parsed.data.program_header_img.trim();
  } else if (typeof parsed.data.program_mobile_img === 'string' && parsed.data.program_mobile_img.trim()) {
    coverUrl = parsed.data.program_mobile_img.trim();
  }

  return { title: title, artist: '', coverUrl: coverUrl };
}

// Extracts the "Now playing" line from a WordPress "radiostation" theme's
// showPlaying.php feed. This is plain HTML (not XML/JSON) built for a
// browser to display and auto-refresh directly (the response includes its
// own <script>setTimeout(...location.reload...)</script> - we ignore that,
// we just re-fetch on our own poll schedule instead) - confirmed via a real
// response to look like:
//   <div id='nowPlaying'>...
//     <b><i><u>Played earlier</u></i></b><br/>Song by Artist<br/>...
//     <b><i><u>Now playing</u></i></b><br/><b>Title by Artist</b><br/>
//     <b><i><u>Up next</u></i></b><br/>Song by Artist
//   </div>
// Only the bolded "Now playing" line is what we want. Each line follows a
// "{title} by {artist}" convention - split on the first " by " the same
// way other providers split on " - ".
function parseWpShowPlayingHtml(html) {
  const nowPlayingMatch = html.match(/Now playing<\/u><\/i><\/b><br\s*\/?>\s*<b>([\s\S]*?)<\/b>/i);
  if (!nowPlayingMatch) return { title: '', artist: '', coverUrl: null };

  const raw = decodeEntities(nowPlayingMatch[1].replace(/<[^>]+>/g, '')).trim();
  if (!raw) return { title: '', artist: '', coverUrl: null };

  const sepIndex = raw.indexOf(' by ');
  if (sepIndex === -1) return { title: raw, artist: '', coverUrl: null };
  return {
    title: raw.slice(0, sepIndex).trim(),
    artist: raw.slice(sepIndex + 4).trim(),
    coverUrl: null
  };
}

// Safe JSON.parse that returns null on failure instead of throwing - used
// by parseRadioMastSse below to try a few candidate shapes in order rather
// than committing to one and failing hard if it's wrong.
function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

// Extracts now-playing info from a RadioMast.io stream's metadata feed.
// Confirmed via a real response to be:
//   { "metadata": "05 You Say - Laura Daigle", "metadata_ext": {} }
// RadioMast's own docs describe this as a Server-Sent Events endpoint
// (`new EventSource(streamUrl + "/metadata")`), meant to push updates
// indefinitely - a fundamentally different shape than every other
// provider here (all one-shot GET+parse). We don't hold the connection
// open; a single fetch() is enough since the current state is sent
// immediately upon connecting, and we just read whatever arrives first.
// The exact raw wire format (proper "data: {...}" SSE framing vs. what
// look liked bare JSON in manual testing) wasn't fully pinned down, so
// this tries a few candidate shapes in order rather than assuming one:
//   1. The whole response is bare JSON, no framing at all.
//   2. Proper SSE framing - a "data: {...}" line as the first event.
//   3. Last resort - the first {...} span found anywhere in the text.
function parseRadioMastSse(raw) {
  const trimmed = raw.trim();
  let data = tryParseJson(trimmed);

  if (!data) {
    const firstEvent = trimmed.split(/\r?\n\r?\n/)[0];
    const dataLine = firstEvent.split(/\r?\n/).filter(function(line) {
      return line.indexOf('data:') === 0;
    })[0];
    if (dataLine) data = tryParseJson(dataLine.slice(dataLine.indexOf(':') + 1).trim());
  }

  if (!data) {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (match) data = tryParseJson(match[0]);
  }

  if (!data) throw new Error('Unexpected RadioMast metadata response format');

  const combined = typeof data.metadata === 'string' ? data.metadata.trim() : '';
  if (!combined) return { title: '', artist: '', coverUrl: null };

  // Combined string convention here is "{Title} - {Artist}" (confirmed:
  // "05 You Say - Laura Daigle" - Laura Daigle is the artist) - the
  // OPPOSITE order from Icecast's "{Artist} - {Track}" convention, so
  // don't copy that split blindly for a future RadioMast station.
  const sepIndex = combined.indexOf(' - ');
  if (sepIndex === -1) return { title: combined, artist: '', coverUrl: null };

  let title = combined.slice(0, sepIndex).trim();
  const artist = combined.slice(sepIndex + 3).trim();

  // Strips a leading track-number prefix some automation systems include
  // (confirmed in production: "05 You Say" for a track actually titled
  // "You Say") - inferred from a single real example, may need revisiting
  // if a future station's real titles legitimately start with a number.
  title = title.replace(/^\d{1,3}[\s.]+/, '');

  return { title: title, artist: artist, coverUrl: null };
}

// Extracts now-playing info from a Live365 HLS media playlist's embedded
// #EXTINF tags - a completely different (and much simpler) mechanism than
// Live365's SSE-based `/metadata` endpoint, which we deliberately decided
// NOT to build (see the "Providers we looked at and deliberately did NOT
// build" doc section - that endpoint appeared to require spoofing Origin/
// Referer headers to impersonate Live365's own player). This one needs
// none of that: the current track is sitting in plain text inside the
// public playlist file every segment already carries, confirmed via a
// real response:
//   #EXTINF:4.96327,PASTOR JOHN THOMAS - IN THE POTTERS HAND
//   /L2ExMDY2NQ../.../segment-163670.mp3?listeningSessionId=...
// Multiple #EXTINF lines can appear per fetch (one per segment in the
// current sliding window) - we want the LAST one, since segments are
// listed oldest-to-newest and the last is the most recently added.
function parseLive365HlsPlaylist(m3u8Text) {
  const matches = [...m3u8Text.matchAll(/^#EXTINF:[\d.]+,(.*)$/gm)];
  if (!matches.length) return { title: '', artist: '', coverUrl: null };

  const combined = matches[matches.length - 1][1].trim();
  if (!combined) return { title: '', artist: '', coverUrl: null };

  // Convention here is "{Artist} - {Title}" (confirmed: "PASTOR JOHN
  // THOMAS - IN THE POTTERS HAND" - a preacher's name, then the sermon
  // title) - same order as Icecast's split, NOT RadioMast's reversed one.
  const sepIndex = combined.indexOf(' - ');
  if (sepIndex === -1) return { title: combined, artist: '', coverUrl: null };
  return {
    artist: combined.slice(0, sepIndex).trim(),
    title: combined.slice(sepIndex + 3).trim(),
    coverUrl: null
  };
}

// Extracts now-playing info from a Shoutcast v2 server's native status
// endpoint. Distinct from `icecast` above - Shoutcast and Icecast are
// different streaming server software with different native formats, even
// though shared hosts like shoutcheap.com can host either kind. Confirmed
// via a real response that some shoutcheap.com proxies serve the audio
// stream itself (not JSON) at the Icecast-style `status-json.xsl` path -
// worth checking whether a "shoutcheap.com" station is actually Icecast or
// Shoutcast under the hood before assuming which provider applies.
//
// Response shape (confirmed via a real response):
//   { "songtitle": "Chris Falson - I See the Lord", "servertitle": "...", ... }
// `songtitle` follows the same "Artist - Track" convention as Icecast, so
// the split logic is identical.
function parseShoutcastJson(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid Shoutcast JSON response');
  }

  const combined = typeof data.songtitle === 'string' ? data.songtitle.trim() : '';
  if (!combined) return { title: '', artist: '', coverUrl: null };

  const sepIndex = combined.indexOf(' - ');
  if (sepIndex === -1) return { title: combined, artist: '', coverUrl: null };
  return {
    artist: combined.slice(0, sepIndex).trim(),
    title: combined.slice(sepIndex + 3).trim(),
    coverUrl: null
  };
}

// Extracts now-playing info from ElasticPlayer's "history" endpoint
// (https://www.elasticplayer.xyz/api/v1/radio/{id}/history). Returns an
// array, most-recent-first (by created_at) - index 0 is the current/last
// item. Unlike Icecast/Shoutcast, there's no separate title/artist -
// everything is a single freeform "meta" string, and its internal format
// is inconsistent (some entries look like "Speaker - Series - Episode",
// others like "260505 THE WATCHMAN CALL - THE TIMELINE OF END TIMES -
// PART 5 -" where the leading segment is a program/date code, not a
// person's name). Splitting on " - " would mislabel those as an artist,
// so - same principle as other inconsistent talk-station formats
// elsewhere in this file - the whole string is kept as the title with no
// artist, rather than guessing wrong.
function parseElasticPlayerJson(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid ElasticPlayer JSON response');
  }

  const latest = Array.isArray(data) && data.length > 0 ? data[0] : null;
  const rawMeta = latest && typeof latest.meta === 'string' ? latest.meta.trim() : '';
  const rawCover = latest && typeof latest.image_url === 'string' ? latest.image_url.trim() : '';

  return {
    title: rawMeta,
    artist: '',
    coverUrl: rawCover || null
  };
}

// Extracts now-playing info from streamingrad.io's metadata endpoint
// (https://streamingrad.io/streaming-audio/live.php?action=metadata&id_player={id}).
// Confirmed response shape - a single object (not an array, unlike
// ElasticPlayer), with title/artist as separate fields already:
//   {"state":"1","metadata":{"title":"GREEDY","artist":"","imageDefault":
//    "img.php?...","image":"https://is1-ssl.mzstatic.com/...400x400bb.jpg",
//    "trackViewUrl":"https://music.apple.com/..."}}
// artist was empty in the one response seen so far - kept as-is rather
// than assumed broken, same principle as other providers with
// talk/instrumental content that legitimately has no artist.
function parseStreamingRadIoJson(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid streamingrad.io JSON response');
  }

  const meta = data && data.metadata;
  const rawCover = meta && typeof meta.image === 'string' ? meta.image.trim() : '';

  return {
    title: meta && typeof meta.title === 'string' ? meta.title.trim() : '',
    artist: meta && typeof meta.artist === 'string' ? meta.artist.trim() : '',
    coverUrl: rawCover || null
  };
}

// Extracts now-playing info from an "aio-radio" player (hosted on
// {host}/{playerId}/ - first station: Faith FM, Eastern Long Island, NY).
// Endpoint: https://{host}/{playerId}/?c={channel name}&_={timestamp}
//
// Confirmed responses (2026-12-22, real):
//   program: {"cache-time":14,"artist":"<host name>",
//             "title":"GI2026-12-22 -  Grace Infusion",
//             "image":"tmp\/images\/<name>.jpg"}
//   song:    {"cache-time":14,"artist":"Andy Williams",
//             "title":"Silver Bells -  Merry Christmas",
//             "image":"\/\/de5.streamingpulse.com\/app\/cache\/andy.williams.jpeg"}
// Before the station switched its metadata on, the same call returned only
// {"cache-time":14} - that (no title) comes back here as a blank title.
//
// - Programs arrive as a playout file label: "<code><air date> - <program>"
//   (GI2026-12-22). The code + date prefix is stripped so only the program
//   name shows. Songs are left as sent, with the doubled space collapsed.
// - The image is either a path relative to the player page ({host}/{playerId}/)
//   or protocol-relative (//host/path); both are made absolute https URLs.
//   No image -> null, and the station's static logo is used instead.
// - There is no timestamp in the response, so a stuck feed can't be detected
//   from the data itself.
function parseAioRadioJson(rawJson, station) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid aio-radio JSON response');
  }

  const clean = function(v) {
    return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  };
  let title = clean(data && data.title);
  // "GI2026-12-22 - Grace Infusion" -> "Grace Infusion"
  title = title.replace(/^[A-Za-z0-9_]*?\d{4}-\d{2}-\d{2}\s*-\s*/, '');
  const artist = clean(data && data.artist);

  let coverUrl = null;
  const rawImage = clean(data && data.image);
  if (rawImage) {
    if (rawImage.indexOf('//') === 0) {
      coverUrl = 'https:' + rawImage;
    } else if (/^https:\/\//i.test(rawImage)) {
      coverUrl = rawImage;
    } else if (/^http:\/\//i.test(rawImage)) {
      coverUrl = 'https://' + rawImage.slice(7);
    } else if (station && station.host && station.playerId) {
      coverUrl = 'https://' + station.host + '/' + station.playerId + '/' + encodeURI(rawImage.replace(/^\/+/, ''));
    }
  }

  return { title: title, artist: artist, coverUrl: coverUrl };
}

// Extracts now-playing info from Radio.co's official public status API
// (https://public.radio.co/stations/{stationId}/status) - a well-
// documented platform, unlike most other providers in this file which
// had to be reverse-engineered.
//
// Confirmed response shape (real, live data - KLYT-FM):
//   {"current_track":{"title":"The Love I Have For You  Colton Dixon",
//    "artwork_url":"https://images.radio.co/...jpg", ...}, ...}
//
// IMPORTANT: current_track has NO separate artist field at all - just one
// "title" string. Confirmed via real production data that this platform
// mixes TWO different internal conventions within that single field,
// inconsistently:
//   - actual songs: "{Track Title}  {Artist}" (note: double space, not a
//     dash like Icecast/Shoutcast's "{Artist} - {Track}" convention)
//   - station liners/promos/vignettes: "{Description} BY {Attribution}"
//     (sometimes with nothing after "BY" at all)
// Since these two formats are mixed together in the same feed with no
// reliable way to tell which is which before parsing, splitting on either
// pattern risks mangling the other category. Per the same principle used
// for other inconsistent-format stations elsewhere in this file, the
// whole string is kept as-is as the title with an empty artist, rather
// than guess wrong.
function parseRadioCoJson(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid Radio.co JSON response');
  }

  const track = data && data.current_track;
  const rawCover = track && typeof track.artwork_url === 'string' ? track.artwork_url.trim() : '';

  return {
    title: track && typeof track.title === 'string' ? track.title.trim() : '',
    artist: '',
    coverUrl: rawCover || null
  };
}

// Extracts now-playing info from Radio.co's newer v2 public track API
// (https://public.radio.co/api/v2/{stationId}/track/current) - unlike the
// older /stations/{id}/status endpoint above (which only returns a single
// combined "title" string with no artist field), this v2 endpoint returns
// track_artist and track_title as clean, already-split fields - no
// guessing/parsing needed at all.
//
// Confirmed real response shape (KPTG):
//   {"data":{"title":"Raul Ries - Somebody Loves You","start_time":"...",
//    "artwork_urls":{"standard":"https://images.radio.co/album_art/....jpg",
//    "large":"...jpg"},"track_artist":"Raul Ries",
//    "track_title":"Somebody Loves You", ...}}
//
// Note: "artwork_urls.standard" is used over "large" per station owner's
// instruction - both are valid jpg URLs, just different sizes.
function parseRadioCoV2Json(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid Radio.co v2 JSON response');
  }

  const track = parsed && parsed.data;
  const rawCover = track && track.artwork_urls && typeof track.artwork_urls.standard === 'string'
    ? track.artwork_urls.standard.trim()
    : '';

  let title = track && typeof track.track_title === 'string' ? track.track_title.trim() : '';
  let artist = track && typeof track.track_artist === 'string' ? track.track_artist.trim() : '';

  // Added 2026-10-31 (SonSaltLight Radio). Some stations' podcast/program
  // files carry the program name in track_artist only and leave
  // track_title empty (e.g. track_artist "IDHEF_Midweek-Podcast_...",
  // track_title ""). The player shows a plain "Live" when the title is
  // empty and ignores the artist, so a perfectly good program label was
  // being hidden. In that case use the feed's own combined "title" field
  // (the same text the station's own player shows), or the artist if that
  // is missing, as the title and leave the artist blank - which also
  // avoids showing "X - X". Normal songs (both fields filled) are untouched.
  if (!title && artist) {
    const combined = track && typeof track.title === 'string' ? track.title.trim() : '';
    title = combined || artist;
    artist = '';
  }

  return {
    title: title,
    artist: artist,
    coverUrl: rawCover || null
  };
}

// Extracts now-playing info from RadioKing's public widget API
// (https://api.radioking.io/widget/radio/{slug}/track/current) - a clean,
// well-documented single-object response with title/artist already
// properly split into separate fields, no combined-string parsing needed
// at all (unlike Icecast/Shoutcast's "{Artist} - {Track}" convention, or
// Live365/ElasticPlayer's occasional single-field quirks elsewhere in
// this file). Confirmed real response shape:
//   {"id":95994476,"artist":"Lloyd Pulley","title":"BRIDGING THE GAP",
//    "album":"...","is_live":false,"cover":"https://image.radioking.io/...",
//    "default_cover":true, ...}
// "default_cover":true means "cover" is just a generic station logo
// placeholder rather than real per-track artwork - filtered out the same
// way Live365's blankart.jpg placeholder is, rather than shown as if it
// were genuine cover art.
function parseRadioKingJson(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid RadioKing JSON response');
  }

  const rawCover = data && typeof data.cover === 'string' ? data.cover.trim() : '';
  const isDefaultCover = !!(data && data.default_cover);

  return {
    title: data && typeof data.title === 'string' ? data.title.trim() : '',
    artist: data && typeof data.artist === 'string' ? data.artist.trim() : '',
    coverUrl: rawCover && !isDefaultCover ? rawCover : null
  };
}

// Extracts now-playing info from AzuraCast's public station API
// (https://{host}/api/nowplaying/{shortcode}) - a large, well-documented
// JSON payload (station config, live-DJ status, song history, playing-next),
// of which we only need one nested object. Confirmed real response shape
// (Koinonia Radio):
//   {"station": {...}, "now_playing": {"song": {"artist":"KJ-52 feat. Funky",
//   "title":"Fuego","art":"https://www.koinonia-radio.de/api/station/1/
//   art/....jpg", ...}, ...}, ...}
// artist/title arrive already cleanly split (no "Artist - Title" combined
// string to parse, unlike Icecast/Shoutcast), and per-track cover art is
// right there in the same object - no separate artwork call needed, unlike
// radioboss/citrus3/triton above.
function parseAzuraCastJson(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('Invalid AzuraCast JSON response');
  }

  const song = data && data.now_playing && data.now_playing.song;
  const rawCover = song && typeof song.art === 'string' ? song.art.trim() : '';

  return {
    title: song && typeof song.title === 'string' ? song.title.trim() : '',
    artist: song && typeof song.artist === 'string' ? song.artist.trim() : '',
    coverUrl: rawCover || null
  };
}

// Registry of provider-specific fetch+parse logic. Every provider must
// expose buildNowPlayingUrl(station) and parse(rawText), and parse() must
// always return { title, artist, coverUrl } regardless of the provider's own
// native format (XML here, but a future provider might be JSON) - that's the
// one contract the ticker rendering code relies on. coverUrl is null for any
// provider (like Icecast) that doesn't expose station/show artwork. Adding a
// future non-SecureNetSystems station (streamon.fm, Live365, etc.) means
// adding one new entry here, not touching the handler, the cache logic, or
// the frontend at all.
const RADIO_PROVIDERS = {
  securenetsystems: {
    buildNowPlayingUrl: function(station) {
      return 'https://' + station.subdomain + '/player_status_update/' + station.callSign + '.xml';
    },
    parse: parseSecureNetSystemsXml
  },
  icecast: {
    buildNowPlayingUrl: function(station) {
      return 'https://' + station.host + '/status-json.xsl?mount=/' + station.mount;
    },
    parse: parseIcecastJson
  },
  futuri: {
    buildNowPlayingUrl: function(station) {
      return 'https://yp.cdnstream1.com/metadata/' + station.mount + '/current.json';
    },
    parse: parseFuturiJson
  },
  socast: {
    buildNowPlayingUrl: function(station) {
      return 'https://' + station.domain + '/api/music/currentProgram?jsonpcallback=npCallback&accountID=' + station.accountId + '&_=' + Date.now();
    },
    parse: parseSocastProgramJsonp
  },
  wpshowplaying: {
    buildNowPlayingUrl: function(station) {
      return station.npUrl;
    },
    parse: parseWpShowPlayingHtml
  },
  live365json: {
    buildNowPlayingUrl: function(station) {
      return 'https://api.live365.com/station/' + station.mountId;
    },
    parse: parseLive365Json
  },
  live365hls: {
    // Deliberately named distinctly from a hypothetical future
    // "live365sse"-style provider - this is NOT the same mechanism as the
    // rejected SSE endpoint, and shouldn't be confused with it later.
    // Uses fetchAndParse (not buildNowPlayingUrl/parse) because the real
    // media playlist lives behind a master-playlist redirect that has to
    // be followed fresh every poll - see fetchLive365NowPlaying above.
    fetchAndParse: fetchLive365NowPlaying
  },
  radiomast: {
    // Metadata URL is always just the stream URL itself + "/metadata"

    // (confirmed via RadioMast's own docs and a real response) - no
    // separate station-specific field needed beyond the streamUrl every
    // station already has for playback.
    buildNowPlayingUrl: function(station) {
      return station.streamUrl + '/metadata';
    },
    parse: parseRadioMastSse
  },
  shoutcast: {
    buildNowPlayingUrl: function(station) {
      return 'https://' + station.host + '/stats?json=1';
    },
    parse: parseShoutcastJson
  },
  aiir: {
    // Aiir's now-playing data isn't served over plain HTTP at all - the
    // player's own JS subscribes over a WebSocket and gets pushed a
    // snapshot immediately, then just heartbeats every few minutes to
    // keep the connection alive (confirmed via the browser's own
    // Network > Socket traffic: subscribe -> full nowPlaying payload in
    // well under a second -> {"action":"heartbeat"} every ~4 min after
    // that). So we don't poll on our own schedule - we open a fresh
    // connection, subscribe, take the first real payload, and close.
    // Needs fetchAndParse (see live365hls above for the general pattern)
    // since this is nothing like a single buildNowPlayingUrl+parse fetch.
    fetchAndParse: fetchAiirNowPlaying
  },
  elasticplayer: {
    buildNowPlayingUrl: function(station) {
      return 'https://www.elasticplayer.xyz/api/v1/radio/' + station.radioId + '/history?ts=' + Date.now();
    },
    parse: parseElasticPlayerJson
  },
  streamingradio: {
    buildNowPlayingUrl: function(station) {
      return 'https://streamingrad.io/streaming-audio/live.php?action=metadata&id_player=' + station.idPlayer;
    },
    parse: parseStreamingRadIoJson
  },
  aioradio: {
    // "aio-radio" player hosted on maindigitalstream.com (audio itself on
    // streamingpulse.com). Needs station.host, station.playerId and
    // station.channel - see parseAioRadioJson above.
    buildNowPlayingUrl: function(station) {
      return 'https://' + station.host + '/' + station.playerId + '/?c=' + encodeURIComponent(station.channel) + '&_=' + Date.now();
    },
    parse: parseAioRadioJson
  },
  radioco: {
    buildNowPlayingUrl: function(station) {
      return 'https://public.radio.co/stations/' + station.stationId + '/status';
    },
    parse: parseRadioCoJson
  },
  radiocov2: {
    buildNowPlayingUrl: function(station) {
      return 'https://public.radio.co/api/v2/' + station.stationId + '/track/current';
    },
    parse: parseRadioCoV2Json
  },
  radioking: {
    buildNowPlayingUrl: function(station) {
      return 'https://api.radioking.io/widget/radio/' + station.slug + '/track/current';
    },
    parse: parseRadioKingJson
  },
  radioboss: {
    // Uses fetchAndParse even though this is only ONE HTTP call - a
    // different reason than live365hls/aiir's multi-call chains above.
    // RadioBoss's now-playing JSON has no cover-art field in the response
    // body at all; the artwork lives at a separate, predictable URL keyed
    // by the same station id used in the now-playing request
    // (https://c5.radioboss.fm/w/artwork/{stationId}.jpg, confirmed via
    // the station's own embedded widget markup) - fetchAndParse is the
    // only shape that gets station.stationId available alongside the
    // parsed response to build that URL.
    fetchAndParse: fetchRadioBossNowPlaying
  },
  reachradio: {
    // Bespoke to this one station's own site - see fetchReachRadioNowPlaying
    // above for the full writeup. fetchAndParse needed because this is a
    // genuinely open Server-Sent Events connection (not a one-shot GET) -
    // has to be read and cancelled manually rather than parsed from an
    // already-completed response body/text.
    fetchAndParse: fetchReachRadioNowPlaying
  },
  triton: {
    // fetchAndParse for a third reason (distinct from both live365hls/aiir's
    // multi-call chains and radioboss's need for a station field): Triton's
    // nowplaying XML has no artwork field at all, and unlike radioboss there
    // is no predictable per-station artwork URL to build either - the
    // station's own hosted player fills in cover art with a *second*, fully
    // separate network call to Apple's public iTunes Search API keyed off
    // the title/artist text (confirmed by capturing that exact request in
    // the browser - a JSONP call to itunes.apple.com/search). We replicate
    // that same second hop server-side (as plain JSON, no callback param
    // needed - the JSONP wrapper is purely a browser/jQuery convenience,
    // not required by the API itself).
    fetchAndParse: fetchTritonNowPlaying
  },
  citrus3: {
    // See fetchCitrus3NowPlaying above for the full explanation -
    // fetchAndParse needed because cover art is a second HTTP call keyed by
    // station.panelHost/station.slug, same shape of reason as radioboss.
    fetchAndParse: fetchCitrus3NowPlaying
  },
  azuracast: {
    // AzuraCast is a well-known, widely self-hosted open-source radio
    // automation/streaming platform (same tier of legitimacy as
    // Radio.co/RadioKing/Triton elsewhere in this file, not something
    // reverse-engineered) - every instance exposes the same public
    // /api/nowplaying/{shortcode} JSON endpoint. First station: Koinonia
    // Radio (Hannover, Germany), added 2026-09-25. See parseAzuraCastJson
    // below for the response shape - already cleanly split into
    // now_playing.song.artist/title/art, no combined-string parsing or
    // separate artwork-URL lookup needed at all.
    buildNowPlayingUrl: function(station) {
      return 'https://' + station.host + '/api/nowplaying/' + station.shortcode;
    },
    parse: parseAzuraCastJson
  },
  publishedschedule: {
    // See fetchPublishedScheduleNowPlaying below (defined alongside the
    // other fetchAndParse providers) for the full explanation -
    // fetchAndParse here does zero fetch() calls at all, unlike every
    // other fetchAndParse provider above it, all of which still make one or
    // more real HTTP requests.
    fetchAndParse: fetchPublishedScheduleNowPlaying
  }
};

const LIVE365_FETCH_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; CCA-Map-Ticker/1.0)' };

// Live365's own base playlist URL isn't the media playlist we need - it's
// a "master" playlist pointing to a freshly-issued, session-specific edge
// URL that changes on every single request (confirmed in production: two
// separate fetches returned two different listeningSessionId values).
// This is NOT the same kind of gating as the rejected SSE `/metadata`
// endpoint (no spoofed headers needed, nothing session-authenticated) -
// it's just a normal, public two-step redirect we have to follow fresh
// every poll rather than something we can cache/hardcode.
//
// This needs its own fetch function (rather than the generic single
// fetch+parse used by every other provider) because it requires two HTTP
// calls, not one - see fetchAndParse on the live365hls provider entry.
async function fetchLive365NowPlaying(station) {
  const masterUrl = 'https://' + station.host + '/' + station.stationId + '/playlist.m3u8';
  const masterRes = await fetch(masterUrl, { headers: LIVE365_FETCH_HEADERS });
  if (!masterRes.ok) throw new Error('Station ' + station.displayName + ' master playlist returned ' + masterRes.status);
  const masterText = await masterRes.text();

  const variantMatch = masterText.match(/^https?:\/\/\S+\.m3u8\S*$/m);
  if (!variantMatch) throw new Error('Station ' + station.displayName + ' master playlist had no variant URL');

  const mediaRes = await fetch(variantMatch[0], { headers: LIVE365_FETCH_HEADERS });
  if (!mediaRes.ok) throw new Error('Station ' + station.displayName + ' media playlist returned ' + mediaRes.status);
  const mediaText = await mediaRes.text();

  return parseLive365HlsPlaylist(mediaText);
}

const AIIR_WS_TIMEOUT_MS = 5000;

// Aiir's frontend player connects to a single shared WebSocket endpoint
// (wss://metadata.aiir.net/now-playing) and subscribes per-station via a
// {"action":"subscribe","serviceId":"..."} message - "serviceId" is the
// same numeric ID Aiir's page HTML exposes as
// data-station-metadata-id-value (found by inspecting the station's
// player.aiir.com page source, NOT discoverable from a plain HTTP fetch
// since the actual endpoint only lives in the compiled player JS bundle).
//
// Cloudflare Workers can speak plain outbound WebSocket via fetch() with
// an Upgrade header - the response comes back with a `webSocket` property
// once the server accepts (HTTP 101), which we then .accept() and use
// like a normal WebSocket object.
//
// Confirmed response shape (captured live from a real subscribe):
//   {"serviceId":"3628","nowProgramme":{...},"nowPlaying":{"type":"programme",
//    "name":"Bridge Bible Talk","description":"","imageUrl":"https://...jpg",
//    ...},"previouslyPlayed":[]}
// followed by periodic {"action":"heartbeat"} pings (~every 4 min) with no
// station data - those are keepalives, not now-playing updates, and must
// be ignored rather than mistaken for "no data."
//
// NOTE: only ever observed this during a talk programme block (empty
// "artist", "type":"programme"). Never confirmed what shape a real music
// track takes (e.g. whether it's "type":"track" with a populated "artist"
// field, or something else) - built defensively assuming "artist" may or
// may not be present. If song data ends up looking wrong once a music
// block airs, revisit this function first.
async function fetchAiirNowPlaying(station) {
  // Cloudflare Workers' fetch()-based WebSocket upgrade (the pattern this
  // function uses, since it needs res.webSocket + accept()) requires an
  // http:/https: URL scheme, even though the connection ends up being a
  // WebSocket - wss:/ws: is only valid with the separate `new WebSocket(url)`
  // constructor, NOT with fetch(). Confirmed in production: passing the
  // literal wss:// URL straight to fetch() throws "Fetch API cannot load:
  // wss://...". station.wsUrl is kept as the real wss:// URL in the config
  // (that's what it actually is, and what you'd see in DevTools), and
  // rewritten to https:// right here, only for the fetch() call itself.
  const httpUrl = station.wsUrl.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');

  const res = await fetch(httpUrl, {
    headers: {
      Upgrade: 'websocket',
      Connection: 'Upgrade'
    }
  });

  const ws = res.webSocket;
  if (res.status !== 101 || !ws) {
    throw new Error('Station ' + station.displayName + ' WebSocket upgrade failed (status ' + res.status + ')');
  }
  ws.accept();

  return new Promise(function(resolve, reject) {
    const timeout = setTimeout(function() {
      ws.close();
      reject(new Error('Station ' + station.displayName + ' timed out waiting for aiir now-playing data'));
    }, AIIR_WS_TIMEOUT_MS);

    ws.addEventListener('message', function(event) {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch (err) {
        return; // ignore anything unparseable rather than fail the whole fetch
      }

      // Heartbeats and any message without a nowPlaying payload aren't
      // real updates - keep waiting for the actual subscribe response.
      if (!data || !data.nowPlaying) return;

      clearTimeout(timeout);
      ws.close();

      const np = data.nowPlaying;
      resolve({
        title: typeof np.name === 'string' ? np.name.trim() : '',
        artist: typeof np.artist === 'string' ? np.artist.trim() : '',
        coverUrl: typeof np.imageUrl === 'string' && np.imageUrl.trim() ? np.imageUrl.trim() : null
      });
    });

    ws.addEventListener('close', function() {
      clearTimeout(timeout);
      reject(new Error('Station ' + station.displayName + ' aiir WebSocket closed before any data arrived'));
    });

    ws.addEventListener('error', function() {
      clearTimeout(timeout);
      reject(new Error('Station ' + station.displayName + ' aiir WebSocket error'));
    });

    ws.send(JSON.stringify({ action: 'subscribe', serviceId: station.serviceId }));
  });
}

const REACHRADIO_SSE_TIMEOUT_MS = 8000;
const REACHRADIO_SCHEDULE_TIMEOUT_MS = 6000;

// Reach Radio's own custom-built site (Astro frontend, Sanity CMS for
// content) exposes its now-playing TEXT as a genuine Server-Sent Events
// stream at /api/stream-info-sse - bespoke to this one station's own site,
// not a shared third-party radio platform like every other provider in
// this file. Found via the page's own Network tab while it was open (not
// referenced anywhere in the rendered HTML/page text, and not guessable
// from the site's public API for the raw audio stream, /api/audio-stream).
//
// Confirmed real response, captured live:
//   event: time-update
//   id: 1
//   data: {"title":"LIVE THE WORD Friday","artist":"Eric Souza"}
// Cross-checked against the site's own displayed schedule at the same
// moment ("Playing Next: Turning Point / Dr. David Jeremiah, 4:30-5:00 PM")
// - genuinely live, not a stale placeholder. Only ever observed one event
// shape (title/artist only, no other keys) - if a future event shows
// additional fields, revisit this function first.
//
// This is a genuinely long-lived connection (the server keeps it open for
// future pushes) - a plain fetch().text() would hang waiting for the
// connection to close, which may never happen. So this reads the response
// body manually, resolves as soon as the first "data:" line parses valid
// JSON, and cancels the reader/connection immediately after - same
// "connect once, take the first real payload, close" shape as
// fetchAiirNowPlaying above, just over a readable stream instead of a
// WebSocket.
async function fetchReachRadioSseNowPlaying(station) {
  const res = await fetch(station.nowPlayingUrl);
  // 204 counts as "ok" to fetch but carries no body - that is exactly what
  // the retired reach.radio/api/stream-info-sse address started returning
  // after the 2026-11 site rebuild, so call it out by name in the error.
  if (res.status === 204) {
    throw new Error('Station ' + station.displayName + ' stream-info-sse returned 204 (no content - the feed address may have moved again)');
  }
  if (!res.ok || !res.body) {
    throw new Error('Station ' + station.displayName + ' stream-info-sse returned ' + res.status);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  return new Promise(function(resolve, reject) {
    const timeout = setTimeout(function() {
      reader.cancel();
      reject(new Error('Station ' + station.displayName + ' timed out waiting for stream-info-sse data'));
    }, REACHRADIO_SSE_TIMEOUT_MS);

    let buffer = '';

    function pump() {
      reader.read().then(function(result) {
        if (result.done) {
          clearTimeout(timeout);
          reject(new Error('Station ' + station.displayName + ' stream-info-sse closed before any data arrived'));
          return;
        }

        buffer += decoder.decode(result.value, { stream: true });

        // SSE events are separated by a blank line; whichever line inside
        // one starts with "data:" carries the actual JSON payload.
        const events = buffer.split(/\r?\n\r?\n/);
        for (let i = 0; i < events.length - 1; i++) {
          const dataLine = events[i].split(/\r?\n/).filter(function(line) {
            return line.indexOf('data:') === 0;
          })[0];
          if (!dataLine) continue;

          const parsed = tryParseJson(dataLine.slice(dataLine.indexOf(':') + 1).trim());
          if (!parsed) continue;

          clearTimeout(timeout);
          reader.cancel();
          // The rebuilt site's event also carries imageUrl (null for most
          // music; a real URL when the feed supplies art) and resolvedArtist
          // (null in everything seen so far). Both are optional extras.
          resolve({
            title: typeof parsed.title === 'string' ? parsed.title.trim() : '',
            artist: typeof parsed.artist === 'string' ? parsed.artist.trim() : '',
            imageUrl: typeof parsed.imageUrl === 'string' && /^https:\/\//i.test(parsed.imageUrl.trim()) ? parsed.imageUrl.trim() : null,
            resolvedArtist: typeof parsed.resolvedArtist === 'string' ? parsed.resolvedArtist.trim() : ''
          });
          return;
        }

        // Keep whatever's left after the last blank-line boundary (an
        // incomplete trailing event) and read more.
        buffer = events[events.length - 1];
        pump();
      }).catch(function(err) {
        clearTimeout(timeout);
        reject(err);
      });
    }

    pump();
  });
}

// Reach Radio's cover art doesn't come through the SSE feed for most
// programs - the site's own bundled JS resolves it by looking the live
// "artist" up in a teacher roster (a name-matched local lookup, never a
// live "art" field).
//
// UPDATED 2026-11-18: the rebuilt site serves that roster as plain JSON at
// GET /api/teachers-list - a flat array of {name, photo} objects, e.g.
//   [{"name":"Dr. David Jeremiah","photo":"https://cdn.sanity.io/...jpg"}, ...]
// (22 entries when checked). This replaces the old /scheduled-list HTML
// fragment whose up-data attribute had to be entity-decoded; that parsing
// code is gone because nothing calls it any more.
function parseReachRadioTeachersJson(text) {
  const data = tryParseJson(text);
  if (!Array.isArray(data)) return null;
  const teachers = data.filter(function(t) {
    return t && typeof t.name === 'string' && t.name.trim();
  });
  return teachers.length ? teachers : null;
}

// Same bidirectional, case-insensitive substring match the site's own JS
// uses - the SSE's live "artist" string and the roster's "name" field
// aren't always identical (e.g. a shorter on-air name vs. a fuller
// published one), so a plain equality check would miss real matches.
function findReachRadioTeacherPhoto(teachers, artist) {
  const needle = artist.trim().toLowerCase();
  if (!needle) return null;
  const match = teachers.find(function(t) {
    const name = typeof t.name === 'string' ? t.name.trim().toLowerCase() : '';
    if (!name) return false;
    return name.indexOf(needle) !== -1 || needle.indexOf(name) !== -1;
  });
  return match && typeof match.photo === 'string' && match.photo.trim() ? match.photo.trim() : null;
}

async function fetchReachRadioTeacherRoster(station) {
  const controller = new AbortController();
  const timeout = setTimeout(function() { controller.abort(); }, REACHRADIO_SCHEDULE_TIMEOUT_MS);
  try {
    const res = await fetch(station.scheduleUrl, { signal: controller.signal });
    if (!res.ok) throw new Error('Station ' + station.displayName + ' teachers-list returned ' + res.status);
    const teachers = parseReachRadioTeachersJson(await res.text());
    if (!teachers) throw new Error('Station ' + station.displayName + ' teachers-list had no parseable roster');
    return teachers;
  } finally {
    clearTimeout(timeout);
  }
}

// Combines both of the above: the SSE feed for the live title/artist text,
// and the teachers-list roster for a matching photo - two independent
// fetches run concurrently, then the match happens locally once both are
// in. The roster fetch is treated as a nice-to-have exactly like
// triton's iTunes lookup and citrus3's albumCover call elsewhere in this
// file - if it fails or comes back unparseable, that's a missing photo,
// not a failed now-playing result. Cover preference: an image the feed
// itself supplies (imageUrl) first, then the roster photo matched on the
// artist, then on resolvedArtist if the feed ever fills that in.
async function fetchReachRadioNowPlaying(station) {
  const results = await Promise.all([
    fetchReachRadioSseNowPlaying(station),
    fetchReachRadioTeacherRoster(station).catch(function() { return null; })
  ]);
  const nowPlaying = results[0];
  const teachers = results[1];

  let coverUrl = nowPlaying.imageUrl || null;
  if (!coverUrl && teachers) {
    if (nowPlaying.artist) coverUrl = findReachRadioTeacherPhoto(teachers, nowPlaying.artist);
    if (!coverUrl && nowPlaying.resolvedArtist) coverUrl = findReachRadioTeacherPhoto(teachers, nowPlaying.resolvedArtist);
  }

  return { title: nowPlaying.title, artist: nowPlaying.artist, coverUrl: coverUrl };
}

// RadioBoss Cloud's now-playing widget API - a single plain GET, but still
// uses fetchAndParse (not buildNowPlayingUrl+parse) because the cover-art
// URL has to be built from station.stationId, which a plain parse(rawText)
// never sees. currenttrack_title/currenttrack_artist are already separate
// fields (like streamingradio's shape), no combined-string splitting
// needed. artwork_ts (a real, current Unix timestamp, confirmed against
// the add-time response) is appended as a cache-buster so the image
// updates promptly when the track/art changes - artwork_next_ts, by
// contrast, was a stale ~2023 value in the one response seen so far and
// looks like an unused placeholder, not a real "next" pointer - ignored.
async function fetchRadioBossNowPlaying(station) {
  const url = 'https://c5.radioboss.fm/w/nowplayinginfo?u=' + encodeURIComponent(station.stationId) + '&_=' + Date.now();
  const res = await fetch(url);
  if (!res.ok) throw new Error('Station ' + station.displayName + ' now-playing endpoint returned ' + res.status);
  const data = await res.json();

  const title = data && typeof data.currenttrack_title === 'string' ? data.currenttrack_title.trim() : '';
  const artist = data && typeof data.currenttrack_artist === 'string' ? data.currenttrack_artist.trim() : '';
  const artworkUrl = 'https://c5.radioboss.fm/w/artwork/' + encodeURIComponent(station.stationId) + '.jpg';
  const coverUrl = data && data.artwork_ts ? (artworkUrl + '?' + data.artwork_ts) : artworkUrl;

  return { title: title, artist: artist, coverUrl: coverUrl };
}

// Triton Digital's public nowplaying API - one plain GET returning small,
// flat, machine-generated XML, so the same simple regex-extraction approach
// used for SecureNetSystems above is fine here too. Confirmed real fields
// from a live fetch against this exact station: cue_title (track/show
// title) and track_artist_name (artist) - both wrapped in CDATA. Two other
// properties are present (cue_time_duration, cue_time_start) but aren't
// used; they're playback-position bookkeeping, not display text.
//
// Cover art needs a second hop: Triton's response has no artwork field, so
// we look the title+artist up on Apple's iTunes Search API the same way the
// station's own hosted player does (confirmed via the browser capture) and
// take the first result's artwork, upsized from the default 100x100 to
// 600x600 (a standard, documented iTunes artwork URL trick - the size is
// just a path segment). Talk/spoken-word cue titles won't match a song on
// iTunes; that's expected and just means no cover art for that cue, not an
// error - the title/artist still display fine without it. A failed or slow
// iTunes lookup is swallowed the same way, so a hiccup on Apple's side
// never breaks the primary title/artist result.
async function fetchTritonNowPlaying(station) {
  const npUrl = 'https://np.tritondigital.com/public/nowplaying?mountName=' + encodeURIComponent(station.mount) + '&numberToFetch=1&eventType=track';
  const npRes = await fetch(npUrl);
  if (!npRes.ok) throw new Error('Station ' + station.displayName + ' now-playing endpoint returned ' + npRes.status);
  const npText = await npRes.text();

  const titleMatch = npText.match(/<property name="cue_title"><!\[CDATA\[([\s\S]*?)\]\]><\/property>/);
  const artistMatch = npText.match(/<property name="track_artist_name"><!\[CDATA\[([\s\S]*?)\]\]><\/property>/);
  const title = titleMatch ? titleMatch[1].trim() : '';
  const artist = artistMatch ? artistMatch[1].trim() : '';

  let coverUrl = null;
  if (title || artist) {
    try {
      const searchTerm = (artist + ' ' + title).trim();
      const itUrl = 'https://itunes.apple.com/search?term=' + encodeURIComponent(searchTerm) + '&country=us&media=music&entity=song&limit=1';
      const itRes = await fetch(itUrl);
      if (itRes.ok) {
        const itData = await itRes.json();
        if (itData && Array.isArray(itData.results) && itData.results[0] && itData.results[0].artworkUrl100) {
          coverUrl = itData.results[0].artworkUrl100.replace('100x100bb', '600x600bb');
        }
      }
    } catch (e) {
      // Cover art is a nice-to-have; a failed/timed-out iTunes lookup
      // shouldn't fail the whole now-playing fetch.
    }
  }

  return { title: title, artist: artist, coverUrl: coverUrl };
}

// Citrus3 (fast.citrus3.com and similar multi-tenant panel hosts) - a
// hosted Icecast-KH platform (confirmed via its own playerConfig response,
// "type":"icecast_kh"), but its now-playing endpoint is a small custom JSON
// wrapper, not the standard Icecast status-json.xsl shape the plain
// `icecast` provider above already handles - hence a separate provider
// rather than reusing that one. Two station-specific fields needed:
// `panelHost` (the host:port serving this station's AudioPlayer panel -
// confirmed via WJWD's own citrus3 stream living on a completely different
// subdomain/port, "lunar.citrus3.com:8034", that this is a multi-tenant
// service where each account gets its own node, not a single shared host)
// and `slug` (the station's own path segment, e.g. "worshipliferadio").
//
// Needs fetchAndParse (like radioboss/triton above) because getting cover
// art takes a second HTTP call to a different endpoint keyed by the same
// slug - a plain parse(rawText) never sees station.panelHost/station.slug
// to build that second URL.
//
// playerInfo shape (confirmed live): {"connections":2,"nowplaying":
// "Rivers & Robots - We Have Overcome"} - title/artist arrive pre-combined
// as a single "Artist - Title" string (confirmed against both a music
// example and a teaching example, "Dr. J. Vernon McGee - Exodus 19:4-25",
// seen moments apart on the same live station - format holds for both).
// Split on the first literal " - " (space-hyphen-space); a bare Bible
// reference like "19:4-25" has no spaces around its internal hyphen so
// this is safe. No separate connections/listener-count field is surfaced
// anywhere in the app today - available if that's ever wanted.
//
// albumCover shape (confirmed live): NOT a raw image - a tiny JSON wrapper
// {"coverImage":"https://is1-ssl.mzstatic.com/.../100x100bb.jpg"}, an Apple
// Music/iTunes artwork CDN URL at the default 100x100 size (same CDN
// Triton's own iTunes-lookup fallback above hits, just handed to us
// directly this time instead of having to search for it). Left at
// 100x100bb rather than upsized like Triton's 600x600bb swap, since it's
// not yet confirmed every size variant exists for every track this station
// plays (spoken-word teaching covers in particular, which aren't real
// iTunes songs). Treated as a nice-to-have, same reasoning as Triton's
// iTunes lookup - a failed/malformed albumCover response shouldn't fail
// the primary title/artist result.
async function fetchCitrus3NowPlaying(station) {
  const npUrl = 'https://' + station.panelHost + '/AudioPlayer/' + station.slug + '/playerInfo';
  const npRes = await fetch(npUrl);
  if (!npRes.ok) throw new Error('Station ' + station.displayName + ' now-playing endpoint returned ' + npRes.status);
  const npData = await npRes.json();

  const combined = npData && typeof npData.nowplaying === 'string' ? npData.nowplaying.trim() : '';
  const sepIndex = combined.indexOf(' - ');
  const artist = sepIndex !== -1 ? combined.slice(0, sepIndex).trim() : '';
  const title = sepIndex !== -1 ? combined.slice(sepIndex + 3).trim() : combined;

  let coverUrl = null;
  try {
    const coverUrlEndpoint = 'https://' + station.panelHost + '/AudioPlayer/' + station.slug + '/albumCover';
    const coverRes = await fetch(coverUrlEndpoint);
    if (coverRes.ok) {
      const coverData = await coverRes.json();
      if (coverData && typeof coverData.coverImage === 'string' && coverData.coverImage) {
        coverUrl = coverData.coverImage;
      }
    }
  } catch (e) {
    // Cover art is a nice-to-have; a failed/malformed albumCover response
    // shouldn't fail the whole now-playing fetch.
  }

  return { title: title, artist: artist, coverUrl: coverUrl };
}

// ---- publishedschedule provider ----
//
// Unlike every provider above, this one makes zero HTTP requests at now-
// playing time - there's no live feed to poll. The "data" is a one-time,
// hand-transcribed copy of the station's own published weekly schedule
// (station.schedule, e.g. GRACEFM_SCHEDULE), and "now playing" is purely a
// function of what time it is right now. See
// radio-station-published-schedule-notes.md for the full rationale, the
// transcription format, and per-station notes/known quirks.
//
// station.schedule shape:
//   timezone   - IANA zone the published times are in (e.g. "America/Denver")
//                so "now" gets converted into the schedule's own timezone,
//                not hardcoded to any one station's zone.
//   saturday, sunday, weekday - arrays of { time: "HH:MM" (24h, already in
//                `timezone`), program, host } entries. "weekday" is the
//                single Mon-Fri lineup that repeats identically all five
//                days, except for weekdayOverridesByDay below.
//   weekdayOverridesByDay (optional) - { MON|TUE|WED|THU|FRI: [ ...same
//                entry shape... ] }, merged into `weekday` ONLY on that one
//                specific day. Currently used by exactly one entry
//                (GraceFM's Wednesday-only Midweek Service overriding its
//                generic 7:00 PM weekday slot) - a one-off place to put an
//                actual day-specific exception, not a general "day-
//                qualified time" syntax meant to be used speculatively.
//
// Every entry - a single daily program, one airing of a program that
// repeats several times a day, or a MUSIC filler block - is just a start-
// time marker. There's deliberately no separate "duration" field anywhere:
// a program airs until the next marker, whatever time that next marker
// happens to start, so the same lookup logic handles both the dense Sunday/
// weekday grids (wall-to-wall, no gaps) and Saturday's sparser grid with
// explicit MUSIC ranges without special-casing either one. (A MUSIC block's
// own human-readable end time in the source page always lines up with the
// next entry's start - the code never needs to look at it.)
function scheduleTimeToMinutes(hhmm) {
  const parts = hhmm.split(':');
  return (parseInt(parts[0], 10) * 60) + parseInt(parts[1], 10);
}

// Finds whichever entry started most recently relative to nowMinutes - the
// entry with the largest start time that's still <= now. Wraps around
// midnight (an 11:30 PM entry stays "current" until the next entry, even if
// that's the following day's first one) by defaulting to the last entry in
// sorted order before scanning forward.
function findCurrentScheduleEntry(entries, nowMinutes) {
  if (!entries || !entries.length) return null;
  const sorted = entries.slice().sort(function(a, b) {
    return scheduleTimeToMinutes(a.time) - scheduleTimeToMinutes(b.time);
  });
  let current = sorted[sorted.length - 1];
  for (let i = 0; i < sorted.length; i++) {
    if (scheduleTimeToMinutes(sorted[i].time) <= nowMinutes) current = sorted[i];
  }
  return current;
}

const WEEKDAY_OVERRIDE_CODES = ['MON', 'TUE', 'WED', 'THU', 'FRI'];

// Uses fetchAndParse purely so it can return { title, artist, coverUrl }
// without ever calling fetch() at all - not because it needs multiple HTTP
// calls or a station-specific field like the providers above it do. Intl
// with an explicit timeZone gives DST-aware local time in the schedule's
// own zone with no manual UTC-offset math and no extra dependency, since
// Cloudflare Workers ship full ICU/timezone data.
async function fetchPublishedScheduleNowPlaying(station) {
  const schedule = station.schedule;
  if (!schedule) throw new Error('Station ' + station.displayName + ' has no schedule configured');

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: schedule.timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date());

  const partsByType = {};
  parts.forEach(function(p) { partsByType[p.type] = p.value; });
  const dayCode = partsByType.weekday.toUpperCase(); // e.g. "WED", "SAT"
  // Some runtimes format midnight as "24:00" rather than "00:00" - normalize
  // so scheduleTimeToMinutes never sees an out-of-range hour.
  const hour = parseInt(partsByType.hour, 10) % 24;
  const nowMinutes = (hour * 60) + parseInt(partsByType.minute, 10);

  let entries;
  if (dayCode === 'SAT') {
    entries = schedule.saturday;
  } else if (dayCode === 'SUN') {
    entries = schedule.sunday;
  } else {
    entries = schedule.weekday;
    const overridesToday = schedule.weekdayOverridesByDay && WEEKDAY_OVERRIDE_CODES.indexOf(dayCode) !== -1
      ? schedule.weekdayOverridesByDay[dayCode]
      : null;
    if (overridesToday && overridesToday.length) entries = entries.concat(overridesToday);
  }

  const match = findCurrentScheduleEntry(entries, nowMinutes);
  return {
    title: match ? match.program : '',
    artist: match ? (match.host || '') : '',
    coverUrl: null
  };
}

// ---- Radio.co published-schedule program names (added 2026-10-31) ----
//
// Optional per-station field `scheduleFeedStationId` (a Radio.co station id,
// e.g. 's1df711a7e'). Some Radio.co stations (SonSaltLight Radio) play files
// whose now-playing text is a file label ("BBT20260807.1",
// "IDHEF_Podcast_Phoenix_9-4-26") but publish a Broadcast Schedule widget
// whose data has the human program name ("Bridging the Gap-Lloyd Pulley").
// That widget loads https://public.radio.co/stations/{id}/embed/schedule: about
// two weeks of events {start, end (with UTC offset), playlist.name, ...}.
//
// When a station has the field and an event covers the current moment, the
// program name becomes the title (artist left blank, no track text after it -
// Larry's decision). If no event covers now (small gaps between programs),
// the schedule can't be read, or anything fails, the station's normal
// now-playing feed result is used unchanged. The schedule is cached for 30
// minutes in the free Workers cache (no KV writes) as a compact list.
const RADIO_SCHEDULE_FEED_TTL_SECONDS = 1800;
const RADIO_SCHEDULE_FEED_TIMEOUT_MS = 4000;

function compactRadioCoScheduleEvents(rawJson) {
  const parsed = JSON.parse(rawJson);
  const events = parsed && Array.isArray(parsed.data) ? parsed.data : [];
  const out = [];
  events.forEach(function(e) {
    if (!e || !e.playlist) return;
    const startMs = Date.parse(e.start);
    const endMs = Date.parse(e.end);
    const name = typeof e.playlist.name === 'string'
      ? e.playlist.name.replace(/\s+/g, ' ').trim()
      : '';
    if (!isFinite(startMs) || !isFinite(endMs) || endMs <= startMs || !name) return;
    out.push([startMs, endMs, name]);
  });
  out.sort(function(a, b) { return a[0] - b[0]; });
  return out;
}

// Pure lookup: the program name of the event covering nowMs, or ''.
// If events overlap, the one that started most recently wins.
function findRadioCoScheduledProgram(events, nowMs) {
  let best = null;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev[0] <= nowMs && nowMs < ev[1] && (!best || ev[0] >= best[0])) best = ev;
  }
  return best ? best[2] : '';
}

async function getRadioCoScheduledProgramName(stationId, nowMs) {
  try {
    const cache = caches.default;
    const cacheKey = new Request('https://cca-finder.internal/radio-schedule-feed/' + encodeURIComponent(stationId));
    let events = null;
    const cached = await cache.match(cacheKey);
    if (cached) {
      events = await cached.json();
    } else {
      const controller = new AbortController();
      const timer = setTimeout(function() { controller.abort(); }, RADIO_SCHEDULE_FEED_TIMEOUT_MS);
      let raw;
      try {
        const res = await fetch('https://public.radio.co/stations/' + encodeURIComponent(stationId) + '/embed/schedule', {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CCA-Map-Ticker/1.0)' },
          signal: controller.signal
        });
        if (!res.ok) return '';
        raw = await res.text();
      } finally {
        clearTimeout(timer);
      }
      events = compactRadioCoScheduleEvents(raw);
      // Only cache a usable schedule, so a bad/empty response is retried
      // on the next poll instead of being remembered for 30 minutes.
      if (events.length) {
        await cache.put(cacheKey, new Response(JSON.stringify(events), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=' + RADIO_SCHEDULE_FEED_TTL_SECONDS
          }
        }));
      }
    }
    return Array.isArray(events) ? findRadioCoScheduledProgram(events, nowMs) : '';
  } catch (err) {
    return '';
  }
}

async function fetchStationNowPlaying(station) {
  const provider = RADIO_PROVIDERS[station.provider];
  if (!provider) throw new Error('Unknown radio provider: ' + station.provider);

  // Most providers just need one fetch+parse (buildNowPlayingUrl + parse).
  // A provider that needs more than one HTTP call (like live365hls's
  // master-playlist-then-edge-URL chain) instead exposes fetchAndParse,
  // which takes full control of its own fetching and returns the same
  // { title, artist, coverUrl } shape directly.
  let parsed;
  if (provider.fetchAndParse) {
    parsed = await provider.fetchAndParse(station);
  } else {
    const res = await fetch(provider.buildNowPlayingUrl(station), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CCA-Map-Ticker/1.0)' }
    });
    if (!res.ok) throw new Error('Station ' + station.displayName + ' returned ' + res.status);
    const raw = await res.text();
    parsed = provider.parse(raw, station);
  }

  // Optional: replace a cryptic file-label title with the published
  // program name (see the RADIO_SCHEDULE_FEED block above).
  if (station.scheduleFeedStationId) {
    const programName = await getRadioCoScheduledProgramName(station.scheduleFeedStationId, Date.now());
    if (programName) {
      parsed = { title: programName, artist: '', coverUrl: parsed.coverUrl };
    }
  }

  return {
    // Stable per-station identity, independent of displayName - added
    // 2026-09-17 so favoriting/click-to-play/CarPlay-prev-next survive a
    // future display-name change (the ticker/browse-panel/mini-player copy
    // is free to change without silently unfavoriting anyone). See id in
    // the RADIO_STATIONS comment block and public/index.html's favorites
    // code.
    id: station.id,
    displayName: station.displayName,
    title: parsed.title,
    artist: parsed.artist,
    // The provider's own live coverUrl wins whenever the current track
    // actually has one; staticCoverUrl (optional, any provider) is the
    // fallback for when it doesn't - see the RADIO_STATIONS field comment.
    // For a publishedschedule station (always coverUrl: null) this means
    // staticCoverUrl effectively always shows; for a live-metadata station
    // like KBLD whose feed only sometimes populates <cover>, real per-track
    // art is preferred and the static badge only fills the gaps - flipped
    // 2026-09-23 specifically so KBLD could have both without losing real
    // album art permanently (no other station had staticCoverUrl AND a live
    // coverUrl source before this, so this couldn't change behavior for any
    // pre-existing station).
    coverUrl: parsed.coverUrl || station.staticCoverUrl || null,
    // Same idea, for the CarPlay/Lock Screen/Control Center artwork only
    // (see the Media Session integration in public/index.html) - prefers
    // the small dedicated thumbnail when a station has one and there's no
    // live art for the current track, otherwise falls back to exactly
    // whatever coverUrl above resolved to (a provider's own live art, or
    // nothing) rather than leaving those stations with no artwork at all.
    coverThumbUrl: parsed.coverUrl || station.staticCoverThumbUrl || station.staticCoverUrl || null,
    streamUrl: station.streamUrl,
    // Optional, hand-entered display-only fields - never shown in the
    // ticker (that only ever renders displayName + now-playing text), just
    // in the browse panel. Purely cosmetic, unrelated to any of the
    // technical/streaming fields above. Add more the same way: (1) put it
    // on the RADIO_STATIONS entry, (2) pass it through here AND in the
    // error fallback below, (3) render it in the browse panel row.
    cityState: station.cityState || null,
    homePage: station.homePage || null,
    // True only for stations on the publishedschedule provider - lets the
    // frontend add a small "scheduled" callout in the mini player (see
    // updateMiniPlayerNowPlaying in index.html) without hand-flagging each
    // station individually. Not shown in the ticker or browse panel -
    // there's no room for it there, and the ticker is the one place a
    // best-effort guess and a confirmed live feed should look identical.
    scheduled: station.provider === 'publishedschedule'
  };
}

async function handleRadio(request, ctx) {
  const cache = caches.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.searchParams.set('cacheVersion', String(RADIO_CACHE_VERSION));
  const cacheKey = new Request(cacheUrl.toString(), request);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const jsonHeaders = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=' + RADIO_CACHE_SECONDS
  };

  // Each station is fetched independently - one station's feed being down
  // shouldn't blank out the whole ticker, same philosophy as the church
  // live-status checker above.
  const stations = await Promise.all(RADIO_STATIONS.map(async function(station) {
    try {
      // Race the lookup against a timer so a hung feed cannot hold up the
      // whole list (see RADIO_STATION_TIMEOUT_MS). Covers every provider,
      // including the ones that make several calls or use a WebSocket.
      let timer;
      const timeout = new Promise(function(resolve, reject) {
        timer = setTimeout(function() {
          reject(new Error('Station ' + station.displayName + ' timed out after ' + (RADIO_STATION_TIMEOUT_MS / 1000) + 's'));
        }, RADIO_STATION_TIMEOUT_MS);
      });
      try {
        return await Promise.race([fetchStationNowPlaying(station), timeout]);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        id: station.id,
        displayName: station.displayName,
        title: null,
        artist: null,
        coverUrl: station.staticCoverUrl || null,
        coverThumbUrl: station.staticCoverThumbUrl || station.staticCoverUrl || null,
        streamUrl: station.streamUrl,
        cityState: station.cityState || null,
        homePage: station.homePage || null,
        scheduled: station.provider === 'publishedschedule',
        error: err.message
      };
    }
  }));

  const body = JSON.stringify({
    stations: stations,
    fetchedAt: new Date().toISOString()
  });
  const response = new Response(body, { headers: jsonHeaders });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// ---- Feedback form ----
//
// Public visitors can submit a name (optional), reply email (optional),
// and a message. We validate + rate-limit server-side, then relay it as
// an email via Resend (env.RESEND_API_KEY, a Worker secret) to
// env.ADMIN_EMAIL - the same secret already used for admin login, so no
// new secret is needed for the destination address.
async function handleFeedback(request, env) {
  let incoming;
  try {
    incoming = await request.json();
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Bad request body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Honeypot: a hidden field real users never fill in. Bots that
  // auto-fill every field trip this and get silently "accepted" (so they
  // don't know to retry) without ever reaching the inbox.
  if (incoming.website) {
    return new Response(JSON.stringify({ success: true }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const message = (incoming.message || '').trim();
  if (!message || message.length > 5000) {
    return new Response(JSON.stringify({ error: 'Message is required (max 5000 characters)' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const name = (incoming.name || '').trim().slice(0, 200);
  const replyEmail = (incoming.email || '').trim().slice(0, 200);

  // Lightweight rate limit: max 5 submissions per IP per hour. Reuses the
  // existing CHURCHES_KV binding under a distinct key prefix so it never
  // collides with church data, and each key auto-expires in an hour.
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateKey = `feedback_rate_${ip}`;
  const recentCount = parseInt((await env.CHURCHES_KV.get(rateKey)) || '0', 10);
  if (recentCount >= 5) {
    return new Response(JSON.stringify({ error: 'Too many submissions, please try again later' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  await env.CHURCHES_KV.put(rateKey, String(recentCount + 1), { expirationTtl: 3600 });

  if (!env.RESEND_API_KEY || !env.ADMIN_EMAIL) {
    return new Response(JSON.stringify({ error: 'Feedback is not configured yet' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const emailRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'CCA Finder Feedback <onboarding@resend.dev>',
      to: env.ADMIN_EMAIL,
      reply_to: replyEmail || undefined,
      subject: `CCA Finder feedback${name ? ' from ' + name : ''}`,
      text: `From: ${name || 'Anonymous'}\nEmail: ${replyEmail || 'Not provided'}\n\n${message}`
    })
  });

  if (!emailRes.ok) {
    // Don't leak Resend's response body back to the client - just log
    // enough server-side to debug, and tell the visitor it failed.
    console.error('Resend send failed', emailRes.status, await emailRes.text());
    return new Response(JSON.stringify({ error: 'Failed to send' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Anonymous count of messages received, for the weekly email (no content kept).
  try { await bumpUsage(env, pacificDateString(Date.now()), { fb: 1 }); } catch (err) { /* never block the visitor */ }

  return new Response(JSON.stringify({ success: true }), {
    headers: { 'Content-Type': 'application/json' }
  });
}

// ---------------------------------------------------------------------------
// Visitor stats (our own anonymous counter, shown in the admin Live Debug pane)
//
// Nothing personal is stored: no IP addresses, no names, no user-agent. Each
// open browser tab sends a random one-time code (`sid`, lives only in that
// tab's sessionStorage) - the Worker keeps a short list of codes seen in the
// last 5 minutes (for "current") and one total per day (for today / 7 days /
// trend). Admins and browsers marked ?notrack=1 never send anything (see
// ccaStartAnalytics in public/index.html).
//
// Counts are approximate on purpose: read-modify-write on KV can drop a hit
// when two arrive in the same instant. Fine for a rough gauge.
// ---------------------------------------------------------------------------
const VISITS_DAILY_KV_KEY = 'visits-daily';
const VISITS_ACTIVE_KV_KEY = 'visits-active';
const VISITS_REGIONS_KV_KEY = 'visits-regions';
const VISITS_ACTIVE_WINDOW_MS = 5 * 60 * 1000;
const VISITS_KEEP_DAYS = 30;
const VISITS_ACTIVE_MAX = 500;

async function readVisitsJson(env, key) {
  const raw = await env.CHURCHES_KV.get(key);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    return {};
  }
}

async function recordVisitHit(env, sid, wantsNewVisit, regionKey, usage) {
  const now = Date.now();

  const active = await readVisitsJson(env, VISITS_ACTIVE_KV_KEY);
  const fresh = {};
  Object.keys(active).forEach(function(k) {
    if (now - Number(active[k]) <= VISITS_ACTIVE_WINDOW_MS) fresh[k] = active[k];
  });
  // A code already seen in the last 5 minutes is the same visit, never a new one.
  const alreadySeen = Object.prototype.hasOwnProperty.call(fresh, sid);
  fresh[sid] = now;
  let keys = Object.keys(fresh);
  if (keys.length > VISITS_ACTIVE_MAX) {
    keys.sort(function(a, b) { return fresh[a] - fresh[b]; });
    keys.slice(0, keys.length - VISITS_ACTIVE_MAX).forEach(function(k) { delete fresh[k]; });
  }
  await env.CHURCHES_KV.put(VISITS_ACTIVE_KV_KEY, JSON.stringify(fresh), { expirationTtl: 900 });

  if (wantsNewVisit && !alreadySeen) {
    const daily = await readVisitsJson(env, VISITS_DAILY_KV_KEY);
    const today = pacificDateString(now);
    daily[today] = (Number(daily[today]) || 0) + 1;
    const dates = Object.keys(daily).sort();
    dates.slice(0, Math.max(0, dates.length - VISITS_KEEP_DAYS)).forEach(function(d) { delete daily[d]; });
    await env.CHURCHES_KV.put(VISITS_DAILY_KV_KEY, JSON.stringify(daily));

    // Where the visit came from, as a tally only: "US-CA" -> 12. The code comes from Cloudflare's
    // edge (request.cf), the address itself is never read or stored, and nothing is tied to a sid.
    const regions = await readVisitsJson(env, VISITS_REGIONS_KV_KEY);
    const dayRegions = regions[today] && typeof regions[today] === 'object' ? regions[today] : {};
    dayRegions[regionKey] = (Number(dayRegions[regionKey]) || 0) + 1;
    regions[today] = dayRegions;
    const regionDates = Object.keys(regions).sort();
    regionDates.slice(0, Math.max(0, regionDates.length - VISITS_KEEP_DAYS)).forEach(function(d) { delete regions[d]; });
    await env.CHURCHES_KV.put(VISITS_REGIONS_KV_KEY, JSON.stringify(regions));
  }

  // Anonymous tallies that rode along on this ping (radio plays per station,
  // live video opens per church) and "this visit came from the home-screen
  // app" (counted once, on the first ping of a new visit). Only touches KV
  // when there is something to add - no extra requests from the browser.
  if (usage) {
    const delta = { r: usage.r, o: usage.o, app: (wantsNewVisit && !alreadySeen && usage.app) ? 1 : 0 };
    if (!usageIsEmpty(delta)) await bumpUsage(env, pacificDateString(now), delta);
  }
}

// "US-CA" / "CA-ON" for the United States and Canada (state / province), just the
// two-letter country code for everywhere else, "unknown" when Cloudflare has nothing.
function visitRegionKey(request) {
  const cf = request.cf || {};
  const country = typeof cf.country === 'string' && /^[A-Z]{2}$/.test(cf.country) ? cf.country : '';
  if (!country) return 'unknown';
  const region = typeof cf.regionCode === 'string' && /^[A-Z0-9]{1,3}$/.test(cf.regionCode) ? cf.regionCode : '';
  if ((country === 'US' || country === 'CA') && region) return country + '-' + region;
  return country;
}

async function handleVisitHit(request, env, ctx) {
  const done = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  let body;
  try { body = await request.json(); } catch (err) { return done; }
  const sid = body && typeof body.sid === 'string' ? body.sid : '';
  if (!/^[a-z0-9]{12,32}$/.test(sid)) return done;
  const ua = request.headers.get('User-Agent') || '';
  if (/bot|crawl|spider|slurp|headless|lighthouse|preview/i.test(ua)) return done;
  ctx.waitUntil(
    recordVisitHit(env, sid, body.kind === 'visit', visitRegionKey(request), sanitizeUsage(body, RADIO_STATIONS.map(function(st) { return st.id; }))).catch(function(err) {
      console.error('visit hit failed', err && err.message);
    })
  );
  return done;
}

function isoDateMinusDays(isoDate, days) {
  const d = new Date(isoDate + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

async function handleGetVisitorStats(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  const now = Date.now();
  const [active, daily, regionsByDay] = await Promise.all([
    readVisitsJson(env, VISITS_ACTIVE_KV_KEY),
    readVisitsJson(env, VISITS_DAILY_KV_KEY),
    readVisitsJson(env, VISITS_REGIONS_KV_KEY)
  ]);
  const current = Object.keys(active).filter(function(k) {
    return now - Number(active[k]) <= VISITS_ACTIVE_WINDOW_MS;
  }).length;
  const today = pacificDateString(now);
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const date = isoDateMinusDays(today, i);
    days.push({ date: date, count: Number(daily[date]) || 0 });
  }
  const todayCount = days[days.length - 1].count;
  const last7 = days.slice(-7).reduce(function(sum, d) { return sum + d.count; }, 0);
  const regionTotals = {};
  days.slice(-7).forEach(function(d) {
    const r = regionsByDay[d.date];
    if (!r || typeof r !== 'object') return;
    Object.keys(r).forEach(function(k) { regionTotals[k] = (regionTotals[k] || 0) + (Number(r[k]) || 0); });
  });
  const regions = Object.keys(regionTotals)
    .map(function(k) { return { key: k, count: regionTotals[k] }; })
    .sort(function(a, b) { return b.count - a.count || (a.key < b.key ? -1 : 1); });
  return jsonResponse({ current: current, today: todayCount, last7: last7, days: days, regions: regions.slice(0, 8), regionsTotal: regions.length });
}

// ---------------------------------------------------------------------------
// Weekly summary data (see Weekly-Report.md and src/weekly-data.js)
// ---------------------------------------------------------------------------
const USAGE_DAILY_KV_KEY = 'usage-daily';
const WEEKLY_SNAPSHOTS_KV_KEY = 'weekly-snapshots';
const VISIT_RECORD_KV_KEY = 'visits-record';
const WEEKLY_CHURCH_IDS_KV_KEY = 'weekly-church-ids';

async function bumpUsage(env, date, delta) {
  const current = await readVisitsJson(env, USAGE_DAILY_KV_KEY);
  await env.CHURCHES_KV.put(USAGE_DAILY_KV_KEY, JSON.stringify(addUsage(current, date, delta)));
}

// Builds (and stores) the snapshot of the last finished Pacific week, plus
// any earlier weeks (up to 4) whose daily visit totals still exist so the
// trend line has points from day one. `opts.force` rebuilds the last
// finished week even if it exists; `opts.samples` / `opts.health` let the
// live cycle hand over what it already has in memory.
async function ensureWeeklySnapshots(env, nowMs, opts) {
  opts = opts || {};
  const today = pacificDateString(nowMs);
  const lastFinished = addIsoDays(weekStartOf(today), -7);
  const [snapshots, daily, regions, usage, statsRaw, recordRaw, churches] = await Promise.all([
    readVisitsJson(env, WEEKLY_SNAPSHOTS_KV_KEY),
    readVisitsJson(env, VISITS_DAILY_KV_KEY),
    readVisitsJson(env, VISITS_REGIONS_KV_KEY),
    readVisitsJson(env, USAGE_DAILY_KV_KEY),
    env.CHURCHES_KV.get(LIVE_STREAM_STATS_KV_KEY),
    env.CHURCHES_KV.get(VISIT_RECORD_KV_KEY),
    loadChurches(env)
  ]);
  let samples = opts.samples || null;
  let health = opts.health || null;
  if (!samples || !health) {
    let stats = null;
    try { stats = statsRaw ? JSON.parse(statsRaw) : null; } catch (err) { stats = null; }
    if (!samples) samples = stats && Array.isArray(stats.samples) ? stats.samples : null;
    if (!health) health = stats && stats.health ? stats.health : null;
  }
  let record = null;
  try { record = recordRaw ? JSON.parse(recordRaw) : null; } catch (err) { record = null; }

  const weeks = weeksToBuild(today, snapshots, daily, 4);
  if (opts.force && weeks.indexOf(lastFinished) === -1) weeks.push(lastFinished);
  weeks.sort(); // oldest first

  // Church counts are "as of now", so they only belong on the newest week.
  const ids = churches.map(function(c) { return c.id; }).filter(function(id) { return typeof id === 'number'; });
  const withYoutube = churches.filter(function(c) { return c && c.livestreamsEnabled && c.youtubeUrl; }).length;
  let churchInfo = { count: churches.length, withYoutube: withYoutube, added: null, removed: null };
  const prevIdsRaw = await env.CHURCHES_KV.get(WEEKLY_CHURCH_IDS_KV_KEY);
  let prevIds = null;
  try { prevIds = prevIdsRaw ? JSON.parse(prevIdsRaw) : null; } catch (err) { prevIds = null; }
  if (prevIds && Array.isArray(prevIds.ids) && prevIds.weekStart !== lastFinished) {
    const was = {}; prevIds.ids.forEach(function(id) { was[id] = true; });
    const now = {}; ids.forEach(function(id) { now[id] = true; });
    churchInfo.added = ids.filter(function(id) { return !was[id]; }).length;
    churchInfo.removed = prevIds.ids.filter(function(id) { return !now[id]; }).length;
  }

  const built = [];
  weeks.forEach(function(ws) {
    const isNewest = ws === lastFinished;
    const snap = buildWeekSnapshot({
      weekStart: ws,
      builtAt: new Date(nowMs).toISOString(),
      samples: samples,
      visitsDaily: daily,
      visitsRegions: regions,
      usageDaily: usage,
      health: health,
      churches: isNewest ? churchInfo : null
    });
    putSnapshot(snapshots, snap);
    built.push(ws);
  });

  // All-time record day (never trimmed) - checked against every stored day
  // up to the end of the last finished week.
  const rec = updateVisitRecord(record, daily, regions, addIsoDays(lastFinished, 6));
  if (rec.changed) await env.CHURCHES_KV.put(VISIT_RECORD_KV_KEY, JSON.stringify(rec.record));
  const latest = snapshots[lastFinished];
  if (latest && rec.record) {
    latest.record = {
      count: rec.record.count,
      date: rec.record.date,
      regions: rec.record.regions || [],
      newThisWeek: rec.record.date >= lastFinished && rec.record.date <= addIsoDays(lastFinished, 6)
    };
  }

  if (built.length) {
    await env.CHURCHES_KV.put(WEEKLY_SNAPSHOTS_KV_KEY, JSON.stringify(snapshots));
    if (weeks.indexOf(lastFinished) !== -1) {
      await env.CHURCHES_KV.put(WEEKLY_CHURCH_IDS_KV_KEY, JSON.stringify({ weekStart: lastFinished, ids: ids }));
    }
  }
  return { built: built, snapshots: snapshots, record: rec.record };
}

// Called every live-check cycle; does real work only on Monday 12:00-3:00 AM
// Pacific, and only if last week's snapshot does not exist yet.
async function maybeTakeWeeklySnapshot(env, nowMs, samples, health) {
  const pp = pacificParts(nowMs);
  if (pp.weekday !== 1 || pp.minutes >= 180) return;
  const snapshots = await readVisitsJson(env, WEEKLY_SNAPSHOTS_KV_KEY);
  if (snapshots[addIsoDays(weekStartOf(pp.date), -7)]) return;
  await ensureWeeklySnapshots(env, nowMs, { samples: samples, health: health });
}

// GET /api/admin/weekly-snapshots[?build=1]  (admin only) - what has been
// stored for the weekly email; build=1 rebuilds last week's snapshot now.
async function handleWeeklySnapshots(request, env) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  const url = new URL(request.url);
  if (url.searchParams.get('build') === '1') {
    const out = await ensureWeeklySnapshots(env, Date.now(), { force: true });
    return jsonResponse({ built: out.built, snapshots: out.snapshots, record: out.record });
  }
  const snapshots = await readVisitsJson(env, WEEKLY_SNAPSHOTS_KV_KEY);
  const recordRaw = await env.CHURCHES_KV.get(VISIT_RECORD_KV_KEY);
  let record = null;
  try { record = recordRaw ? JSON.parse(recordRaw) : null; } catch (err) { record = null; }
  return jsonResponse({ snapshots: snapshots, record: record });
}

// ---------------------------------------------------------------------------
// Weekly email (see Weekly-Report.md, src/weekly-report.js, src/png.js)
//
// Sent from the existing 2-minute cycle: the first cycle after 7:00 AM
// Pacific on a Monday (the check is a clock comparison, so daylight saving
// takes care of itself and no extra cron entry is needed). If sending fails
// it is retried every 10 minutes until noon. The status record stops it from
// ever sending the same week twice.
// ---------------------------------------------------------------------------
const WEEKLY_REPORT_STATUS_KV_KEY = 'weekly-report-status';
const WEEKLY_REPORT_SITE_URL = 'https://cca-finder.calvary.workers.dev/';
const WEEKLY_REPORT_START_MIN = 7 * 60;   // 7:00 AM Pacific
const WEEKLY_REPORT_END_MIN = 12 * 60;    // stop retrying at noon
const WEEKLY_REPORT_RETRY_MS = 10 * 60 * 1000;

// One "is this station answering right now" check, same 5 s limit the radio
// list uses. Returns null when fine, or a short error string.
async function radioStationProblem(station) {
  let timer;
  const timeout = new Promise(function(resolve, reject) {
    timer = setTimeout(function() { reject(new Error('timed out')); }, RADIO_STATION_TIMEOUT_MS);
  });
  try {
    await Promise.race([fetchStationNowPlaying(station), timeout]);
    return null;
  } catch (err) {
    return String((err && err.message) || err).slice(0, 120);
  } finally {
    clearTimeout(timer);
  }
}

// Stations that fail twice in a row, a few seconds apart (one bad moment is
// not worth an alert).
async function findFailingRadioStations() {
  const first = await Promise.all(RADIO_STATIONS.map(async function(st) {
    return { station: st, error: await radioStationProblem(st) };
  }));
  const suspects = first.filter(function(r) { return r.error; });
  if (!suspects.length) return [];
  await new Promise(function(resolve) { setTimeout(resolve, 3000); });
  const second = await Promise.all(suspects.map(async function(r) {
    return { station: r.station, error: await radioStationProblem(r.station) };
  }));
  return second.filter(function(r) { return r.error; }).map(function(r) {
    return { displayName: r.station.displayName, error: r.error };
  });
}

// Gathers everything the report needs. Throws if last week has no snapshot.
async function gatherWeeklyReportInput(env, nowMs, isTest) {
  const built = await ensureWeeklySnapshots(env, nowMs, {});
  const snapshots = built.snapshots;
  const lastWeek = addIsoDays(weekStartOf(pacificDateString(nowMs)), -7);
  const week = snapshots[lastWeek];
  if (!week) throw new Error('No snapshot exists for the week starting ' + lastWeek + '.');
  const prior = snapshots[addIsoDays(lastWeek, -7)] || null;
  const history = Object.keys(snapshots).sort().filter(function(k) { return k <= lastWeek; }).map(function(k) { return snapshots[k]; });

  const [alerts, radioFailing, fvStore, statsRaw, churches] = await Promise.all([
    computeLinkAlerts(env).catch(function() { return null; }),
    findFailingRadioStations().catch(function() { return []; }),
    loadFeaturedVideoStore(env).catch(function() { return null; }),
    env.CHURCHES_KV.get(LIVE_STREAM_STATS_KV_KEY),
    loadChurches(env)
  ]);

  let featured = null;
  if (fvStore) {
    try {
      const today = featuredToday();
      const view = buildFeaturedAdminView(fvStore, today);
      const showing = view.entries.filter(function(e) { return e.status === 'showing'; })[0];
      const queuedAfter = view.entries.filter(function(e) { return e.status !== 'showing'; });
      if (!showing && !queuedAfter.length) featured = { kind: 'empty' };
      else if (showing && !queuedAfter.length && showing.daysLeft !== null && showing.daysLeft <= 7) {
        featured = { kind: 'ending', daysLeft: showing.daysLeft, offlineDate: showing.offlineDate };
      }
    } catch (err) { featured = null; }
  }

  let allTimePeak = null;
  try { allTimePeak = statsRaw ? (JSON.parse(statsRaw).allTimePeak || null) : null; } catch (err) { allTimePeak = null; }

  const churchNames = {};
  churches.forEach(function(c) { churchNames[c.id] = cleanChurchDisplayName(c.name); });
  const stationNames = {};
  RADIO_STATIONS.forEach(function(st) { stationNames[st.id] = st.displayName; });

  return {
    week: week, prior: prior, history: history,
    alerts: alerts, radioFailing: radioFailing, featured: featured, allTimePeak: allTimePeak,
    churchNames: churchNames, stationNames: stationNames,
    allStationIds: RADIO_STATIONS.map(function(st) { return st.id; }),
    siteUrl: WEEKLY_REPORT_SITE_URL, now: nowMs, isTest: !!isTest
  };
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}

// Draws each chart; a chart that fails to draw is simply left out (the email
// then shows a short note in its place).
async function renderReportCharts(charts) {
  const out = {};
  const names = Object.keys(charts);
  await Promise.all(names.map(async function(name) {
    try { out[name] = await svgToPng(charts[name], 2); }
    catch (err) { console.error('Chart failed to draw: ' + name, err && err.message); }
  }));
  return out;
}

// mode 'cid' -> images attached to the email; 'data' -> embedded in the
// page (for the admin preview).
async function buildWeeklyReport(env, nowMs, isTest, mode) {
  const input = await gatherWeeklyReportInput(env, nowMs, isTest);
  const plan = planWeeklyReport(input);
  const pngs = await renderReportCharts(plan.charts);
  const images = {};
  Object.keys(pngs).forEach(function(name) {
    images[name] = mode === 'cid' ? 'cid:' + name : 'data:image/png;base64,' + bytesToBase64(pngs[name]);
  });
  const doc = plan.build(images);
  return {
    subject: plan.subject, html: doc.html, text: doc.text, pngs: pngs,
    weekStart: input.week.weekStart, chartsDrawn: Object.keys(pngs).length, chartsPlanned: Object.keys(plan.charts).length
  };
}

async function sendWeeklyReport(env, nowMs, isTest) {
  if (!env.RESEND_API_KEY || !env.ADMIN_EMAIL) throw new Error('Email is not configured (missing RESEND_API_KEY or ADMIN_EMAIL).');
  const rep = await buildWeeklyReport(env, nowMs, isTest, 'cid');
  const attachments = Object.keys(rep.pngs).map(function(name) {
    return { filename: name + '.png', content: bytesToBase64(rep.pngs[name]), content_type: 'image/png', content_id: name };
  });
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'CCA Finder Weekly <onboarding@resend.dev>',
      to: env.ADMIN_EMAIL,
      subject: rep.subject,
      html: rep.html,
      text: rep.text,
      attachments: attachments
    })
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error('Resend refused the email (' + res.status + '): ' + body.slice(0, 200));
  }
  return { weekStart: rep.weekStart, chartsDrawn: rep.chartsDrawn, chartsPlanned: rep.chartsPlanned, htmlBytes: rep.html.length };
}

async function readWeeklyReportStatus(env) {
  return readVisitsJson(env, WEEKLY_REPORT_STATUS_KV_KEY);
}

// Called every live-check cycle. Does real work only on Monday between
// 7:00 AM and noon Pacific, and only when last week's report has not gone
// out yet and the last attempt was 10+ minutes ago.
async function maybeSendWeeklyReport(env, nowMs) {
  const pp = pacificParts(nowMs);
  if (pp.weekday !== 1 || pp.minutes < WEEKLY_REPORT_START_MIN || pp.minutes >= WEEKLY_REPORT_END_MIN) return;
  const target = addIsoDays(weekStartOf(pp.date), -7);
  const status = await readWeeklyReportStatus(env);
  if (status.lastSentWeek === target) return;
  if (status.lastAttemptAt && nowMs - Date.parse(status.lastAttemptAt) < WEEKLY_REPORT_RETRY_MS) return;
  status.lastAttemptAt = new Date(nowMs).toISOString();
  status.attemptWeek = target;
  await env.CHURCHES_KV.put(WEEKLY_REPORT_STATUS_KV_KEY, JSON.stringify(status));
  try {
    const result = await sendWeeklyReport(env, nowMs, false);
    status.lastSentWeek = target;
    status.lastSentAt = new Date().toISOString();
    status.lastError = null;
    status.lastResult = result;
  } catch (err) {
    status.lastError = { message: String((err && err.message) || err).slice(0, 300), at: new Date().toISOString(), week: target };
    console.error('Weekly report failed:', err && err.message);
  }
  await env.CHURCHES_KV.put(WEEKLY_REPORT_STATUS_KV_KEY, JSON.stringify(status));
}

// GET /api/admin/weekly-report/status | /preview, POST /send-test (admin only)
async function handleWeeklyReportAdmin(request, env, path) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (path === 'status' && request.method === 'GET') {
    const status = await readWeeklyReportStatus(env);
    const pp = pacificParts(Date.now());
    let nextMonday = weekStartOf(pp.date);
    if (!(pp.weekday === 1 && pp.minutes < WEEKLY_REPORT_START_MIN)) nextMonday = addIsoDays(nextMonday, 7);
    return jsonResponse({
      lastSentWeek: status.lastSentWeek || null, lastSentAt: status.lastSentAt || null,
      lastAttemptAt: status.lastAttemptAt || null, lastError: status.lastError || null,
      lastResult: status.lastResult || null, nextSendDate: nextMonday
    });
  }
  if (path === 'preview' && request.method === 'GET') {
    try {
      const rep = await buildWeeklyReport(env, Date.now(), true, 'data');
      return new Response(rep.html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    } catch (err) {
      return jsonResponse({ error: String((err && err.message) || err) }, 500);
    }
  }
  if (path === 'send-test' && request.method === 'POST') {
    try {
      const result = await sendWeeklyReport(env, Date.now(), true);
      return jsonResponse({ ok: true, result: result });
    } catch (err) {
      return jsonResponse({ ok: false, error: String((err && err.message) || err) }, 500);
    }
  }
  return jsonResponse({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/conferences') {
      return handleConferences(request, ctx, env);
    }
    if (url.pathname === '/radio-now-playing') {
      return handleRadio(request, ctx);
    }
    if (url.pathname === '/api/hit') {
      return handleVisitHit(request, env, ctx);
    }
    if (url.pathname.indexOf('/api/admin/weekly-report/') === 0) {
      return handleWeeklyReportAdmin(request, env, url.pathname.slice('/api/admin/weekly-report/'.length));
    }
    if (url.pathname === '/api/admin/weekly-snapshots' && request.method === 'GET') {
      return handleWeeklySnapshots(request, env);
    }
    if (url.pathname === '/api/admin/visitor-stats' && request.method === 'GET') {
      return handleGetVisitorStats(request, env);
    }
    if (url.pathname === '/api/admin/link-alerts' && request.method === 'GET') {
      return handleGetLinkAlerts(request, env);
    }
    if (url.pathname === '/api/admin/test-youtube-link' && request.method === 'POST') {
      return handleTestYoutubeLink(request, env);
    }
    if (url.pathname === '/api/admin/youtube-oembed' && request.method === 'GET') {
      return handleYoutubeOembed(request, env);
    }
    if (url.pathname === '/api/verify-admin' && request.method === 'POST') {
      return handleVerifyAdmin(request, env);
    }
    if (url.pathname === '/api/whoami') {
      return handleWhoAmI(request, env);
    }
    if (url.pathname === '/api/logout' && request.method === 'POST') {
      return handleLogout();
    }
    if (url.pathname === '/api/churches' && request.method === 'GET') {
      return handleGetChurches(request, env);
    }
    if (url.pathname === '/api/churches' && request.method === 'POST') {
      return handleSaveChurch(request, env);
    }
    if (url.pathname === '/api/churches' && request.method === 'DELETE') {
      return handleDeleteChurch(request, env);
    }
    if (url.pathname === '/api/admin/conferences') {
      if (request.method === 'GET') return handleGetManualConferences(request, env);
      if (request.method === 'POST') return handleSaveManualConference(request, env);
      if (request.method === 'DELETE') return handleDeleteManualConference(request, env);
    }
    if (url.pathname === '/api/admin/church-languages' && request.method === 'POST') {
      return handleSaveChurchLanguages(request, env);
    }
    if (url.pathname === '/api/featured-video' && request.method === 'GET') {
      return handleGetFeaturedVideo(request, env);
    }
    if (url.pathname === '/api/featured-video/admin' && request.method === 'GET') {
      return handleGetFeaturedVideoAdmin(request, env);
    }
    if (url.pathname === '/api/featured-video' && request.method === 'POST') {
      return handleSaveFeaturedVideo(request, env);
    }
    if (url.pathname === '/api/feature-spotlights' && request.method === 'GET') {
      return handleGetFeatureSpotlights(request, env);
    }
    if (url.pathname === '/api/admin/feature-spotlights') {
      if (request.method === 'GET') return handleGetFeatureSpotlightsAdmin(request, env);
      if (request.method === 'POST') return handleSaveFeatureSpotlight(request, env);
      if (request.method === 'DELETE') return handleDeleteFeatureSpotlight(request, env);
    }
    if (url.pathname === '/api/live-status' && request.method === 'GET') {
      return handleGetLiveStatus(request, env);
    }
    if (url.pathname === '/api/live-stream-stats' && request.method === 'GET') {
      return handleGetLiveStreamStats(request, env);
    }
    if (url.pathname === '/api/debug/check-live-now' && request.method === 'POST') {
      return handleDebugCheckLiveNow(request, env);
    }
    if (url.pathname === '/api/debug/live-check-status' && request.method === 'GET') {
      return handleDebugLiveCheckStatus(request, env);
    }
    if (url.pathname === '/api/debug/probe-youtube' && request.method === 'GET') {
      return handleDebugProbeYoutube(request, env);
    }
    if (url.pathname === '/api/debug/live-check-progress' && request.method === 'GET') {
      return handleDebugLiveCheckProgress(request, env);
    }
    if (url.pathname === '/api/program-schedule' && request.method === 'GET') {
      return handleGetPublicProgramSchedule(request, env, ctx);
    }
    if (url.pathname === '/api/admin/program-schedule/public' && request.method === 'POST') {
      return handleSaveProgramPublicSetting(request, env);
    }
    if (url.pathname === '/api/admin/program-schedule' && request.method === 'GET') {
      return handleGetProgramSchedule(request, env);
    }
    if (url.pathname === '/api/admin/program-schedule/override' && request.method === 'POST') {
      return handleSaveProgramOverride(request, env);
    }
    if (url.pathname === '/api/feedback' && request.method === 'POST') {
      return handleFeedback(request, env);
    }
    if (url.pathname === '/api/app-version' && request.method === 'GET') {
      return handleAppVersion(request, env);
    }
    return env.ASSETS.fetch(request);
  },

  // Fired automatically by the Cron Trigger defined in wrangler config
  // (proposed schedule: every 10 minutes). Not tied to any visitor
  // request - runs on Cloudflare's own schedule regardless of site
  // traffic.
  //
  // The try/catch here matters: an uncaught rejection inside a waitUntil()
  // promise is what makes Cloudflare mark the whole invocation "Internal
  // Error" in the Cron Events log, with zero detail beyond that - confirmed
  // in production as a real dead end (the dashboard doesn't even let you
  // click into those rows for more). Catching it here does two things:
  // stops future ticks from showing that same opaque failure for whatever
  // this turns out to be, and - more importantly - actually records what
  // the error was, so it's visible in the admin debug panel instead of
  // requiring someone to sit there live-tailing logs waiting to catch the
  // next tick in the act. The success path clears that same record, so a
  // fixed bug doesn't leave a stale error banner showing forever.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async function() {
      try {
        await checkAllChurchesLive(env);
        try {
          await env.CHURCHES_KV.delete(LIVE_CHECK_LAST_ERROR_KV_KEY);
        } catch (deleteErr) {
          // Not worth failing the invocation over - worst case, a
          // resolved error banner lingers until the next successful tick
          // tries (and succeeds) again.
        }
      } catch (err) {
        try {
          await env.CHURCHES_KV.put(LIVE_CHECK_LAST_ERROR_KV_KEY, JSON.stringify({
            message: err && err.message ? err.message : String(err),
            stack: err && err.stack ? err.stack : null,
            occurredAt: new Date().toISOString()
          }));
        } catch (writeErr) {
          // If even writing the error record fails, there's nothing
          // further to do from here - the original error is lost to the
          // opaque Cloudflare status again, but that's the same as
          // before this change, not worse.
        }
      }
      // Weekly email (Mondays 7:00 AM Pacific). Own try/catch: a problem
      // here must never affect the live check above.
      try {
        await maybeSendWeeklyReport(env, Date.now());
      } catch (err) {
        console.error('Weekly report check failed:', err && err.message);
      }
    })());
  }
};
