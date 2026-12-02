// Printing a stored instant for a person to read.
//
// Every column in this database that carries a time of day is an instant:
// a DATETIME written by the database's own clock, which on this deployment
// runs in UTC. Printing one with toISOString() therefore showed a Malaysian
// reader a time eight hours behind the one they remember — and, for anything
// done between midnight and 8am, the wrong date as well, because 01:00 on the
// 2nd is 17:00 on the 1st in UTC. On an audit log that second part is what
// actually misleads: the row is filed under a day the work did not happen on.
//
// So instants are formatted in one stated timezone. Not UTC, and deliberately
// not whatever zone the reader's browser happens to be in either: a fixed zone
// is what makes two people comparing the same page — or one of them comparing
// a screenshot of it — read the same numbers. The screenshot is not a
// hypothetical. This bug was found from one, and a per-browser time with the
// zone named only in a column header would have survived the crop.
//
// APP_TIMEZONE overrides it for a deployment outside Malaysia. An unusable
// value falls back rather than throwing: a log that prints the wrong zone is
// a complaint, a log that cannot render is an outage.
//
// ── What must NOT come through here ──
//
// Date-only values. A DATE column has no instant behind it — a bill dated the
// 1st is dated the 1st in every timezone on earth — and mysql2 hands those
// over as a Date at UTC midnight. Shifting one by an offset is exactly how a
// bill dated the 1st starts displaying as the 30th. viewModel's shortDate()
// reads those with getUTC* on purpose, and should go on doing so.

const DEFAULT_TIMEZONE = 'Asia/Kuala_Lumpur';

function usable(tz) {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

const wanted = process.env.APP_TIMEZONE || DEFAULT_TIMEZONE;
const TIMEZONE = usable(wanted) ? wanted : DEFAULT_TIMEZONE;

if (TIMEZONE !== wanted) {
  console.warn(`[localTime] APP_TIMEZONE="${wanted}" is not a timezone this `
    + `system knows; showing times in ${DEFAULT_TIMEZONE} instead.`);
}

// hourCycle rather than hour12:false, which renders midnight as "24:00" on
// some ICU builds and would put every overnight row an apparent day late.
const FIELDS = {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit'
};

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE, hourCycle: 'h23', ...FIELDS
});

function toDate(value) {
  if (value == null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function partsOf(date) {
  const out = {};
  for (const p of formatter.formatToParts(date)) out[p.type] = p.value;
  return out;
}

// "2026-12-02 08:45", or null for anything that is not a time. Callers decide
// what an absent time should read as, because "—" in a table and "" in a CSV
// are not the same answer.
function formatInstant(value, { seconds = false } = {}) {
  const d = toDate(value);
  if (!d) return null;
  const p = partsOf(d);
  const stamp = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  return seconds ? `${stamp}:${p.second}` : stamp;
}

// Just the clock part, for a row whose date is already shown beside it.
function formatTime(value) {
  const d = toDate(value);
  if (!d) return null;
  const p = partsOf(d);
  return `${p.hour}:${p.minute}`;
}

// The calendar fields of an instant, as that timezone sees them: numbers for
// year/month/day, strings for hour/minute so they keep their leading zero.
// For callers that present a date in their own house style rather than ISO —
// presentation belongs in the view model, timezone belongs here.
function zonedParts(value) {
  const d = toDate(value);
  if (!d) return null;
  const p = partsOf(d);
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: p.hour, minute: p.minute, second: p.second
  };
}

// "GMT+8", for the UI to print next to a column of times so the page says
// which zone it means. Read for the given moment rather than cached, because
// a timezone that observes DST does not answer this the same way all year —
// Malaysia does not, but a deployment that sets APP_TIMEZONE might.
function zoneLabel(at = new Date()) {
  // Coerced, because Intl takes a Date or a number and silently turns an ISO
  // string into NaN — and a caller holding one of those is the normal case.
  const when = toDate(at) || new Date();
  try {
    const f = new Intl.DateTimeFormat('en', { timeZone: TIMEZONE, timeZoneName: 'shortOffset' });
    const found = f.formatToParts(when).find((p) => p.type === 'timeZoneName');
    if (found?.value) return found.value;
  } catch {
    // shortOffset wants Node 17+. Fall through to the zone's own name, which
    // is longer but never wrong.
  }
  return TIMEZONE;
}

module.exports = { TIMEZONE, formatInstant, formatTime, zonedParts, zoneLabel };
