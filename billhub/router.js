// Bills module API. Everything is scoped to the logged-in user's account.
//
//   GET  /api/bills                 -> { stats, statusTabs, rows, metaText, banner, entities }
//   GET  /api/bills/entities        -> connected orgs, for the entity filter
//   GET  /api/bills/contacts        -> distinct suppliers, for the Contact filter
//        ?entities=a,b                 narrowed to those organisations
//   GET  /api/bills/:id             -> one bill, with its Xero line items
//   POST /api/bills/:id/submit      -> DRAFT      -> SUBMITTED in Xero
//   POST /api/bills/:id/approve     -> SUBMITTED  -> AUTHORISED in Xero
//   POST /api/bills/bulk            -> the same two actions over a selection
//   POST /api/bills/sync            -> pull from Xero now
//   GET  /api/bills/sync/status     -> per-org sync state
const express = require('express');
const grantSource = require('../lib/grantSource');
const router = express.Router();

const bills = require('../models/bills');
const contactGroups = require('../models/contactGroups');
const entities = require('../models/entities');
const syncState = require('../models/syncState');
const vm = require('./viewModel');
const sync = require('./sync');
const xero = require('../lib/xero');
const accounts = require('../models/accounts');
const { attachUser, requireAuth } = require('../auth/middleware');

router.use(attachUser, requireAuth);

function needAccount(req, res) {
  if (!req.user.account_id) { res.status(400).json({ error: 'This user has no account.' }); return null; }
  return req.user.account_id;
}

// A Xero authorisation failure is not an app-session failure. Passing Xero's 401
// straight through would make the browser think the user had been signed out and
// bounce them to the login page, when what they actually need is to reconnect
// Xero. 424 keeps the two apart, and the flag tells the client which to say.
// The label for money on screen: the organisations' own base currency, or
// nothing at all when they disagree — see models/entities.currencyFor.
async function currencyFor(req) {
  const connAccountId = await grantSource.connectionsAccountId(req.user.account_id);
  return entities.currencyFor(req.user.account_id, connAccountId);
}

function fail(res, err, fallback = 500) {
  const xeroAuth = err.statusCode === 401;
  res.status(xeroAuth ? 424 : (err.statusCode || fallback))
     .json({ error: err.message, ...(xeroAuth ? { needsXeroReconnect: true } : {}) });
}

// Turn a request's parameters into the filter object the model understands.
//
// Reads a query string or a JSON body indifferently, because the same filter
// arrives both ways — see the POST beside the list route for why.
function filtersFrom(query) {
  const tenantIds = Array.isArray(query.entities)
    ? query.entities.map((s) => String(s).trim()).filter(Boolean)
    : String(query.entities || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    status: query.status || 'all',
    tenantIds,
    // Tenant ids are GUIDs so they travel comma-joined; supplier names are
    // not, and "A TO Z CARPET & FURNISHINGS, SDN BHD" would split in two. So
    // contacts arrive as repeated ?contact= parameters instead.
    contact: [].concat(query.contact || []).map(String).filter(Boolean),
    // One Xero contact group, by name. Single rather than several: the
    // question is "show me the landlords", and two groups at once is an
    // intersection or a union with no way to say which was meant.
    group: query.group || null,
    search: query.q || null,
    amountFrom: query.amountFrom || null,
    amountTo: query.amountTo || null,
    dateType: query.dateType || null,   // bill | due | paid | (unset = any)
    dateFrom: query.dateFrom || null,
    dateTo: query.dateTo || null
  };
}

// An upper bound on the WHERE clause, well past any real selection — the
// largest contact list in this deployment is about thirteen hundred.
//
// Refused rather than truncated. Quietly dropping the contacts past a limit
// would answer with fewer bills than there are, and a short list of bills is
// the one wrong answer this screen must never give: nobody can tell by
// looking that something is missing from it.
const MAX_CONTACT_FILTER = 5000;

async function listBills(req, res, params) {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const filters = filtersFrom(params);
    if (filters.contact.length > MAX_CONTACT_FILTER) {
      return res.status(400).json({
        error: `That is ${filters.contact.length} suppliers in one filter, past the ${MAX_CONTACT_FILTER} this can ask for at once. Narrow it with the entity or date filters.`
      });
    }
    const limit = Math.min(Number(params.limit) || 100, 500);
    const offset = Math.max(Number(params.offset) || 0, 0);
    // Unknown column names fall back to the default rather than erroring: a
    // stale bookmark should show you bills, not a 400.
    const sort = bills.SORTS[params.sort] ? params.sort : 'date';
    const dir = String(params.dir).toLowerCase() === 'asc' ? 'asc' : 'desc';

    const wazzocrAccountId = await grantSource.connectionsAccountId(accountId);
    const [rows, meta, counts, stats, entityRows, lastSynced] = await Promise.all([
      bills.list(accountId, wazzocrAccountId, filters, { limit, offset, sort, dir }),
      bills.listMeta(accountId, filters),
      bills.tabCounts(accountId, filters),
      bills.stats(accountId, filters),
      entities.listByAccount(accountId, wazzocrAccountId),
      syncState.lastSyncedAt(accountId)
    ]);

    const cur = await currencyFor(req);
    const currency = cur.symbol;
    const bannerData = vm.banner(stats, { currency });

    res.json({
      stats: vm.statCards(stats, currency),
      statusTabs: vm.statusTabs(counts),
      rows: rows.map(vm.billRow),
      metaText: vm.metaText(meta, entityRows.length, currency),
      bannerHead: bannerData?.head || '',
      bannerTail: bannerData?.tail || '',
      hasBanner: Boolean(bannerData),
      entities: entityRows.map((e) => ({
        code: e.code, short: e.short_name, tenantId: e.xero_tenant_id,
        inDefaultView: e.in_default_view == null ? true : Boolean(e.in_default_view)
      })),
      entityCount: entityRows.length,
      // A filter nobody chose has to say so, or the first question is "where
      // did that company's bills go" — the same complaint the Xero
      // organisations toggle used to earn. Only when it is actually acting:
      // naming an entity turns it off.
      defaultViewNote: filters.tenantIds.length ? null : (() => {
        const out = entityRows.filter((e) => e.in_default_view === 0);
        if (!out.length) return null;
        return `${out.length} organisation${out.length === 1 ? ' is' : 's are'} not in the default view`
          + ` (${out.map((e) => e.code).join(', ')}). Choose ${out.length === 1 ? 'it' : 'them'}`
          + ' in the Xero entity filter to see those bills.';
      })(),
      currency,
      currencyNote: cur.mixed
        ? `Your organisations report in ${cur.mixed.join(' and ')}. Totals below add them together — filter to one entity for a figure you can rely on.`
        : null,
      lastSyncedAt: lastSynced,
      page: { limit, offset, total: meta.count, hasMore: offset + rows.length < meta.count, sort, dir }
    });
  } catch (err) {
    console.error('[bills] list failed:', err.message);
    fail(res, err);
  }
}

router.get('/', (req, res) => listBills(req, res, req.query));

// The same list, with the filter in the body.
//
// A URL cannot hold a large selection of suppliers. Ayu Borneo have a contact
// per premises, so "every Tenaga Nasional account" is a couple of hundred
// names, and at about fifty characters each once encoded that is nine
// kilobytes of query string — past nginx's 8k header buffer, which refuses it
// with a 414 before Node sees the request at all. Raising that buffer only
// moves the number at which the same thing happens again.
//
// A POST is the honest shape for a filter too big to be a URL. It reads
// rather than writes, so it is a sibling of the GET and not a replacement:
// ordinary requests stay GETs, and the browser falls back to this only when
// the query string it has built is too long to send.
router.post('/search', (req, res) => listBills(req, res, req.body || {}));

// Rename an organisation's code, or take it out of Bills Hub entirely. Excluding
// one stops it being synced and hides it everywhere — the soft counterpart to
// XERO_TENANT_ALLOWLIST, which is the hard guard on writes.
router.patch('/entities/:tenantId', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const n = await entities.update(accountId, req.params.tenantId, req.body || {});
    if (!n) return res.status(404).json({ error: 'That organisation is not in Bills Hub.' });
    const wazzocrAccountId = await grantSource.connectionsAccountId(accountId);
    const all = await entities.listByAccount(accountId, wazzocrAccountId, { includedOnly: false });
    const row = all.find((e) => e.xero_tenant_id === req.params.tenantId);
    res.json({
      ok: true,
      entity: row && {
        tenantId: row.xero_tenant_id, code: row.code, short: row.short_name,
        included: Boolean(row.included),
        inDefaultView: row.in_default_view == null ? true : Boolean(row.in_default_view),
        name: row.tenant_name
      }
    });
  } catch (err) { fail(res, err); }
});

// The entity list on its own, for the filter dropdown and the assign dialogs.
router.get('/entities', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    // ?all=true also returns the organisations that have been excluded, so an
    // admin screen can show what is being left out.
    const connAccountId = await grantSource.connectionsAccountId(accountId);
    const rows = await entities.listByAccount(accountId, connAccountId,
      { includedOnly: req.query.all !== 'true' });
    const cur = await entities.currencyFor(accountId, connAccountId);
    res.json({
      entities: rows.map((e) => ({
        tenantId: e.xero_tenant_id,
        code: e.code,
        short: e.short_name,
        name: e.tenant_name,
        baseCurrency: e.base_currency || null,
        included: e.included == null ? true : Boolean(e.included),
        inDefaultView: e.in_default_view == null ? true : Boolean(e.in_default_view),
        needsReconnect: Boolean(e.needs_reconnect)
      })),
      // Everything the organisations panel needs, in one call.
      currency: { code: cur.code, symbol: cur.symbol, mixed: cur.mixed },
      grantSource: grantSource.MODE,
      canConnectHere: !grantSource.BORROWED,
      manageAt: grantSource.BORROWED && process.env.WAZZOCR_URL
        ? `${process.env.WAZZOCR_URL.replace(/\/$/, '')}/account.html`
        : null
    });
  } catch (err) {
    fail(res, err);
  }
});

// The Xero contact groups in scope, for the Bills list's Group filter.
//
// Counts are contacts, not bills: somebody replacing a spreadsheet of a
// hundred landlords wants to see that a hundred of them are in the group
// before they trust the filter.
router.get('/groups', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const tenantIds = String(req.query.entities || '').split(',').map((x) => x.trim()).filter(Boolean);
    const rows = await contactGroups.names(accountId, tenantIds);
    res.json({ groups: rows.map((r) => ({ name: r.name, count: Number(r.n) })) });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/contacts', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    // Same shape the bills list takes, so one entity selection drives both.
    const tenantIds = String(req.query.entities || '').split(',').map((x) => x.trim()).filter(Boolean);
    const rows = await bills.contacts(accountId, tenantIds);
    res.json({ contacts: rows.map((r) => ({ name: r.name, count: Number(r.n) })) });
  } catch (err) {
    fail(res, err);
  }
});

// ── Sync ────────────────────────────────────────────────────────────────────

router.post('/sync', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const full = req.body?.full === true || req.query.full === 'true';
    const result = await sync.syncAccount(accountId, { full });
    res.json(result);
  } catch (err) {
    console.error('[bills] sync failed:', err.message);
    fail(res, err);
  }
});

// Pull only if the data has gone stale, and do not make the caller wait for
// it. Opening the tab should give you current figures without turning every
// page load into forty-one organisations' worth of Xero calls — so this is
// what the UI asks on load, and the answer is usually "no, it is fresh".
router.post('/sync/if-stale', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const minutes = Number(process.env.SYNC_STALE_MINUTES || 10);
    const [last, age] = await Promise.all([
      syncState.lastSyncedAt(accountId),
      syncState.minutesSinceSync(accountId)
    ]);
    // Never synced at all counts as stale; so does a clock that has slipped
    // backwards, since the alternative is never syncing again.
    const stale = age == null || age >= minutes;
    const running = sync.isRunning(accountId);

    if (stale && !running) {
      // Deliberately not awaited: the page is waiting on this response, and a
      // sync of every organisation takes about ten seconds.
      sync.syncAccount(accountId).catch((e) => console.error(`[sync] on-load for ${accountId}:`, e.message));
    }
    res.json({
      stale, running: running || stale, started: stale && !running,
      lastSyncedAt: last, staleAfterMinutes: minutes, ageMinutes: age
    });
  } catch (err) { fail(res, err); }
});

router.get('/sync/status', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const rows = await syncState.listByAccount(accountId);
    res.json({
      running: sync.isRunning(accountId),
      lastSyncedAt: await syncState.lastSyncedAt(accountId),
      tenants: rows.map((r) => ({
        tenantId: r.xero_tenant_id,
        code: r.code,
        name: r.short_name || r.tenant_name,
        status: r.last_status,
        error: r.last_error,
        lastRunAt: r.last_run_at,
        billsUpserted: r.bills_upserted
      }))
    });
  } catch (err) {
    fail(res, err);
  }
});

// ── One bill ────────────────────────────────────────────────────────────────

// Line items aren't mirrored locally (the list doesn't need them), so the detail
// view reads them straight from Xero.
router.get('/:id(\\d+)', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const bill = await bills.getById(accountId, Number(req.params.id));
    if (!bill) return res.status(404).json({ error: 'Bill not found.' });

    let detail = null;
    try {
      const payload = await xero.api(accountId, bill.xero_tenant_id, `/Invoices/${bill.xero_invoice_id}`);
      detail = payload?.Invoices?.[0] || null;
    } catch (e) {
      // The row we already have is still worth showing if Xero is unreachable.
      console.error(`[bills] detail fetch failed for ${bill.xero_invoice_id}:`, e.message);
    }

    res.json({
      bill: vm.billRow({ ...bill, entity_code: null, entity_short: null }),
      lineItems: (detail?.LineItems || []).map((l) => ({
        description: l.Description,
        quantity: Number(l.Quantity || 0),
        unitAmount: Number(l.UnitAmount || 0),
        accountCode: l.AccountCode,
        taxType: l.TaxType,
        lineAmount: Number(l.LineAmount || 0)
      })),
      xeroStatus: detail?.Status || bill.xero_status
    });
  } catch (err) {
    fail(res, err);
  }
});

// ── Actions ─────────────────────────────────────────────────────────────────

// Xero only accepts a status it can legally move to, so each action states both
// the status it requires now and the one it sets.
const TRANSITIONS = {
  submit:  { from: 'DRAFT',     to: 'SUBMITTED',  uiFrom: 'draft' },
  approve: { from: 'SUBMITTED', to: 'AUTHORISED', uiFrom: 'approval' }
};

// Push one status change to Xero, then mirror it locally. Xero stays the source
// of truth — the local row is only updated after Xero has accepted the change.
async function transition(accountId, bill, action) {
  const t = TRANSITIONS[action];
  if (!t) throw Object.assign(new Error(`Unknown action "${action}".`), { statusCode: 400 });
  if (bill.xero_status !== t.from) {
    throw Object.assign(
      new Error(`Bill is ${bill.xero_status.toLowerCase()} in Xero, so it cannot be ${action === 'submit' ? 'submitted' : 'approved'}.`),
      { statusCode: 409 }
    );
  }

  await xero.api(accountId, bill.xero_tenant_id, '/Invoices', {
    method: 'POST',
    body: { Invoices: [{ InvoiceID: bill.xero_invoice_id, Status: t.to }] }
  });
  await bills.applyStatus(accountId, bill.id, t.to);
  return t.to;
}

for (const action of Object.keys(TRANSITIONS)) {
  router.post(`/:id(\\d+)/${action}`, async (req, res) => {
    const accountId = needAccount(req, res); if (!accountId) return;
    try {
      const bill = await bills.getById(accountId, Number(req.params.id));
      if (!bill) return res.status(404).json({ error: 'Bill not found.' });
      const status = await transition(accountId, bill, action);
      res.json({ ok: true, id: bill.id, xeroStatus: status });
    } catch (err) {
      console.error(`[bills] ${action} failed:`, err.message);
      fail(res, err);
    }
  });
}

// Bulk submit/approve. Each bill is attempted independently so one rejection
// doesn't strand the rest, and the response says exactly which ones moved.
router.post('/bulk', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  const { action, ids } = req.body || {};
  if (!TRANSITIONS[action]) return res.status(400).json({ error: 'action must be "submit" or "approve".' });
  const idList = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isInteger);
  if (!idList.length) return res.status(400).json({ error: 'No bills selected.' });
  if (idList.length > 200) return res.status(400).json({ error: 'Select at most 200 bills at a time.' });

  try {
    const rows = await bills.getManyByIds(accountId, idList);
    const found = new Map(rows.map((r) => [r.id, r]));
    const succeeded = [];
    const failed = [];

    for (const id of idList) {
      const bill = found.get(id);
      if (!bill) { failed.push({ id, error: 'Bill not found.' }); continue; }
      try {
        await transition(accountId, bill, action);
        succeeded.push(id);
      } catch (err) {
        failed.push({
          id,
          reference: bill.reference || bill.invoice_number,
          error: err.message,
          ...(err.statusCode === 401 ? { needsXeroReconnect: true } : {})
        });
      }
    }
    res.json({ action, succeeded, failed, total: idList.length });
  } catch (err) {
    console.error('[bills] bulk failed:', err.message);
    fail(res, err);
  }
});

module.exports = router;
