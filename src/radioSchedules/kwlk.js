// Hand-transcribed from KWLK's published Schedule page
// (https://www.kwlkradio.com/radio-programs/schedule-2/) on 2026-12-12.
// KWLK is the radio ministry of Calvary Chapel Susanville (Susanville, CA).
// See radio-station-published-schedule-notes.md for the format and the lookup.
//
// Why a schedule at all: the station's SecureNetSystems player
// (radio.securenetsystems.net/v5/KWLK) has no now-playing feed - its
// player_status_update/KWLK.xml answers HTTP 200 with the soft-404 text "The
// system cannot find the file specified" (same as KGPS and GraceFM). The
// stream itself is fine (https://ice6.securenetsystems.net/KWLK).
//
// Source and zone: the page's half-hour grid is the main source (Larry's
// decision). It has no time zone label; Larry confirmed Pacific. Where the
// grid and the station's per-program cards (/group/*-programming/) disagree
// on a time, the grid wins; if a slot sounds wrong on air, fix that slot here.
//
// Judgment calls made while transcribing:
// 1) The grid shows Mon/Tue/Thu/Fri as one column and Wednesday separately.
//    Wednesday differs only from 7:00 PM, so it is a `weekdayOverridesByDay`
//    WED list. The override repeats the 7:30, 8:00 and 8:30 PM times on
//    purpose: an override entry with the same start time as a weekday entry
//    wins the tie (it is merged after the weekday list), which is how the
//    weekday 7:30 PM / 8:00 PM / 8:30 PM programs are suppressed on Wednesday.
// 2) The grid's first row prints "1230 - 0100" (twice, Mon-Fri and weekend);
//    that is a typo for 12:30 AM - 1:00 AM, transcribed as 00:30.
// 3) Wednesday 8:30 PM: the grid prints Bob Hoekstra at "2045-2100" - the
//    only off-the-half-hour time on the page - with the live service
//    spanning 7:00-8:30. Transcribed literally: the live service runs until
//    8:45 PM, then Living In Christ. (Likely a typo for 8:30; change here if
//    the real show starts at 8:30.)
// 4) Sunday live services are marked "Live Service CC Susanville" on two
//    Mike Scanlan cells (8:30-10:30 AM and 10:30 AM-12:00 PM); kept as two
//    entries, 08:30 and 10:30. Cells with a bracketed repeat ("[C. Smith]")
//    are the same program continuing, so they have no entry of their own.
// 5) Sunday 6:00 PM: the grid shows Understanding the Times in a cell that
//    spans 6:00-7:00 PM and also prints "communion - M. Scanlan" next to the
//    6:30-7:00 PM row. Not understood (maybe a first-Sunday-of-the-month
//    service), so it is NOT modeled: the 6:00 PM program runs to 7:00 PM.
// 6) The grid abbreviates speakers ("K. Graves"). Full names and program
//    titles come from the station's own program pages, from other schedule
//    files in this folder (same programs air on several stations), and from
//    Larry (Issues in Education = Bob Boyd). "Bible Reading" is The
//    Listener's Bible (Max McLean). "R. Reis" in the grid is Raul Ries.
// 7) Names supplied by Larry (2026-12-12): T. Lutweiller = Pastor Tom
//    Luitwieler of Calvary Chapel Reno/Sparks (program title not known, so
//    the program field shows his church); J. Durante = Pastor John Durante of
//    Calvary Chapel Jersey Shore, "Things Above Radio"; M. Chaddick = Pastor
//    Mike Chaddick of Image Church (San Juan Capistrano, CA), "Image Radio".
//    The grid itself spells the first name "T. Lutweiller"; Larry's spelling
//    "Luitwieler" is used here.
//    STILL TO CONFIRM with Larry - provisional entries:
//    - P. DeCourcy (Sat 8:30 AM and 6:30 PM): entered as "Know the Truth" /
//      Philip De Courcy from public information, not from the station.
//    - C. O'Brien (ICR) (Sat 4:45 AM, 10:00 AM, 7:45 PM; Sun 4:45 AM):
//      entered as "Institute For Creation Research" / "C. O'Brien"; the
//      station's two ICR program cards (Back To Genesis, Science, Scripture,
//      and Salvation) name no host.
// 8) A program airs until the next start marker, so gaps are shown through
//    (e.g. Sat/Sun 4:00 AM runs to 4:45). Not confirmed, same convention as
//    every other schedule here. The short interstitials on the program cards
//    (Evangelism Minute, Daily Light) are not on the grid and are omitted.
// 9) Not on the grid and therefore not here: the programs Tony Perkins -
//    Washington Watch, Israel In The News, Lamplighter Moments and others
//    that appear only on the weekday program cards.
export const KWLK_SCHEDULE = {
  timezone: 'America/Los_Angeles',

  weekday: [
    { time: '00:00', program: 'As We Wait', host: 'Mike Scanlan' },
    { time: '00:30', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '01:00', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '01:30', program: 'Real Life', host: 'Jack Hibbs' },
    { time: '02:00', program: 'The Word Made Plain', host: 'Tony Clark' },
    { time: '02:30', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '03:00', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '03:30', program: 'Bridging The Gap', host: 'Lloyd Pulley' },
    { time: '04:00', program: 'Simple Truths', host: 'Xavier Ries' },
    { time: '04:30', program: 'Growing Thru Grace', host: 'Jack Abeelen' },
    { time: '05:00', program: 'Chapter & Verse', host: 'Mike MacIntosh' },
    { time: '05:30', program: 'The Connection', host: 'Skip Heitzig' },
    { time: '06:00', program: 'Thru The Bible', host: 'J. Vernon McGee' },
    { time: '06:30', program: 'The Listener\'s Bible', host: 'Max McLean' },
    { time: '07:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '07:30', program: 'As We Wait', host: 'Mike Scanlan' },
    { time: '08:00', program: 'Straight From The Heart', host: 'Joe Focht' },
    { time: '08:30', program: '66/40', host: 'Chuck Missler' },
    { time: '09:00', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '09:30', program: 'On The Level Radio', host: 'Pancho Juarez' },
    { time: '10:00', program: 'CC Radio', host: 'Nate Holdridge' },
    { time: '10:30', program: 'A Daily Walk', host: 'John Randall' },
    { time: '11:00', program: 'Anchored In The Word', host: 'Bill Beckleman' },
    { time: '11:30', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '12:00', program: 'Chapter & Verse', host: 'Mike MacIntosh' },
    { time: '12:30', program: 'Dwelling Place', host: 'Al Pittman' },
    { time: '13:00', program: 'Real Life', host: 'Jack Hibbs' },
    { time: '13:30', program: 'Refuge Radio', host: 'Bill Welsh' },
    { time: '14:00', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '14:30', program: 'Today\'s Word Radio', host: 'Brett Meador' },
    { time: '15:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '15:30', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '16:00', program: 'Growing Thru Grace', host: 'Jack Abeelen' },
    { time: '16:30', program: 'Somebody Loves You', host: 'Raul Ries' },
    { time: '17:00', program: 'Bridging The Gap', host: 'Lloyd Pulley' },
    { time: '17:30', program: 'Anchored In The Word', host: 'Bill Beckleman' },
    { time: '18:00', program: 'The Word Made Plain', host: 'Tony Clark' },
    { time: '18:30', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '19:00', program: 'As We Wait', host: 'Mike Scanlan' },
    { time: '19:30', program: 'Straight From The Heart', host: 'Joe Focht' },
    { time: '20:00', program: 'The Enduring Word', host: 'David Guzik' },
    { time: '20:30', program: 'Living In Christ', host: 'Bob Hoekstra' },
    { time: '21:00', program: 'The Listener\'s Bible', host: 'Max McLean' },
    { time: '21:30', program: 'CC Radio', host: 'Nate Holdridge' },
    { time: '22:00', program: 'On The Level Radio', host: 'Pancho Juarez' },
    { time: '22:30', program: 'A Daily Walk', host: 'John Randall' },
    { time: '23:00', program: 'Simple Truths', host: 'Xavier Ries' },
    { time: '23:30', program: 'The Connection', host: 'Skip Heitzig' }
  ],

  weekdayOverridesByDay: {
    WED: [
      { time: '19:00', program: 'Calvary Chapel Susanville Wednesday Evening Service (Live)', host: 'Mike Scanlan' },
      { time: '19:30', program: 'Calvary Chapel Susanville Wednesday Evening Service (Live)', host: 'Mike Scanlan' },
      { time: '20:00', program: 'Calvary Chapel Susanville Wednesday Evening Service (Live)', host: 'Mike Scanlan' },
      { time: '20:30', program: 'Calvary Chapel Susanville Wednesday Evening Service (Live)', host: 'Mike Scanlan' },
      { time: '20:45', program: 'Living In Christ', host: 'Bob Hoekstra' }
    ]
  },

  saturday: [
    { time: '00:00', program: 'As We Wait', host: 'Mike Scanlan' },
    { time: '00:30', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '01:00', program: 'Calvary Chapel Reno/Sparks', host: 'Tom Luitwieler' },
    { time: '01:30', program: 'Dwelling Place', host: 'Al Pittman' },
    { time: '02:00', program: 'Today\'s Word Radio', host: 'Brett Meador' },
    { time: '02:30', program: 'Issues in Education', host: 'Bob Boyd' },
    { time: '03:00', program: 'Glory 2 Glory', host: 'Joe Pedick' },
    { time: '03:30', program: 'Living Way Radio', host: 'David Zamora' },
    { time: '04:00', program: 'Thru The Bible', host: 'J. Vernon McGee' },
    { time: '04:45', program: 'Institute For Creation Research', host: 'C. O\'Brien' },
    { time: '05:00', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '05:30', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '06:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '06:30', program: 'The Listener\'s Bible', host: 'Max McLean' },
    { time: '07:00', program: 'Only By Grace', host: 'Doug Warwick' },
    { time: '07:30', program: 'GodSword', host: 'Ken Graves' },
    { time: '08:00', program: 'As We Wait', host: 'Mike Scanlan' },
    { time: '08:30', program: 'Know the Truth', host: 'Philip De Courcy' },
    { time: '09:00', program: 'The Word Made Plain', host: 'Tony Clark' },
    { time: '09:30', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '10:00', program: 'Institute For Creation Research', host: 'C. O\'Brien' },
    { time: '10:30', program: 'Glory 2 Glory', host: 'Joe Pedick' },
    { time: '11:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '11:30', program: 'GodSword', host: 'Ken Graves' },
    { time: '12:00', program: 'Image Radio', host: 'Mike Chaddick' },
    { time: '12:30', program: 'Things Above Radio', host: 'John Durante' },
    { time: '13:00', program: 'Real Life', host: 'Jack Hibbs' },
    { time: '13:30', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '14:00', program: 'Calvary Chapel Reno/Sparks', host: 'Tom Luitwieler' },
    { time: '14:30', program: 'Search The Scriptures', host: 'T.A. McMahon' },
    { time: '15:00', program: 'Only By Grace', host: 'Doug Warwick' },
    { time: '15:30', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '16:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '16:30', program: 'Dwelling Place', host: 'Al Pittman' },
    { time: '17:00', program: 'Issues in Education', host: 'Bob Boyd' },
    { time: '17:30', program: 'Glory 2 Glory', host: 'Joe Pedick' },
    { time: '18:00', program: 'As We Wait', host: 'Mike Scanlan' },
    { time: '18:30', program: 'Know the Truth', host: 'Philip De Courcy' },
    { time: '19:00', program: 'Thru The Bible', host: 'J. Vernon McGee' },
    { time: '19:45', program: 'Institute For Creation Research', host: 'C. O\'Brien' },
    { time: '20:00', program: 'Living Way Radio', host: 'David Zamora' },
    { time: '20:30', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '21:00', program: 'The Listener\'s Bible', host: 'Max McLean' },
    { time: '21:30', program: 'Search The Scriptures', host: 'T.A. McMahon' },
    { time: '22:00', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '22:30', program: 'The Word Made Plain', host: 'Tony Clark' },
    { time: '23:00', program: 'Real Life', host: 'Jack Hibbs' },
    { time: '23:30', program: 'Dwelling Place', host: 'Al Pittman' }
  ],

  sunday: [
    { time: '00:00', program: 'As We Wait', host: 'Mike Scanlan' },
    { time: '00:30', program: 'The Word Made Plain', host: 'Tony Clark' },
    { time: '01:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '02:00', program: 'A Daily Walk', host: 'John Randall' },
    { time: '02:30', program: 'Glory 2 Glory', host: 'Joe Pedick' },
    { time: '03:00', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '03:30', program: 'Real Life', host: 'Jack Hibbs' },
    { time: '04:00', program: 'Thru The Bible', host: 'J. Vernon McGee' },
    { time: '04:45', program: 'Institute For Creation Research', host: 'C. O\'Brien' },
    { time: '05:00', program: 'The Connection', host: 'Skip Heitzig' },
    { time: '05:30', program: 'Image Radio', host: 'Mike Chaddick' },
    { time: '06:00', program: 'Simple Truths', host: 'Xavier Ries' },
    { time: '06:30', program: 'The Listener\'s Bible', host: 'Max McLean' },
    { time: '07:00', program: 'GodSword', host: 'Ken Graves' },
    { time: '07:30', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '08:00', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '08:30', program: 'Calvary Chapel Susanville Live Service', host: 'Mike Scanlan' },
    { time: '10:30', program: 'Calvary Chapel Susanville Live Service', host: 'Mike Scanlan' },
    { time: '12:00', program: 'Music', host: '' },
    { time: '12:30', program: 'Only By Grace', host: 'Doug Warwick' },
    { time: '13:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '14:00', program: 'Living Way Radio', host: 'David Zamora' },
    { time: '14:30', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '15:00', program: 'Today\'s Word Radio', host: 'Brett Meador' },
    { time: '15:30', program: 'Glory 2 Glory', host: 'Joe Pedick' },
    { time: '16:00', program: 'GodSword', host: 'Ken Graves' },
    { time: '16:30', program: 'The Connection', host: 'Skip Heitzig' },
    { time: '17:00', program: 'Bridging The Gap', host: 'Lloyd Pulley' },
    { time: '17:30', program: 'Dwelling Place', host: 'Al Pittman' },
    { time: '18:00', program: 'Understanding the Times', host: 'Jan Markell' },
    { time: '19:00', program: 'Music', host: '' },
    { time: '20:00', program: 'The Dacus Report', host: 'Brad Dacus' },
    { time: '20:30', program: 'A Daily Walk', host: 'John Randall' },
    { time: '21:00', program: 'The Listener\'s Bible', host: 'Max McLean' },
    { time: '21:30', program: 'Simple Truths', host: 'Xavier Ries' },
    { time: '22:00', program: 'Things Above Radio', host: 'John Durante' },
    { time: '22:30', program: 'Living Way Radio', host: 'David Zamora' },
    { time: '23:00', program: 'Search The Scriptures', host: 'T.A. McMahon' },
    { time: '23:30', program: 'Real Life', host: 'Jack Hibbs' }
  ]
};
