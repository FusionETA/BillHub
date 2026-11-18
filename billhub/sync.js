// Pulls ACCPAY invoices (supplier bills) from every connected Xero org into the
// local `bills` table.
//
// Incremental by default: each tenant keeps a cursor (Xero's UpdatedDateUTC high
// -water mark) which is sent back as If-Modified-Since, so a routine run only
// transfers what changed. A full run ignores the cursor and re-reads everything.
//
//   const sync = require('./billhub/sync');
//   await sync.syncAccount(accountId);              // incremental, all tenants
//   await sync.syncAccount(accountId, { full: true });

const xero = require('../lib/xero');
const grantSource = require('../lib/grantSource');
const entities = require('../models/entities');
const bills = require('../models/bills');
const syncState = require('../models/syncState');
const accounts = require('../models/accounts');

// Xero returns 100 invoices per page on the Invoices endpoint.
const PAGE_SIZE = 100;
// Stop after this many pages per tenant, so a misbehaving cursor can't spin
// forever. 200 pages = 20,000 bills, well past any real month's volume.
const MAX_PAGES = Number(process.env.SYNC_MAX_PAGES || 200);

// One tenant can be syncing at a time per account; the Xero client already caps
// overall concurrency, this just keeps the progress log readable.
const CONCURRENCY = Number(process.env.SYNC_CONCURRENCY || 4);

function toXeroDateHeader(d) {
  // If-Modified-Since wants an ISO-ish UTC datetime without the trailing Z.
  const date = d instanceof Date ? d : new Date(d);
  return date.toISOString().slice(0, 19);
}

// Sync one organisation. Returns { tenantId, upserted, pages, skipped }.
// A bill carries its supplier's name as a copy, taken when the bill last
// changed. That is what makes the list fast — no join across 36,000 rows — but
// it means the name only refreshes when the *invoice* does. A contact renamed
// or merged in Xero need not touch the invoices that reference it, and then the
// copy is wrong for good.
//
// So contacts get a pass of their own, with their own cursor: ask Xero which
// ones changed, and correct the copies. Usually a single call answering 304.
async function refreshContactNames(accountId, tenantId, cursor, full) {
  const bills = require('../models/bills');
  const db = require('../db');
  const since = full || !cursor ? null : new Date(new Date(cursor).getTime() - 60000);

  const changed = new Map();          // contactId -> current name in Xero
  let newest = cursor ? new Date(cursor) : null;
  let readSomething = false;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const payload = await xero.api(accountId, tenantId, `/Contacts?page=${page}`, {
      headers: since ? { 'If-Modified-Since': toXeroDateHeader(since) } : {}
    });
    if (payload === null) break;                 // 304: nothing has changed
    readSomething = true;
    const list = payload.Contacts || [];
    if (!list.length) break;
    for (const c of list) {
      if (!c.ContactID || !c.Name) continue;
      changed.set(c.ContactID, bills.fit(c.Name, 'contact_name'));
      const u = c.UpdatedDateUTC ? parseXeroDate(c.UpdatedDateUTC) : null;
      if (u && (!newest || u > newest)) newest = u;
    }
    if (list.length < PAGE_SIZE) break;
  }

  // Compare in memory against one query, rather than sending an UPDATE per
  // contact to a database that is a network hop away. On a first run that is
  // one SELECT instead of several hundred round trips, and on a normal run the
  // 304 above means neither happens.
  let corrected = 0;
  if (changed.size) {
    const held = await db.query(
      `SELECT DISTINCT contact_id, contact_name FROM bills
        WHERE account_id = ? AND xero_tenant_id = ? AND contact_id IS NOT NULL`,
      [accountId, tenantId]
    );
    for (const row of held) {
      const name = changed.get(row.contact_id);
      if (!name || name === row.contact_name) continue;
      const res = await db.execute(
        `UPDATE bills SET contact_name = ?
          WHERE account_id = ? AND xero_tenant_id = ? AND contact_id = ?`,
        [name, accountId, tenantId, row.contact_id]
      );
      corrected += res.affectedRows;
    }
  }

  // Move the cursor after any clean read — including one that found no
  // contacts, or contacts Xero gave no UpdatedDateUTC for. Leaving it unset
  // there is what turned a one-off catch-up into every sync re-reading every
  // contact, for good.
  return { corrected, cursor: newest || (readSomething ? new Date() : null) };
}

async function syncTenant(accountId, tenantId, tenantName, { full = false, intercoNames = new Set(), knownCurrency = null } = {}) {
  await entities.ensure(accountId, tenantId, tenantName);
  await syncState.markRunning(accountId, tenantId);

  try {
    // Each organisation has its own base currency and the UI labels figures
    // with it. Asked once, then only on a full re-read — it changes ~never.
    if (!knownCurrency || full) {
      try {
        const org = await xero.api(accountId, tenantId, '/Organisation');
        const code = org?.Organisations?.[0]?.BaseCurrency;
        if (code) await entities.setBaseCurrency(accountId, tenantId, code);
        // Same call, so it is free: Xero's short code, which is what lets a
        // link open the right organisation rather than the last one visited.
        const short = org?.Organisations?.[0]?.ShortCode;
        if (short) await entities.setShortCode(accountId, tenantId, short);
      } catch (e) {
        console.error(`[sync] could not read the organisation details for ${tenantName || tenantId}: ${e.message}`);
      }
    }
    // The chart of accounts, so a line's code can be shown with its name.
    // One call, only when it is not held yet or on a full re-read.
    if (full || !(await bills.hasAccounts(accountId, tenantId))) {
      try {
        const chart = await xero.api(accountId, tenantId, '/Accounts');
        await bills.replaceAccounts(accountId, tenantId, chart?.Accounts || []);
      } catch (e) {
        console.error(`[sync] ${tenantName || tenantId}: chart of accounts not read — ${e.message}`);
      }
    }
    const state = await syncState.get(accountId, tenantId);
    // Re-read from a minute before the cursor: Xero's UpdatedDateUTC has
    // sub-second precision and If-Modified-Since is exclusive, so an exact
    // cursor can drop a bill updated in the same second as the last one seen.
    const since = full || !state?.cursor_utc
      ? null
      : new Date(new Date(state.cursor_utc).getTime() - 60000);

    let upserted = 0;
    let skipped = 0;
    let firstSkip = null;
    let pages = 0;
    let maxUpdated = state?.cursor_utc ? new Date(state.cursor_utc) : null;

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({
        where: 'Type=="ACCPAY"',
        page: String(page),
        pageSize: String(PAGE_SIZE),
        order: 'UpdatedDateUTC ASC',
        // Line items ARE read now: the Account column needs the account each
        // line was coded to. A paged Invoices call returns them in the same
        // response, so this costs no extra calls against Xero's limit — only a
        // larger payload per page. (summaryOnly=true was what dropped them.)
      });
      const payload = await xero.api(accountId, tenantId, `/Invoices?${qs}`, {
        headers: since ? { 'If-Modified-Since': toXeroDateHeader(since) } : {}
      });

      // 304: nothing has changed since the cursor.
      if (payload === null) break;

      const list = payload.Invoices || [];
      pages = page;
      if (!list.length) break;

      for (const inv of list) {
        if (!inv.InvoiceID) continue;
        const contactName = inv.Contact?.Name || '';
        try {
          await bills.upsertFromXero(accountId, tenantId, inv, {
            isInterco: contactName ? intercoNames.has(contactName.trim().toLowerCase()) : false
          });
          upserted += 1;
        } catch (e) {
          // Whatever is wrong with this one bill, it is not a reason to lose the
          // other two thousand. Skip it, count it, and let the run finish —
          // an organisation that syncs 1999 of 2000 bills is worth far more
          // than one that reports a clean failure and holds nothing.
          skipped += 1;
          if (!firstSkip) firstSkip = `${inv.InvoiceID}: ${e.message}`;
          console.error(`[sync] ${tenantName || tenantId}: skipped ${inv.InvoiceID} — ${e.message}`);
          continue;
        }
        const u = inv.UpdatedDateUTC ? parseXeroDate(inv.UpdatedDateUTC) : null;
        if (u && (!maxUpdated || u > maxUpdated)) maxUpdated = u;
      }

      if (list.length < PAGE_SIZE) break;
    }

    // Not fatal: a bill with last week's spelling of a supplier is worth far
    // more than a sync that refused to finish over it.
    let renamed = 0;
    try {
      const out = await refreshContactNames(accountId, tenantId, state?.contacts_cursor_utc, full);
      renamed = out.corrected;
      if (out.cursor) {
        await syncState.markContactsCursor(accountId, tenantId,
          out.cursor.toISOString().slice(0, 19).replace('T', ' '));
      }
    } catch (e) {
      console.error(`[sync] ${tenantName || tenantId}: contact names not refreshed — ${e.message}`);
    }
    if (renamed) console.log(`[sync] ${tenantName || tenantId}: ${renamed} bill(s) had a supplier name corrected.`);

    await syncState.markOk(
      accountId, tenantId,
      maxUpdated ? maxUpdated.toISOString().slice(0, 19).replace('T', ' ') : null,
      upserted,
      // Recorded against a successful run, because the organisation did sync.
      // The cursor has moved past these, so recovering them needs --full.
      skipped ? `${skipped} bill(s) skipped; first was ${firstSkip}. Re-read with: node scripts/sync-bills.js --full` : null
    );
    return { tenantId, tenantName, upserted, skipped, renamed, pages, ok: true };
  } catch (err) {
    // A tenant whose grant has gone stale shouldn't fail the whole run — record
    // it here and let the other 39 finish. The needs_reconnect flag belongs to
    // WazzOCR, which owns the connection; Bills Hub only ever reads it.
    await syncState.markError(accountId, tenantId, err.message).catch(() => {});
    console.error(`[sync] ${tenantName || tenantId}: ${err.message}`);
    return { tenantId, tenantName, upserted: 0, ok: false, error: err.message };
  }
}

function parseXeroDate(v) {
  const ms = /\/Date\((-?\d+)/.exec(v);
  const d = ms ? new Date(Number(ms[1])) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Sync every connected org for an account, a few at a time.
// One sync per account at a time. Without this, a scheduler tick landing on
// top of a page load — or two people opening the tab at once — runs the whole
// thing twice in parallel, against a Xero rate budget that is already shared
// with WazzOCR. A second caller waits for the one in flight and gets its
// result, which is what they wanted anyway.
const inFlight = new Map();

function isRunning(accountId) {
  return inFlight.has(Number(accountId));
}

// Not async on purpose: an async function wraps its return in a fresh
// promise, so a second caller would get an equivalent one rather than the
// one in flight. Equivalent is enough for the result and not enough for
// cancellation or for telling, in a test, that only one run happened.
function syncAccount(accountId, opts = {}) {
  const key = Number(accountId);
  // A targeted sync of two organisations is not the same job as a full one,
  // so only the unqualified runs share.
  const shareable = !opts.tenantIds && !opts.full;
  if (shareable && inFlight.has(key)) return inFlight.get(key);
  const run = syncAccountOnce(accountId, opts);
  if (shareable) {
    inFlight.set(key, run);
    run.finally(() => inFlight.delete(key));
  }
  return run;
}

async function syncAccountOnce(accountId, { full = false, tenantIds = null } = {}) {
  const wazzocrAccountId = await grantSource.connectionsAccountId(accountId);
  let targets = await entities.listSyncable(accountId, wazzocrAccountId);
  if (tenantIds && tenantIds.length) {
    const want = new Set(tenantIds);
    targets = targets.filter((t) => want.has(t.xero_tenant_id));
  }
  if (!targets.length) return { tenants: 0, upserted: 0, results: [] };

  // Bills addressed to another connected org are intercompany. Matching on the
  // Xero contact name is the only link available on a summary-only invoice.
  const intercoNames = new Set();
  for (const t of targets) {
    if (t.tenant_name) intercoNames.add(t.tenant_name.trim().toLowerCase());
    if (t.short_name) intercoNames.add(t.short_name.trim().toLowerCase());
  }

  const startedAt = Date.now();
  const results = [];
  const queue = [...targets];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (;;) {
      const t = queue.shift();
      if (!t) return;
      results.push(await syncTenant(accountId, t.xero_tenant_id, t.tenant_name,
        { full, intercoNames, knownCurrency: t.base_currency }));
    }
  });
  await Promise.all(workers);

  const upserted = results.reduce((sum, r) => sum + r.upserted, 0);
  const failed = results.filter((r) => !r.ok);
  // The duration is the number worth watching: a first run reads everything,
  // an incremental one should be a fraction of it. Without it in the log there
  // is no way to tell a slow sync from a large one.
  const took = ((Date.now() - startedAt) / 1000).toFixed(1);
  const skipped = results.reduce((sum, r) => sum + (r.skipped || 0), 0);
  const renamed = results.reduce((sum, r) => sum + (r.renamed || 0), 0);
  console.log(`[sync] account ${accountId}: ${results.length} org(s), ${upserted} bill(s) in ${took}s${renamed ? `, ${renamed} renamed` : ''}${skipped ? `, ${skipped} skipped` : ''}${failed.length ? `, ${failed.length} failed` : ''}`);
  return { tenants: results.length, upserted, skipped, renamed, failed: failed.length, tookSeconds: Number(took), results };
}

// ── Background schedule ─────────────────────────────────────────────────────

let timer = null;

// Runs syncAccount for every account on an interval. Started from server.js
// unless SYNC_INTERVAL_MINUTES is 0.
function startScheduler({ intervalMinutes = Number(process.env.SYNC_INTERVAL_MINUTES || 15) } = {}) {
  if (!intervalMinutes || timer) return;
  const db = require('../db');
  const tick = async () => {
    try {
      const accounts = await db.query("SELECT id FROM accounts WHERE status <> 'suspended'");
      for (const a of accounts) {
        await syncAccount(a.id).catch((e) => console.error(`[sync] account ${a.id}:`, e.message));
      }
    } catch (err) {
      console.error('[sync] scheduler tick failed:', err.message);
    }
  };
  timer = setInterval(tick, intervalMinutes * 60000);
  if (timer.unref) timer.unref();
  console.log(`[sync] scheduler every ${intervalMinutes} min`);
}

function stopScheduler() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = { syncTenant, syncAccount, isRunning, startScheduler, stopScheduler };
