// Hand-transcribed from WDHP's published Schedule page
// (https://www.wdhp.faith/Schedule/) on 2026-12-12.
// WDHP.faith = "We Declare His Praise by Faith Radio Ministry", an
// internet-only station (no terrestrial frequency; the site calls it a radio
// ministry on a love-offering basis, not a formal non-profit). It is not
// operated by a church and states no city or state.
// See radio-station-published-schedule-notes.md for the format and the lookup.
//
// Why a schedule at all: the station streams from Radiomast
// (streams.radiomast.io), but its metadata feed (<stream URL>/metadata)
// answers with an empty title ({"metadata":"","metadata_ext":{}}), so there
// is no live now-playing text to read. Same situation as KWLK/KGPS.
//
// Source and zone: the Schedule page has three tabs (Weekdays, Saturdays,
// Sundays), each a plain text list "time / HOST / program title" - no table,
// no end times, and NO time zone label. The station states no location.
// Larry (2026-12-12) did not know the zone but noticed the contact phone
// number on the site has a Denver, CO area code, so Mountain time
// (America/Denver) is used. That is a reasoned ASSUMPTION, not something the
// station states: if it turns out wrong, change `timezone` on the first line
// of WDHP_SCHEDULE and nothing else.
//
// Judgment calls made while transcribing:
// 1) The page's markup repeats every list four times (responsive layouts);
//    the first copy of each tab was used and the copies agree on times.
// 2) Weekdays start at 12:15 AM (not 12:00); transcribed literally. Until
//    12:15 AM the lookup carries the previous day's last program over
//    (11:30 PM God-Centered Life). Saturday and Sunday start at 12:00 AM.
// 3) Sunday "10:00AM Knowing His Word" is printed right after 10:30 AM
//    "At His Feet" and there is no 11:00 AM row, so it is a typo for 11:00 AM
//    and was transcribed as 11:00. (Knowing His Word also airs 1:00 AM
//    Sunday.) Change here if the station says otherwise.
// 4) A program airs until the next start marker, so one-hour programs show
//    through the missing half hour (Weekday 9:00 PM Lamplighter Theatre to
//    10:00 PM; Saturday 2:00 AM Stay Awake to 3:00 AM; Saturday 3:00 AM and
//    3:00 PM Understanding the Times to 4:00; Saturday 6:30 AM The Way Of
//    Grace to 7:30 AM). Not confirmed, same convention as every other
//    schedule here.
// 5) Saturday 12:00 PM to 3:00 PM repeats the 12:00 AM to 3:00 AM programs.
// 6) For a few programs the page prints an organization where a host would
//    be (Ligonier = Renewing Your Mind, Westar Media Group = Lamplighter
//    Theatre, Olive Tree Ministries = Understanding The Times, Resource
//    Global = Missions Today, Pacific Garden Mission = Unshackled); it is
//    entered as the host. "Sandy Adams Radio" is titled with its host's name.
// 7) Names are title-cased from the page's ALL CAPS; "MacIntosh" and "JD
//    Farag" were corrected by hand to their usual spelling. Host names are
//    shown with Larry's permission (2026-12-12).
export const WDHP_SCHEDULE = {
  timezone: 'America/Denver',

  weekday: [
    { time: '00:15', program: 'Living In Christ', host: 'Bob Hoekstra' },
    { time: '00:30', program: 'Anchored In The World', host: 'Bill Beckelman' },
    { time: '01:00', program: 'Living Waters Of Grace', host: 'Clark Lauffer' },
    { time: '01:30', program: 'Renewing Faith Radio', host: 'Jason Gold' },
    { time: '02:00', program: 'Grace Upon Grace', host: 'Mark Martin' },
    { time: '02:30', program: 'A Sure Hope', host: 'Dave Schenk' },
    { time: '03:00', program: 'Come To The Table', host: 'Mark Kirk' },
    { time: '03:30', program: 'Cornerstone Connection', host: 'Gary Hamrick' },
    { time: '04:00', program: 'Jesus In Our Time', host: 'Doug Kinney' },
    { time: '04:30', program: 'Bread For The Broken', host: 'James Grizzle' },
    { time: '05:00', program: 'Jesus Is Real', host: 'Daniel Fusco' },
    { time: '05:30', program: 'Open The Bible', host: 'Colin Smith' },
    { time: '06:00', program: 'Light On The Hill', host: 'James Kaddis' },
    { time: '06:30', program: 'The Way of Grace', host: 'Kory Wells' },
    { time: '07:00', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '07:30', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '08:00', program: 'Real Life Radio', host: 'Jack Hibbs' },
    { time: '08:30', program: 'Sound Doctrine', host: 'Jeff Johnson' },
    { time: '09:00', program: 'Growing In The Word', host: 'Jim Jarrett' },
    { time: '09:30', program: 'Searchlight Radio', host: 'Jon Courson' },
    { time: '10:00', program: 'Bridging The Gap', host: 'Lloyd Pulley' },
    { time: '10:30', program: 'Sandy Adams Radio', host: 'Sandy Adams' },
    { time: '11:00', program: 'Hope From the Word', host: 'Bill Luebkemann' },
    { time: '11:30', program: 'The Balanced Word', host: 'Dave Rolph' },
    { time: '12:00', program: 'Step By Step', host: 'Jim Gallagher' },
    { time: '12:30', program: 'Somebody Loves You', host: 'Raul Ries' },
    { time: '13:00', program: 'Study The Word', host: 'Thom Keller' },
    { time: '13:30', program: 'Come Drink The Water', host: 'Ben Garate' },
    { time: '14:00', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '14:30', program: 'Straight From The Heart', host: 'Joe Focht' },
    { time: '15:00', program: 'Grow In Grace', host: 'Ed Rea' },
    { time: '15:30', program: 'Boldly Speaking', host: 'Ron Dozler' },
    { time: '16:00', program: 'A Moment Of Truth', host: 'Gary Clark' },
    { time: '16:30', program: 'Sound Truth', host: 'Malcolm Wild' },
    { time: '17:00', program: 'Growing Thru Grace', host: 'Jack Abeelen' },
    { time: '17:30', program: 'Chapter and Verse', host: 'Mike MacIntosh' },
    { time: '18:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '18:30', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '19:00', program: 'Under The Fig Tree', host: 'Jeff Figgs' },
    { time: '19:30', program: 'Dwelling Place', host: 'Al Pittman' },
    { time: '20:00', program: 'A Daily Walk', host: 'John Randall' },
    { time: '20:30', program: 'Renewing Your Mind', host: 'Ligonier' },
    { time: '21:00', program: 'Lamplighter Theatre', host: 'Westar Media Group' },
    { time: '22:00', program: 'Leading The Way', host: 'Michael Youssef' },
    { time: '22:30', program: 'In Spirit And Truth', host: 'JD Farag' },
    { time: '23:00', program: 'Hardwired', host: 'Jeff Wickwire' },
    { time: '23:30', program: 'God-Centered Life', host: 'Josh Moody' }
  ],

  saturday: [
    { time: '00:00', program: 'Looking To Jesus', host: 'Ray Torrey' },
    { time: '00:30', program: 'No Other Foundation', host: 'Phil McKay' },
    { time: '01:00', program: 'Knowing Him', host: 'David Halan' },
    { time: '01:30', program: 'The Sound Word', host: 'Jim Jacobson' },
    { time: '02:00', program: 'Stay Awake', host: 'Bill Henry' },
    { time: '03:00', program: 'Understanding The Times', host: 'Olive Tree Ministries' },
    { time: '04:00', program: 'An Ear To Hear', host: 'Mark Seibert' },
    { time: '04:30', program: 'Friends Of Israel', host: 'Chris Katulka' },
    { time: '05:00', program: 'Vision Beyond Borders', host: 'Patrick Klein' },
    { time: '05:30', program: 'Missions Today', host: 'Resource Global' },
    { time: '06:00', program: 'Agape Radio', host: 'Terry Reynolds' },
    { time: '06:30', program: 'The Way Of Grace', host: 'Kory Wells' },
    { time: '07:30', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '08:00', program: 'Real Life Radio', host: 'Jack Hibbs' },
    { time: '08:30', program: 'Rock With Jesus', host: 'Ray Dash' },
    { time: '09:00', program: 'The Dacus Report From PJI', host: 'Brad Dacus' },
    { time: '09:30', program: 'Real Living Today', host: 'Dr. Bob Nelson' },
    { time: '10:00', program: 'We Would See Jesus', host: 'Karen Pulley' },
    { time: '10:30', program: 'Rinse and Repeat', host: 'Carol Eskaros' },
    { time: '11:00', program: 'Grace For Today', host: 'Rob Grenier' },
    { time: '11:30', program: 'Glad News for Muslims', host: 'Samy Tanagho' },
    { time: '12:00', program: 'Looking To Jesus', host: 'Ray Torrey' },
    { time: '12:30', program: 'No Other Foundation', host: 'Phil McKay' },
    { time: '13:00', program: 'Knowing Him', host: 'David Halan' },
    { time: '13:30', program: 'The Sound Word', host: 'Jim Jacobson' },
    { time: '14:00', program: 'Stay Awake', host: 'Bill Henry' },
    { time: '15:00', program: 'Understanding The Times', host: 'Olive Tree Ministries' },
    { time: '16:00', program: 'Countdown 2 Eternity', host: 'Kaddis and Stewart' },
    { time: '16:30', program: 'Friends Of Israel', host: 'Chris Katulka' },
    { time: '17:00', program: 'Vision Beyond Borders', host: 'Patrick Klein' },
    { time: '17:30', program: 'Missions Today', host: 'Resource Global' },
    { time: '18:00', program: 'Agape Radio', host: 'Terry Reynolds' },
    { time: '18:30', program: 'Word Of Life', host: 'Richard Shork' },
    { time: '19:00', program: 'The Dacus Report From PJI', host: 'Brad Dacus' },
    { time: '19:30', program: 'The Dwelling Place', host: 'Al Pittman' },
    { time: '20:00', program: 'Rock With Jesus', host: 'Ray Dash' },
    { time: '20:30', program: 'Renewing Your Mind', host: 'Ligonier' },
    { time: '21:00', program: 'Lamplighter Theatre', host: 'Westar Media Group' },
    { time: '21:30', program: 'Real Living Today', host: 'Dr. Bob Nelson' },
    { time: '22:00', program: 'Grace For Today', host: 'Rob Grenier' },
    { time: '22:30', program: 'In Spirit And Truth', host: 'JD Farag' },
    { time: '23:00', program: 'Hardwired', host: 'Jeff Wickwire' },
    { time: '23:30', program: 'God-Centered Life', host: 'Josh Moody' }
  ],

  sunday: [
    { time: '00:00', program: 'Surety Radio', host: 'Rodney Anderson' },
    { time: '00:30', program: 'H2O Radio', host: 'Mike Morris' },
    { time: '01:00', program: 'Knowing His Word', host: 'Dennis Davis' },
    { time: '01:30', program: 'Worship Life Radio', host: 'Holland Davis' },
    { time: '02:00', program: 'Word Of The Vine', host: 'Matt Miller' },
    { time: '02:30', program: 'Simple Faith', host: 'Bill Henry' },
    { time: '03:00', program: 'Encounter The Word', host: 'Cliff Whitehead' },
    { time: '03:30', program: 'The Word Of Life', host: 'Mark Abrams' },
    { time: '04:00', program: 'Building On The Solid Rock', host: 'Troy Neeley' },
    { time: '04:30', program: 'Cherish The Love', host: 'David Massey' },
    { time: '05:00', program: 'Anchored Truth', host: 'Justin Marberry' },
    { time: '05:30', program: 'Open The Bible', host: 'Colin Smith' },
    { time: '06:00', program: 'Light On The Hill', host: 'James Kaddis' },
    { time: '06:30', program: 'Consider Your Calling', host: 'Vaughn Park' },
    { time: '07:00', program: 'Abounding Grace', host: 'Ed Taylor' },
    { time: '07:30', program: 'Impact Radio', host: 'Ryan Davis' },
    { time: '08:00', program: 'Reflecting On The Word', host: 'Gary Johnson' },
    { time: '08:30', program: 'Sound Doctrine', host: 'Jeff Johnson' },
    { time: '09:00', program: 'Growing In The Word', host: 'Jim Jarrett' },
    { time: '09:30', program: 'Word Of The Vine', host: 'Matt Miller' },
    { time: '10:00', program: 'Bridging The Gap', host: 'Lloyd Pulley' },
    { time: '10:30', program: 'At His Feet', host: 'Tom Dickerson' },
    { time: '11:00', program: 'Knowing His Word', host: 'Dennis Davis' },
    { time: '11:30', program: 'The Balanced Word', host: 'Dave Rolph' },
    { time: '12:00', program: 'Surety Radio', host: 'Rodney Anderson' },
    { time: '12:30', program: 'Somebody Loves You', host: 'Raul Ries' },
    { time: '13:00', program: 'Study The Word', host: 'Thom Keller' },
    { time: '13:30', program: 'Worship Life Radio', host: 'Holland Davis' },
    { time: '14:00', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '14:30', program: 'Simple Faith', host: 'Bill Henry' },
    { time: '15:00', program: 'Grow In Grace', host: 'Ed Rea' },
    { time: '15:30', program: 'Boldly Speaking', host: 'Ron Dozler' },
    { time: '16:00', program: 'Building On The Solid Rock', host: 'Troy Neeley' },
    { time: '16:30', program: 'Cherish The Love', host: 'David Massey' },
    { time: '17:00', program: 'The Simple Truth', host: 'Dion Cordova' },
    { time: '17:30', program: 'Consider Your Calling', host: 'Vaughn Park' },
    { time: '18:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '18:30', program: 'Word Of Life', host: 'Richard Shork' },
    { time: '19:00', program: 'Encounter The Word', host: 'Cliff Whitehead' },
    { time: '19:30', program: 'The Word of Life', host: 'Mark Abrams' },
    { time: '20:00', program: 'A Daily Walk', host: 'John Randall' },
    { time: '20:30', program: 'Renewing Your Mind', host: 'Ligonier' },
    { time: '21:00', program: 'Unshackled', host: 'Pacific Garden Mission' },
    { time: '21:30', program: 'H2O Radio', host: 'Mike Morris' },
    { time: '22:00', program: 'Leading The Way', host: 'Michael Youssef' },
    { time: '22:30', program: 'At His Feet', host: 'Tom Dickerson' },
    { time: '23:00', program: 'Hardwired', host: 'Jeff Wickwire' },
    { time: '23:30', program: 'Surety Radio', host: 'Rodney Anderson' }
  ]
};
