// The activity log, for a super admin.
//
//   GET /api/activity            the page, with filters
//   GET /api/activity/filters    who appears in it, and what kinds of action
//
// Guarded by requireSuperAdmin. With sign-in switched off there is nobody to
// check, so the guard waves everything through — which is the same bargain
// the rest of the app makes under AUTH_DISABLED, and the banner says so.
const express = require('express');
const router = express.Router();

const activity = require('../models/activity');
const { attachUser, requireAuth, requireSuperAdmin } = require('../auth/middleware');
const { formatInstant, zoneLabel } = require('../lib/localTime');

router.use(attachUser, requireAuth, requireSuperAdmin);

const when = (d) => (d instanceof Date ? d : new Date(d));

function row(r) {
  const at = when(r.created_at);
  return {
    id: r.id,
    // Who, as the row recorded it — not a join that may no longer resolve.
    who: r.user_name || r.user_email || 'Unknown',
    email: r.user_email || null,
    userId: r.user_id || null,
    action: r.action,
    // Which account it happened in. Null for the handful of rows recorded
    // before anybody's account was known, such as a sign-in that failed.
    account: r.account_name || null,
    accountId: r.account_id || null,
    summary: r.summary || `${r.method || ''} ${r.path || ''}`.trim(),
    method: r.method || null,
    path: r.path || null,
    statusCode: r.status_code || null,
    // A failed request is the interesting one, so it is marked rather than
    // left to be spotted in a column of numbers.
    failed: Boolean(r.status_code && r.status_code >= 400),
    detail: r.detail || null,
    ip: r.ip || null,
    // The instant, for anything that needs to compute with it, and the
    // reader's version of the same moment. `at` stays UTC because an ISO
    // string with a Z on it is unambiguous; `atLabel` is the one a person
    // reads, so it is in the deployment's own timezone — see lib/localTime.
    at: at.toISOString(),
    atLabel: formatInstant(at)
  };
}

// Everything that reaches this router has already passed requireSuperAdmin,
// so the reader is whoever runs the deployment rather than one company's
// administrator. The log is therefore not narrowed to their own account:
// scoping it there made the page empty for an admin who belongs to no
// account, and silently hid every other account from one who does.
//
// `?account=` narrows it when the question is about one of them.
const asked = (req) => (req.query.account ? Number(req.query.account) : null);

router.get('/', async (req, res) => {
  const accountId = asked(req);
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const rows = await activity.list(accountId, {
      limit: limit + 1,
      before: req.query.before || null,
      userId: req.query.userId || null,
      action: req.query.action || null,
      days: req.query.days || null,
      q: req.query.q || null
    });
    // One more than asked for, so "there is another page" is known rather
    // than guessed from a full page.
    const more = rows.length > limit;
    // Named on the response rather than assumed by the page, so a reader
    // who crops the header out of a screenshot can still be told what the
    // numbers mean when they ask.
    res.json({ events: rows.slice(0, limit).map(row), more, zone: zoneLabel() });
  } catch (err) {
    console.error('[activity] list failed:', err.message);
    res.status(500).json({ error: 'Could not read the activity log.' });
  }
});

router.get('/filters', async (req, res) => {
  const accountId = asked(req);
  try {
    const [actors, kinds, accounts] = await Promise.all([
      activity.actors(accountId), activity.kinds(accountId), activity.accounts()
    ]);
    res.json({
      actors: actors.map((a) => ({
        userId: a.user_id, label: a.name || a.email || `User ${a.user_id}`, events: Number(a.events)
      })),
      // Always every account, whichever one is being looked at, or choosing
      // one would be a door that locks behind you.
      accounts: accounts.map((a) => ({
        accountId: a.account_id, label: a.name || `Account ${a.account_id}`, events: Number(a.events)
      })),
      // Grouped to the part before the first dot, so the filter offers
      // "recharge" rather than nine separate recharge actions.
      kinds: [...new Set(kinds.map((k) => String(k.action).split('.')[0]))].sort()
        .map((k) => ({ value: k, label: k }))
    });
  } catch (err) {
    console.error('[activity] filters failed:', err.message);
    res.status(500).json({ error: 'Could not read the activity log.' });
  }
});

module.exports = router;
