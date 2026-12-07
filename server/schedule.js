// Exam schedule from the uploaded student list: each candidate's exam date and time slot, plus where they come from
// (centre, state, district, city, zone, college, admissions manager, course, PIN code).
const { all, get } = require('./db');

// Header patterns of the optional schedule/profile columns, checked before the name column ("EXAM CENTER COLLEGE
// NAME", "MANAGER NAME" and "INTER COLLEGE NAME" must not be taken for the student's name).
const PROFILE_COLS = {
  exam_date: /\bdate/i, // a word starting with "date", so "Candidate name" is not taken for it
  exam_slot: /^\s*(time|timing|slot|session|batch)\b/i,
  centre: /cent(er|re)|venue/i,
  state: /^\s*state\b/i,
  district: /district/i,
  city: /^\s*city\b/i,
  zone: /^\s*zone\b|region/i,
  college: /college|school/i,
  manager: /manager\s*name|^\s*manager\s*$|counsell?or/i,
  course: /^\s*course|programme|program\b/i,
  pincode: /pin\s*code|^\s*pin\s*$|postal|zip/i,
};
// Columns that look like a profile column but are not (birth date, centre address, manager phone / id).
const NOT_PROFILE = /birth|dob|address|ph\.?\s*no|phone|mobile|empl|\bid\b/i;

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => {
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 2020 && y <= 2100 ? `${y}-${pad(m)}-${pad(d)}` : '';
};
// Exam date from a cell: an Excel date number (46362), 2026-12-06, 06-12-2026, 6/12/2026, 06.12.26, 6 Dec 2026,
// Dec 6, 2026 or 06-Dec-2026. Day before month (Indian order). '' when it cannot be read.
function parseExamDate(cell) {
  const s = String(cell || '').trim();
  if (!s) return '';
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86400e3);
    return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
  if (m) return ymd(+m[3], +m[2], +m[1]);
  m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s-]*([a-z]{3})[a-z]*[\s,.-]*(\d{2,4})/i);
  if (m && MONTHS[m[2].toLowerCase()]) return ymd(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  m = s.match(/^([a-z]{3})[a-z]*[\s.-]*(\d{1,2})(?:st|nd|rd|th)?[\s,]+(\d{2,4})/i);
  if (m && MONTHS[m[1].toLowerCase()]) return ymd(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
  return '';
}
// Time slot as written ("10:00 AM TO 01:00 PM"); an Excel time fraction (0.4166) becomes "10:00 AM".
function cleanSlot(cell) {
  const s = String(cell || '').trim().replace(/\s+/g, ' ');
  if (/^0?\.\d+$/.test(s)) {
    const mins = Math.round(Number(s) * 1440);
    const h = Math.floor(mins / 60) % 24, mm = mins % 60;
    return `${pad(((h + 11) % 12) + 1)}:${pad(mm)} ${h < 12 ? 'AM' : 'PM'}`;
  }
  // "02.00 PM to 05.00 PM" and "2:00 pm - 5:00 pm" are written the same way as "02:00 PM – 05:00 PM".
  return s.replace(/\s*(\bto\b|\s-\s|–)\s*/i, ' – ')
    .replace(/\b(\d{1,2})[.:](\d{2})\s*([ap])\.?\s*m\b\.?/gi, (_, h, mm, ap) => `${pad(h)}:${mm} ${ap.toUpperCase()}M`).slice(0, 60);
}
const clean = (cell, max = 120) => String(cell || '').trim().replace(/\s+/g, ' ').slice(0, max);

const istToday = () => new Date(Date.now() + 330 * 60e3).toISOString().slice(0, 10);
const fmtDay = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : 'No date');

// The schedule of one exam: per date, time slot and centre, the candidates listed and what they did.
function scheduleOf(testId) {
  const now = new Date().toISOString();
  const today = istToday();
  return all(`SELECT s.exam_date day, COALESCE(NULLIF(s.exam_slot, ''), '') slot, COALESCE(NULLIF(s.centre, ''), '') centre,
      COUNT(*) listed, COALESCE(SUM(s.reg_ip IS NOT NULL), 0) registered, COALESCE(SUM(a.id IS NOT NULL), 0) started,
      COALESCE(SUM(a.status = 'in_progress' AND a.deadline_at > ?), 0) writing, COALESCE(SUM(a.status = 'submitted'), 0) submitted,
      COALESCE(SUM(a.submit_reason LIKE '%violation%'), 0) auto_submitted, COALESCE(SUM(s.spot = 1), 0) spot,
      AVG(CASE WHEN a.status = 'submitted' THEN a.score END) avg_score, MAX(CASE WHEN a.status = 'submitted' THEN a.score END) top_score
    FROM students s LEFT JOIN attempts a ON a.student_id = s.id
    WHERE s.test_id = ? AND s.revoked = 0 GROUP BY day, slot, centre ORDER BY day IS NULL, day, slot, centre`, now, testId)
    .map((r) => ({ ...r, label: fmtDay(r.day), absent: r.day && r.day < today ? r.listed - r.started : 0,
      status: !r.day ? 'unscheduled' : r.day < today ? 'past' : r.day === today ? 'today' : 'upcoming',
      avg_score: r.avg_score === null ? null : Math.round(r.avg_score * 100) / 100 }));
}

// Exams coming up (today onwards): scheduled candidates per date / exam / slot, and exams whose window opens then.
function upcoming(days = 7) {
  const today = istToday();
  const until = new Date(Date.parse(`${today}T00:00:00Z`) + days * 86400e3).toISOString().slice(0, 10);
  const listed = all(`SELECT s.exam_date day, t.id test_id, t.name, t.exam_code, t.status, COALESCE(NULLIF(s.exam_slot, ''), '') slot,
      COUNT(*) candidates, COALESCE(SUM(EXISTS (SELECT 1 FROM attempts a WHERE a.student_id = s.id)), 0) started
    FROM students s JOIN tests t ON t.id = s.test_id
    WHERE s.exam_date >= ? AND s.exam_date <= ? AND s.revoked = 0 AND t.hidden = 0 GROUP BY day, t.id, slot ORDER BY day, t.id, slot`, today, until);
  const windows = all(`SELECT t.id test_id, t.name, t.exam_code, t.status, t.start_at, t.end_at, t.registration_mode,
      (SELECT COUNT(*) FROM students s WHERE s.test_id = t.id) candidates
    FROM tests t WHERE t.hidden = 0 AND t.status IN ('live', 'scheduled', 'draft') AND t.end_at IS NOT NULL AND t.end_at >= ?
      AND NOT EXISTS (SELECT 1 FROM students s WHERE s.test_id = t.id AND s.exam_date IS NOT NULL) ORDER BY t.start_at`, new Date().toISOString());
  return { today, listed: listed.map((r) => ({ ...r, label: fmtDay(r.day) })), windows };
}

// Times of a slot in minutes after midnight: "10:00 AM – 01:00 PM" -> [600, 780]. Also reads "10: 00 AM",
// "10.00.AM" and "10AM – 1PM". [] when no time can be read.
function slotTimes(slot) {
  return [...String(slot || '').matchAll(/(\d{1,2})(?:\s*[:.]\s*(\d{2}))?\s*\.?\s*([ap])\.?\s*m\b/gi)]
    .map((m) => ((+m[1] % 12) + (/p/i.test(m[3]) ? 12 : 0)) * 60 + Number(m[2] || 0));
}
// Minutes before the slot start from which a candidate may log in (reporting time).
const SLOT_EARLY_MIN = Number(process.env.SLOT_EARLY_MIN || 30);
const hhmm = (min) => { const h = Math.floor(min / 60), mm = min % 60; return `${pad(((h + 11) % 12) + 1)}:${pad(mm)} ${h < 12 ? 'AM' : 'PM'}`; };

const istNowMin = () => { const ist = new Date(Date.now() + 330 * 60e3); return ist.getUTCHours() * 60 + ist.getUTCMinutes(); };
const hmMin = (s) => { const m = String(s || '').match(/^(\d{2}):(\d{2})$/); return m ? +m[1] * 60 + +m[2] : null; };
// Daily exam hours (tests.daily_from / daily_to, India time): the same for candidates in India and abroad.
function hoursMessage(test) {
  const from = hmMin(test.daily_from), to = hmMin(test.daily_to);
  if (from === null || to === null || from >= to) return null;
  const now = istNowMin();
  const span = `${hhmm(from)} to ${hhmm(to)} IST`;
  if (now < from) return `The exam opens at ${hhmm(from)} India time (IST). Exam hours: ${span}. Please come back then.`;
  if (now >= to) return `Today's exam hours are over (${span}). Please come back tomorrow from ${hhmm(from)} India time (IST).`;
  return null;
}

// May this listed candidate register / start now? (tests.date_gate) Not before the exam date, and on any day only
// within the time slot: from the slot start (less the reporting time) to the slot end, so nobody writes at night,
// early in the morning or after the slot. A candidate who has already started (or was reopened) may always resume.
function gateMessage(test, student) {
  if (student && get('SELECT 1 FROM attempts WHERE student_id = ?', student.id)) return null;
  const hours = hoursMessage(test);
  if (hours) return hours;
  if (!test.date_gate || !student || !student.exam_date) return null;
  if (student.exam_date > istToday()) {
    return `Your exam is scheduled on ${fmtDay(student.exam_date)}${student.exam_slot ? `, ${student.exam_slot}` : ''}. Please come back on that day.`;
  }
  const [start, end] = slotTimes(student.exam_slot);
  if (start === undefined) return null;
  const nowMin = istNowMin();
  const opens = Math.max(0, start - SLOT_EARLY_MIN);
  if (nowMin < opens) return `Your exam starts at ${hhmm(start)} (${student.exam_slot}). You can log in from ${hhmm(opens)}. Please come back then.`;
  if (end !== undefined && end > start && nowMin >= end) {
    return `The time for your exam slot (${student.exam_slot}) is over. If you missed your exam, please contact your KL admissions manager.`;
  }
  return null;
}

const hasSchedule = (testId) => !!get('SELECT 1 FROM students WHERE test_id = ? AND exam_date IS NOT NULL LIMIT 1', testId);

module.exports = { PROFILE_COLS, NOT_PROFILE, parseExamDate, cleanSlot, clean, scheduleOf, upcoming, gateMessage, hoursMessage, slotTimes, istToday, fmtDay, hasSchedule };
