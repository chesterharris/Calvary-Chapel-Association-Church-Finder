# weekly-program-schedule-notes.md

Design and operating notes for the **Weekly Program Schedule** (built
2026-10-07): a schedule of recurring church Bible studies and programs on
Monday, Tuesday, Thursday, Friday and Saturday, learned automatically from the
live-stream checks. Phase one is an **admin-only preview** so the schedule can
be reviewed and the UI tuned before any visitor sees it.

Code: `src/program-schedule.js` (recorder, time zones, schedule builder - pure
functions, no KV or fetch), wired into `src/index.js` (cron hook, two admin
endpoints) and `public/index.html` (the panel).

---

## What Larry asked for

- Skip Sundays - every church streams a Sunday service. The Sunday tab shows a
  generic "Live Sunday Services" message instead of listing churches.
- Skip Wednesdays too (mid-week studies). Generic "Live Midweek Services"
  message. **Sunday and Wednesday were not recorded at all.** CHANGED
  2026-12-13: Wednesday starts BEFORE 2:00 PM church-local are now recorded;
  Wednesday evenings are still skipped (see "Wednesday mornings are recorded
  now" below). Sundays are still never recorded.
- Focus on Mon, Tue, Thu, Fri, Sat. Columns: Time, Church, Study (title).
- Show times in the **visitor's own time zone**.
- Use YouTube's real start time ("Live for NN min"), not the moment the check
  happened to notice the stream (checks are minutes apart).
- Clean quarter-hour times (no 6:15 / 6:17 / 6:22 for the same kind of thing).
- Admin-only first. Show new programs **immediately** (no 3-week wait) but
  visually lighter, so the page can be tuned from early feedback.
- Admin can hide a row or edit its title (title cleanup will be decided as the
  schedule takes shape).
- Some programs are **monthly** ("Men's breakfast, first Saturday") - the
  schedule must handle that.
- Only churches with Live Streaming switched on are checked (unchanged).
- Layout: day links across the header (SUN MON TUE WED THU FRI SAT), opens on
  the current day, clean table below for that day.

## Data flow

1. **Recorder** (`recordProgramSessions`, called once per cron cycle from
   `checkAllChurchesLive` right after the live-stream stats sample is written).
   Takes the same `liveOnly` array the Live Now list uses and logs one
   *session* per broadcast to KV key `program-sessions`.
2. **Builder** (`buildProgramSchedule`, called when the admin opens the panel)
   groups sessions into programs and works out pattern, quarter-hour slot,
   status and next occurrence.
3. **Panel** places each program on the visitor's calendar using its next
   occurrence instant, and renders the day table.

The cron hook is in its own try/catch - a problem here can never fail the live
check itself - and only writes to KV when something actually changed.

## KV keys (both in the existing CHURCHES_KV namespace)

- `program-sessions`: `{ since, sessions: { "<churchId>|<startISO>": {c, s, t, v, z, g, f, l} }, diag }`
  - `c` church id, `s` YouTube's broadcast start (ISO), `t` title (latest seen),
    `v` video id, `z` church time zone (IANA), `g` 1 if the zone was guessed,
    `f` first seen, `l` last seen.
  - Retention 70 days (a monthly program needs a couple of cycles to prove
    itself). Expect a few hundred KB at most.
  - The same key also holds `memorial` (distinct memorial / celebration-of-life
    streams kept out of `sessions`; see the section below).
  - `diag` counts *sightings* (once per cron cycle a stream is seen), not
    distinct streams: `noStartDate`, `skippedSunWed`, `skippedLongRunning`,
    `noTimeZone`. Informational only.
- `program-schedule-overrides`: `{ overrides: { "<churchId>|<weekday>|<slotMin>": {hidden?, title?} }, updatedAt }`
  - `weekday` is the **church-local** weekday (0=Sun...6=Sat); `slotMin` is the
    snapped local start in minutes since midnight (e.g. 960 = 4:00pm). This is
    the slot the program had when it was edited.
  - **Edits survive small time shifts** (added 2026-10-07). The builder
    (`applyProgramOverrides`) first matches overrides to programs by exact key.
    Each leftover override then goes to the nearest still-unclaimed program for
    the same church and weekday whose slot is within
    `PROGRAM_OVERRIDE_MATCH_MIN` (30) minutes - one override per program and
    one program per override, so two separate programs the same evening never
    share an edit. So a title saved on a 7:00 program still applies if it
    later reads 7:15 or 7:30; a program 45+ minutes away is treated as
    different and shows its own YouTube title. Each program in the builder
    output carries `overrideSlotMin` (the slot of the matched record, or null);
    the panel sends that slot back when saving so the same record is updated
    instead of a second one being created. Saved titles always beat the YouTube
    title; clear one by saving an empty title.

## One-time memorial / celebration-of-life streams (added 2026-11-15)

Almost every Saturday some church streams a one-time memorial service or
celebration of life. They never repeat, so the recorder **keeps them out of the
schedule entirely** (not recorded, instead of recorded-then-hidden). Larry's
call: cleaner data, no stray "Seen once" rows, and a church's regular study is
not disturbed by a one-off.

- Detector: `isMemorialStream(title, description)` in `src/program-schedule.js`.
  Matches (case-insensitive, hyphens/underscores count as spaces): memorial
  service(s), celebration of (the) life, celebrating the life of, life
  celebration, funeral(s), homegoing / home going, in loving memory, graveside.
  "Memorial Day" does not match.
- It reads the **title plus only the first 300 characters of the description**
  (`PROGRAM_MEMORIAL_DESC_CHARS`). Descriptions often carry weekly announcements
  ("Memorial service for Bob next Saturday at 2pm") on an ordinary stream;
  scanning the whole text could make a regular program disappear. The live
  check already reads title and description from the same page fetch, so there
  are no extra YouTube requests. (`og:description` is itself short.)
- Known limitation: an announcement at the very top of a regular stream's
  description still matches - that one stream is skipped, but the program keeps
  showing as long as its other sessions are recorded.
- Recorder behavior: a new matching stream is not stored; a stored session whose
  later sighting reveals it is deleted; stored sessions whose *title* matches are
  purged at the start of every recorder pass (and ignored by the builder, so they
  disappear the moment the panel opens). Sunday/Wednesday streams are not counted
  (they are never on the schedule anyway).
- KV: `program-sessions` gets a `memorial` map `{ "<churchId>|<startISO>": startISO }`
  of **distinct streams** skipped (not sightings), pruned with the 70-day
  retention. `GET /api/admin/program-schedule` returns `memorialSkipped` (the
  map's size) and the panel footer shows "N one-time memorial / celebration-of-life
  streams kept off the schedule (last 70 days)". Seeing that number rise on
  Saturdays is the check that it is working.
- Not affected: the Live Now list (these streams still show as live), the public
  schedule endpoint (it only ever sees what the builder returns).
- To add a phrase: edit `PROGRAM_MEMORIAL_RE` in `src/program-schedule.js`.

## Recorder rules

- A session is keyed by **church + the broadcast's own start timestamp**, not
  by video id. Some channels reuse one persistent video id for every service;
  keying on video id would merge every week into one session.
- The recorded start is YouTube's (`startDate`), so a stream first noticed 20
  minutes in is still logged at its real start.
- Live sightings with **no start time** are skipped and counted (a start time
  is the whole point). Shown in the panel footer.
- Skipped: church-local Sunday starts and Wednesday starts at or after 2:00 PM; streams whose start is already
  more than 10 hours old the first time we see them (24/7 loops, stuck
  broadcasts); streams with no resolvable time zone.
- Aggregation also drops any session that ran longer than 10 hours
  (conferences, loops that started looking normal).
- Re-seeing the same session only updates `l` (last seen) and the latest title.

## Time zones

- Every church gets an IANA time zone derived from its address text
  (`churchTimeZoneInfo`): US state (+ coordinate refinement for the states that
  straddle a zone line: TX, KS, NE, SD, ND, FL, IN, KY, TN, MI, OR, ID, NV),
  Canadian province, Mexico (Baja/Sonora/Quintana Roo handled separately), a
  table of other countries, Australia/Brazil split by coordinates.
- When nothing identifies the country it falls back on coordinates (central
  Europe and Israel boxes, then a whole-hour longitude zone) and flags the
  result as a **guess** (`g:1`, "time zone guessed" in the panel).
- Programs are clustered by the church's **local wall-clock** time, so a 7pm
  study stays 7pm across daylight-saving changes. (Tested across the Nov 1,
  2026 US change.)
- Display: each program carries `nextStartUtc`, a real UTC instant for its next
  occurrence. The browser shows it in the visitor's zone and files it under the
  visitor's local weekday, so a Tuesday-night Pacific study appears under
  Wednesday for a visitor in Europe. Sunday/Wednesday tabs show the generic
  message and, below it, any recorded program that lands on that day only
  because of a time-zone shift.

## Clustering, snapping, patterns

- Sessions are grouped by church + church-local weekday; start times within 30
  minutes of the previous one belong to the same program.
- **Typical start** = median of the per-date earliest starts. **Slot** = that
  median snapped to a quarter hour. Churches tend to go live a few minutes
  early, rarely late, so the snap window is skewed early:
  `slot = floor((minute + 8) / 15) * 15`, i.e. 6:52 to 7:06 reads as 7:00 and
  7:07 reads as 7:15. The constant is `PROGRAM_SNAP_EARLY_GRACE_MIN` (8) -
  **tune it once real start-time data is in**; the panel shows each program's
  raw "avg start" next to the snapped time for exactly that purpose.
- **Pattern** is worked out from the actual church-local dates:
  - Weekly (gaps about 7 days)
  - Every other week (3+ sightings about 14 days apart)
  - Monthly: same "nth weekday of the month" each time ("1st Saturday of the
    month", "Last Saturday of the month"), gaps 25+ days
  - Occasional (irregular), or "Seen once, pattern unknown"
  - Two sightings 14 days apart is "pattern unknown" until a third arrives.
  - A program seen only once is placed on its weekday (as if weekly) but
    labeled "Seen once, pattern unknown"; monthly and every-other-week
    programs also show their **Next:** date so nobody assumes every Saturday.
- **Status** drives the visual weight: NEW (seen once, lightest, italic),
  BUILDING (2 sightings, or 3+ that don't yet look regular), STEADY (3+ and,
  for weekly, present in at least 60% of the weeks since first seen; for
  every-other-week/monthly just 3+). "Not seen recently" is flagged after 21
  days (weekly), 35 (every other week), 75 (monthly).

## Admin endpoints (both use the same `isAdminRequest` gate as Live Debug)

- `GET /api/admin/program-schedule` - rebuilds the schedule from the recorded
  sessions on every call (cheap) and returns `{generatedAt, since,
  sessionCount, diag, snapGraceMin, programs[]}`. Hidden rows are included,
  flagged. No YouTube requests.
- `POST /api/admin/program-schedule/override` - body `{churchId, weekday,
  slotMin, hidden?, title?}`. An empty title clears the override. A non-admin
  gets 401 and nothing in the data is ever sent to them.

## The panel

- Desktop: a "Weekly Schedule" button in the header (admin only) opens a
  right-hand drawer like Live Debug; phones: a row in the hamburger menu opens
  a full-screen takeover (`body.mobile-schedule-open`).
- Day links across the top, opens on today, table for the selected day.
- Church names use the same label as Live Now (`churchNameWithTag`, shared
  helper): "Calvary Chapel Old Bridge (NJ)". Clicking a name pans the map to it.
- Per row (admin): status pill, pattern, "seen N times, last <date>", average
  start in church time, **Edit title** (inline), **Hide/Unhide**; "(edited)" if
  a title override exists; "LIVE NOW" pill when that church is live right now.
  The pill is the same pulsing two-tone LIVE/NOW badge used in the map popup
  (`.popup-live-badge`), and it behaves the same way: one click opens the
  in-page video lightbox (`openLiveVideoLightbox`) when the live entry has a
  videoId and the church's `embedAllowed` is not false; otherwise it falls
  through to a normal link that opens the stream on YouTube in a new tab.
  (Updated 2026-10-07 - it was first a static "● LIVE NOW" text pill that did
  nothing when clicked.)
- The **Time column** is in the viewer's own time zone; the row's **"avg start"**
  is in the church's own time zone, so the two normally differ. The label reads
  "avg start 7:57am church time (ET)" (changed 2026-10-17; before that it was
  just "avg start 7:57am", which looked like a mismatch - e.g. Greer, SC showing
  5:00 AM in the Time column and 7:57am as the average start, for a Pacific
  viewer). The zone name comes from `psChurchZoneLabel`: `Intl` `shortGeneric`,
  US-English, which gives ET / CT / MT / PT for US zones and a country or city
  name elsewhere ("Japan", "Germany"), falling back to the raw zone name. The
  hover tooltip with the full zone (e.g. America/New_York) is unchanged.
- **Auto-scroll on open (added 2026-10-17).** When the panel opens, the list
  scrolls so the right row is at the top (just under the header): on today's
  tab, the EARLIEST row that is live now; if nothing is live, the first row at
  or after the current time rounded back to the previous quarter hour (if every
  row is earlier than that, the end of the list). Any other day starts at the
  top. "Live now" is the same rule as the LIVE NOW badge (`psRowIsLiveNow`:
  church is live and the program is within 3 hours of now), so the row scrolled
  to always shows the badge. The scroll happens only (a) on open, once the
  fresh schedule has loaded, and (b) when a day tab is clicked - never when a
  row is hidden/edited, the language filter changes or "Show hidden rows" is
  toggled, so the list doesn't jump. If live status hasn't arrived yet when
  the panel opens, the scroll waits for it (`liveStatusReady`,
  `psAutoScrollWaitingForLive`). The "Time / Church / Study" header row is
  pinned (`position: sticky`) so it stays visible after scrolling. Past rows
  are NOT dimmed (decided against; the new/building/lapsed dimming already
  carries meaning).
- Footer: collecting-since date, streams recorded, and a "Show hidden rows"
  toggle.

## The public (visitor) version (built 2026-10-31)

**Off until you switch it on.** Admin: Site Management -> Weekly Schedule ->
tick "Show the Weekly Schedule to visitors" (it saves immediately; untick to
turn it off, also immediate). While it is off visitors do not see the
📅 button (or the ☰ row on phones) and the endpoint returns nothing.

**Preview first.** Open the 📅 Weekly Schedule as admin. The strip under the
title has "Preview as visitor"; tick it and the panel shows exactly what
visitors will get (tag changes to VISITOR PREVIEW), fed by the same filtered
data, even while the switch is off. Untick for the normal admin view. The
panel always reopens in the admin view; the admin view itself is unchanged.

**What visitors see.** Steady and Building programs only - never New, hidden,
lapsed, a deleted church, or a church whose live checks are off. Each row is
time (in the visitor's own zone), church name with state, and title. Steady =
bold; Building = regular weight at 0.75 opacity (about 6:1 contrast on the
paper background, so it stays readable). No pills. Screen readers also hear
"(less certain)" on Building rows, and a one-line key sits under the list
("Bold entries show up week after week; lighter ones are less certain ... may
not be perfect"). A second line appears only when it adds something: the Live
Now badge (same link/lightbox as before), a language tag, or "Every other week
· next Fri, Nov 13" / "First Saturday of the month · next ..." for programs
that are not weekly ("Occasional" for occasional ones). Kept: day tabs, the
language buttons (shared with Live Now), the generic Sunday and Wednesday
notes, click church name -> map.

**Endpoints and data.**
- `GET /api/program-schedule` (public). Reads the on/off setting (KV key
  `program-schedule-public`, `{enabled, updatedAt}`, default off, an unreadable
  value counts as off) on every request. Off -> `{enabled:false, programs:[]}`
  and no schedule data is read. On -> `selectPublicPrograms()` output cached 60
  seconds in the Workers cache (no KV writes; one rebuild per minute at most).
  `?preview=1` from an admin returns the same data even while off (never
  cached); for anyone else it is the normal answer.
- `POST /api/admin/program-schedule/public` `{enabled:true|false}` (admin
  only) saves the setting and clears the cache, so edits show on re-enable.
- Fields sent per program (nothing else): `churchId`, `nextStartUtc`,
  `status` (`steady`|`building`), `title`, `pattern`, `patternLabel`,
  `occTitles` (up to 12 recorded titles, used only to work out the service
  language) and `languagesOverride` (only if set). NOT sent: church names,
  sighting counts, first/last seen, avg start, time zones, the pill, edit data.
  The page looks the church name and state up from the church list it already
  has, and skips a row whose church it cannot find.
- The server rule lives in `selectPublicPrograms()` (`src/program-schedule.js`);
  `handleGetPublicProgramSchedule` / `handleSaveProgramPublicSetting` in
  `src/index.js`; the page code is next to the admin panel code in
  `public/index.html` (`psVisitorRowHtml`, `loadVisitorSchedule`,
  `applyScheduleVisibility`).

**Spotlight.** The Feature Spotlight target `weekly-schedule` points at the
📅 button (or the ☰ button on phones), so it now also works for visitors once
the switch is on. Suggested wording: "bold = steady, lighter = less certain".

**Tested 2026-10-31.** Server: off by default, switch rules (non-admin 401, bad
body 400), exclusion of new/hidden/disabled/no-YouTube/deleted-church programs,
title overrides, only the allowed fields leave the Worker, caching, immediate
off, fail-closed on a corrupt setting. Browser (Playwright, desktop and phone
widths): visitor layout, weights and opacity, contrast, screen-reader text,
Live Now badge and link, language filter, Sunday/Wednesday notes, no admin
endpoint called, button/☰ row hidden when off, admin view unchanged, Preview as
visitor on and off, Site Management switch (including a failed save).

### Bold on the days a non-weekly program is expected (2026-12-12)

In the visitor view a "building" row is normally lighter (weight 400, 0.75
opacity). A row whose pattern is `biweekly` or `monthly` (so it carries a
"next Sat, Dec 12" date) now turns bold, like a steady row, when that next
date falls today or in the coming 6 days (the visitor's own calendar days; see
`psIsWithinComingWeek` in `public/index.html`). Because each row sits on the
weekday tab of its next date, that is the one tab that shows it, on the week it
is due. The row gets the extra class `vs-week`, and screen readers hear
"(expected this week)" instead of "(less certain)". Left alone on purpose:
steady rows (already bold), `occasional` rows (no date to go on) and
weekly-but-building rows. The footer key reads "Bold entries show up week after
week, or are expected to stream this week; lighter ones are less certain...".
Visitor view only; the admin view is unchanged. Once the date passes, the
server moves `nextStartUtc` forward to the next occurrence, so the row goes
light again (and moves to its new tab) by itself.

### Wednesday mornings are recorded now (2026-12-13)

Larry's reasoning: Wednesday evening is a wall of identical midweek services
(the reason Wednesdays were skipped), but Wednesday morning and midday
programs are as useful as any other day's. Rule (`isSkippedLocalStart` in
`src/program-schedule.js`): a Wednesday stream is recorded only if it STARTS
before `PROGRAM_WEDNESDAY_CUTOFF_MIN` (14 * 60, i.e. 2:00 PM) in the CHURCH's
own local time. Larry asked for "2 pm Pacific"; it was built as 2:00 PM
church-local (evening services start at about the same local clock time in
every zone, so one local hour works everywhere; for a Pacific church that is
exactly 2 PM Pacific, an Eastern church's cutoff is 11 AM Pacific). If he
wants a literal Pacific-time cutoff for all churches, or a different hour,
change that one constant (or the helper). A waiting-room stream that opens
before 2 PM for an evening service would still be recorded, which is why the
cutoff is not later.

- Sundays are unchanged (never recorded); `PROGRAM_SKIPPED_WEEKDAYS` is now
  `[0]`. The same helper is used by the recorder and by the schedule builder,
  so a Wednesday evening session can never slip in from an older record.
- No history: Wednesdays were never stored, so patterns start from zero. A weekly
  program shows as "building" after a few Wednesdays; monthly ones need the
  full 70-day retention. Expect a sparse Wednesday tab for the first weeks.
- The watch list (`selectWatchList`, extra checks of churches due to go live)
  now also covers Wednesday morning programs, using the same capped extra
  YouTube checks per cycle as other days. No extra KV writes, no change to
  Cloudflare request counts beyond that cap.
- Page wording: the Wednesday tab still shows the "Live Midweek Services"
  note, now saying Wednesday evenings are not listed, and the list under it is
  headed "Morning and midday programs, in your time zone". The admin footer
  says "Sundays and Wednesday evenings (church time, from 2:00 PM) are not
  recorded." The Live Debug "skipped Sun/Wed" counter (`diag.skippedSunWed`)
  now counts Sundays plus Wednesday evenings.
- Tests (Node, synthetic data): Wed 00:05 / 9:30 / 13:59 kept, 14:00 and 19:00
  skipped, Sunday always skipped, Thursday evening kept; four weeks of Pacific,
  Eastern (Atlanta) and Hawaii Wednesday mornings became steady weekly
  programs while the 2:00 PM Pacific and 6:30 PM Eastern streams were never
  stored. Page test: the Wednesday tab shows the new note, subhead and a
  Wednesday morning row.

## Testing done (2026-10-07)

Node tests (not committed) against synthetic data: weekly program with jitter
across the US daylight-saving change stays one 4:00pm program; 2-week "building"
program; first-Saturday and last-Saturday monthly programs and their next dates;
every-other-week Friday; Sunday/Wednesday never recorded; 24/7 stream ignored;
sessions not duplicated on re-sighting; override hide/title; lapsed flag;
quarter-hour snap table; visitor time-zone conversion (Sydney Monday 7pm to US
Eastern/Pacific). Time-zone derivation checked on the 1,427-church snapshot
(all but three get an exact zone; the three guesses are Dusseldorf, Bourges and
Frascati, all central-European time) plus spot checks on split states. The two
endpoints were exercised against a mock KV (401 for non-admin, validation,
override add/remove). The panel was rendered in a headless browser at desktop
and phone widths.

## Known limits / not built

- **Collection starts at deploy.** Nothing recorded earlier can be recovered.
  A monthly program needs about two months before it is recognized as monthly.
- Titles vary week to week ("Week 3"); the latest is shown, up to 3 recent ones
  appear when editing. Smarter title cleanup is deliberately deferred.
- A weekly and a monthly program at the same time on the same weekday for the
  same church can't be told apart.
- Detection inherits the live-check quirks (stuck live flags, missing start
  times - see `live-stream-detection-notes.md`).
- ~~No public endpoint yet.~~ Built 2026-10-31 - see "The public (visitor)
  version" below.
- **Public version (decided 2026-10-17): "avg start" stays admin-only.** It is a
  tuning number for the quarter-hour snap, and two different times in the same
  row confuse visitors. The public endpoint must not SEND the admin-only fields
  (avg start, "seen N times", status pill, Edit/Hide) - hiding them with CSS
  would still expose them in the page's data. Visitors keep: time in their own
  zone, church, title, language tag, and the pattern label with "Next:" for
  monthly/every-other-week programs.
- **Retention left as is (decided 2026-10-17):** recorded streams are still
  purged after 70 days, and hide/title/language flags are NOT purged with them
  (a leftover hide flag can attach to a later program at the same church and
  weekday within 30 minutes). Ideas discussed but deliberately not built, to be
  revisited after the schedule has run for a few months: dropping dormant
  programs sooner (about 3 weeks weekly, 35 days every other week, 75 days
  monthly, about 6 weeks for a program seen once) and clearing the hide/title/
  language record when its streams are gone, guarded so an unreadable store can
  never wipe the overrides.
