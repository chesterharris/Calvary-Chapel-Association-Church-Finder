// Copied 2026-12-31 from the station's OWN schedule file,
// https://kczncitizenradio.org/js/schedule.js - the file its website reads to
// fill in "On the air now / Next on air" in the visitor's browser (the site
// makes no now-playing requests at all; Larry and Claude confirmed this by
// watching the page's network traffic). Because the website's own box is
// computed from exactly this data, copying it makes the app match what the
// station's site shows. All times are Central Time (America/Chicago). The
// source says "a program lasts until the next one starts", which is how every
// publishedschedule station here works.
//
// Structure of the source, and how it maps:
// - WEEKDAY is "Monday to Thursday"; FRIDAY_CHANGES was empty ({}), so Friday
//   is identical. One `weekday` list, no weekdayOverridesByDay.
// - Saturday and Sunday use one 6-hour block repeated 4 times (0:00, 6:00,
//   12:00, 18:00 offsets). The same 4 x 10 entries are written out for both
//   days, in the source's order.
// - Hosts come from the source's HOSTS table. Two programs have no host
//   (Strengthened by Grace Radio Live!, Pastor's Perspective - unused), so
//   host is ''. "Chapter and Verse" is the source's spelling (the old live
//   feed said "Chapter & Verse").
//
// To re-check: open the source file in a browser and compare; it is the only
// file the station edits when the schedule changes (its own header says so).

const WEEKDAY_SCHEDULE = [
    { time: '00:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '00:30', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '01:00', program: 'Chapter and Verse', host: 'Mike MacIntosh' },
    { time: '01:30', program: 'The Balanced Word', host: 'Dave Rolph' },
    { time: '02:00', program: 'Larger Than Life', host: 'Ron Hindt' },
    { time: '02:30', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '03:00', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '03:30', program: 'On The Level', host: 'Pancho Juarez' },
    { time: '04:00', program: 'A New Beginning', host: 'Greg Laurie' },
    { time: '04:30', program: 'Chapter and Verse', host: 'Mike MacIntosh' },
    { time: '05:00', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '05:30', program: 'Truth For A Change', host: 'Robert Bigouette' },
    { time: '06:00', program: 'Enduring Word', host: 'David Guzik' },
    { time: '06:30', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '07:00', program: 'Living in Christ', host: 'Bob Hoekstra' },
    { time: '07:30', program: 'Riverview Radio', host: 'Ed Hernandez' },
    { time: '08:00', program: 'SearchLight', host: 'Jon Courson' },
    { time: '08:30', program: 'Chapter and Verse', host: 'Mike MacIntosh' },
    { time: '09:00', program: 'Strengthened by Grace', host: 'Abraham Moreno' },
    { time: '09:30', program: 'A New Beginning', host: 'Greg Laurie' },
    { time: '10:00', program: 'Chapter by Chapter', host: 'Sandy Adams' },
    { time: '10:30', program: 'Truth For A Change', host: 'Robert Bigouette' },
    { time: '11:00', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '11:30', program: 'Shelter From The Storm', host: 'Rod Carver' },
    { time: '12:00', program: 'Chapter by Chapter', host: 'Sandy Adams' },
    { time: '12:30', program: 'The Balanced Word', host: 'Dave Rolph' },
    { time: '13:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '13:30', program: 'Strengthened by Grace', host: 'Abraham Moreno' },
    { time: '14:00', program: 'Larger Than Life', host: 'Ron Hindt' },
    { time: '14:30', program: 'According To The Scriptures', host: 'Damian Kyle' },
    { time: '15:00', program: 'Enduring Word', host: 'David Guzik' },
    { time: '15:30', program: 'On The Level', host: 'Pancho Juarez' },
    { time: '16:00', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '16:30', program: 'Strengthened by Grace', host: 'Abraham Moreno' },
    { time: '17:00', program: 'The Daily Anchor', host: 'Abraham Moreno' },
    { time: '18:00', program: 'SearchLight', host: 'Jon Courson' },
    { time: '18:30', program: 'Truth For Life', host: 'Alistair Begg' },
    { time: '19:00', program: 'Riverview Radio', host: 'Ed Hernandez' },
    { time: '19:30', program: 'Strengthened by Grace', host: 'Abraham Moreno' },
    { time: '20:00', program: 'Enduring Word', host: 'David Guzik' },
    { time: '20:30', program: 'Shelter From The Storm', host: 'Rod Carver' },
    { time: '21:00', program: 'Truth For A Change', host: 'Robert Bigouette' },
    { time: '21:30', program: 'On The Level', host: 'Pancho Juarez' },
    { time: '22:00', program: 'Chapter by Chapter', host: 'Sandy Adams' },
    { time: '22:30', program: 'Strengthened by Grace', host: 'Abraham Moreno' },
    { time: '23:00', program: 'Chapter and Verse', host: 'Mike MacIntosh' },
    { time: '23:30', program: 'A Sure Foundation', host: 'David Rosales' }
];

const WEEKEND_SCHEDULE = [
    { time: '00:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '00:30', program: 'Boldly Speaking', host: 'Ron Dozler' },
    { time: '01:00', program: 'Live With Ryan Ries', host: 'Ryan Ries' },
    { time: '02:00', program: 'Strengthened by Grace Radio Live!', host: '' },
    { time: '03:00', program: 'H2O Radio', host: 'Mike Morris' },
    { time: '03:30', program: 'Surfing The Word', host: 'Steve Rex' },
    { time: '04:00', program: 'Building On Solid Rock', host: 'Troy Neeley' },
    { time: '04:30', program: 'Knowing His Word', host: 'Dennis Davis' },
    { time: '05:00', program: 'Agape Radio', host: 'Terry Reynolds' },
    { time: '05:30', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '06:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '06:30', program: 'Boldly Speaking', host: 'Ron Dozler' },
    { time: '07:00', program: 'Live With Ryan Ries', host: 'Ryan Ries' },
    { time: '08:00', program: 'Strengthened by Grace Radio Live!', host: '' },
    { time: '09:00', program: 'H2O Radio', host: 'Mike Morris' },
    { time: '09:30', program: 'Surfing The Word', host: 'Steve Rex' },
    { time: '10:00', program: 'Building On Solid Rock', host: 'Troy Neeley' },
    { time: '10:30', program: 'Knowing His Word', host: 'Dennis Davis' },
    { time: '11:00', program: 'Agape Radio', host: 'Terry Reynolds' },
    { time: '11:30', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '12:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '12:30', program: 'Boldly Speaking', host: 'Ron Dozler' },
    { time: '13:00', program: 'Live With Ryan Ries', host: 'Ryan Ries' },
    { time: '14:00', program: 'Strengthened by Grace Radio Live!', host: '' },
    { time: '15:00', program: 'H2O Radio', host: 'Mike Morris' },
    { time: '15:30', program: 'Surfing The Word', host: 'Steve Rex' },
    { time: '16:00', program: 'Building On Solid Rock', host: 'Troy Neeley' },
    { time: '16:30', program: 'Knowing His Word', host: 'Dennis Davis' },
    { time: '17:00', program: 'Agape Radio', host: 'Terry Reynolds' },
    { time: '17:30', program: 'A Sure Foundation', host: 'David Rosales' },
    { time: '18:00', program: 'The Word For Today', host: 'Chuck Smith' },
    { time: '18:30', program: 'Boldly Speaking', host: 'Ron Dozler' },
    { time: '19:00', program: 'Live With Ryan Ries', host: 'Ryan Ries' },
    { time: '20:00', program: 'Strengthened by Grace Radio Live!', host: '' },
    { time: '21:00', program: 'H2O Radio', host: 'Mike Morris' },
    { time: '21:30', program: 'Surfing The Word', host: 'Steve Rex' },
    { time: '22:00', program: 'Building On Solid Rock', host: 'Troy Neeley' },
    { time: '22:30', program: 'Knowing His Word', host: 'Dennis Davis' },
    { time: '23:00', program: 'Agape Radio', host: 'Terry Reynolds' },
    { time: '23:30', program: 'A Sure Foundation', host: 'David Rosales' }
];

export const KCZN_SCHEDULE = {
  timezone: 'America/Chicago',
  weekday: WEEKDAY_SCHEDULE,
  saturday: WEEKEND_SCHEDULE,
  sunday: WEEKEND_SCHEDULE,
};
