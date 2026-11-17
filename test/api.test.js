// Exercises the bill actions against a stubbed Xero, in-process.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
// Pin the auth mode: these suites exercise the real sign-in path, whatever
// the local .env happens to be set to. Must precede any require of server.js.
process.env.AUTH_DISABLED = 'false';
// Pin the grant source too: these suites exercise borrowed mode, the riskier
// of the two, whatever the local .env is set to. test/ownmode.test.js covers
// the other. Must precede any require of lib/grantSource.
process.env.XERO_GRANT_SOURCE = 'wazzocr';
// Xero is stubbed in these suites, so the credentials only need to exist —
// but they must exist, or ensureConfig refuses before the stub is reached.
process.env.XERO_CLIENT_ID = 'test-client-id';
process.env.XERO_CLIENT_SECRET = 'test-client-secret';
const http = require('http');
const xero = require('../lib/xero');
const db = require('../db');
const { GRANTS, CONNECTIONS, WAZZOCR_DB: DB_NAME, BORROWED } = require('../lib/grantSource');
const { decrypt } = require('../lib/crypto');

const calls = [];
xero.api = async (accountId, tenantId, path, opts = {}) => {
  calls.push({ tenantId, path, method: opts.method || 'GET', body: opts.body });
  if (opts.method === 'POST' && path === '/Invoices') {
    const inv = opts.body.Invoices[0];
    // Xero rejects a bill with no line items when you try to approve it.
    if (inv.Status === 'AUTHORISED' && inv.InvoiceID.endsWith('7')) {
      const err = new Error('An Invoice must have at least one line item.');
      err.statusCode = 400;
      throw err;
    }
    return { Invoices: [{ ...inv }] };
  }
  return { Invoices: [] };
};

const app = require('../server');
const server = app.listen(3312);

function req(method, path, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1', port: 3312, path, method,
      headers: {
        Accept: 'application/json',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(cookie ? { Cookie: cookie } : {})
      }
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out ? JSON.parse(out) : null }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  ok    ' + name); }
  else { fail += 1; console.log('  FAIL  ' + name + (detail ? '  -> ' + JSON.stringify(detail) : '')); }
}

(async () => {
  // Start from known fixture data, whatever ran before.
  await require('./seed').seed({ quiet: true });

  const login = await req('POST', '/api/auth/login', { body: { email: 'owner@example.com', password: 'billhub-local-test' } });
  const cookie = (login.headers['set-cookie'] || [])[0].split(';')[0];
  check('login sets a session cookie', login.status === 200 && Boolean(cookie));

  console.log('\nFilters');
  const all = await req('GET', '/api/bills', { cookie });
  check('VOIDED bills are excluded', all.body.page.total === 11, all.body.page);

  const drafts = await req('GET', '/api/bills?status=draft', { cookie });
  check('status=draft returns only drafts', drafts.body.rows.every(r => r.uiStatus === 'draft') && drafts.body.rows.length === 5, drafts.body.rows.length);
  check('tab counts ignore the active status filter', drafts.body.statusTabs.find(t => t.value === 'paid').count === 1);

  const byEntity = await req('GET', '/api/bills?entities=tenant-abkj', { cookie });
  check('entity filter narrows to one org', byEntity.body.rows.every(r => r.entityCode === 'ABKJ') && byEntity.body.rows.length === 3, byEntity.body.rows.length);

  const byText = await req('GET', '/api/bills?q=GRB', { cookie });
  check('text search matches a reference', byText.body.rows.length === 1 && byText.body.rows[0].contact === 'Grab Malaysia', byText.body.rows.length);

  const byAmount = await req('GET', '/api/bills?q=612.40', { cookie });
  check('numeric search matches an amount', byAmount.body.rows.length === 1 && byAmount.body.rows[0].outFmt === '612.40', byAmount.body.rows.length);

  const byContact = await req('GET', '/api/bills?contact=' + encodeURIComponent('Simon Chim'), { cookie });
  check('contact filter works', byContact.body.rows.length === 2, byContact.body.rows.length);

  // ── A filter too long to be a URL ─────────────────────────────────────────
  // Ayu Borneo keep a Xero contact per premises, so "every Tenaga Nasional
  // account" is a couple of hundred names. At about fifty characters each
  // once encoded that is nine kilobytes of query string, which nginx refuses
  // with a 414 before the server ever sees it. The same filter has to work
  // sent as a body.
  const sameAsGet = await req('POST', '/api/bills/search', { cookie, body: { contact: ['Simon Chim'] } });
  check('the POST sibling answers the same as the GET',
    sameAsGet.status === 200 && sameAsGet.body.page.total === byContact.body.page.total,
    { post: sameAsGet.body.page, get: byContact.body.page });
  check('and returns the whole view, not just rows',
    Array.isArray(sameAsGet.body.stats) && Array.isArray(sameAsGet.body.statusTabs),
    Object.keys(sameAsGet.body));

  // The shape the browser actually falls back to: hundreds of names, one of
  // which is real. A query string of these would be refused upstream.
  const crowd = Array.from({ length: 300 }, (_, i) => `Tenaga Nasional Berhad - Premises ${i} Hostel (New)`);
  const asQuery = crowd.map((n) => 'contact=' + encodeURIComponent(n)).join('&');
  check('a selection that size really is too long for a URL', asQuery.length > 8192, asQuery.length);
  const big = await req('POST', '/api/bills/search', { cookie, body: { contact: crowd.concat('Simon Chim') } });
  check('a few hundred contacts in the body is fine',
    big.status === 200 && big.body.page.total === byContact.body.page.total,
    { status: big.status, total: big.body.page && big.body.page.total });

  // Past the cap it is refused, not quietly trimmed. A filter that silently
  // drops its tail answers with fewer bills than exist, and nobody can see
  // that by looking at the list.
  const absurd = await req('POST', '/api/bills/search', { cookie,
    body: { contact: Array.from({ length: 5001 }, (_, i) => 'Supplier ' + i) } });
  check('a filter past the cap is refused rather than trimmed',
    absurd.status === 400 && /5000/.test(absurd.body.error || ''), absurd.status);

  // Entities travel comma-joined in a URL and as a list in a body; both have
  // to mean the same thing, or the fallback quietly widens the filter.
  const entByBody = await req('POST', '/api/bills/search', { cookie, body: { entities: ['tenant-abkj'] } });
  check('entities as a list match entities as a comma string',
    entByBody.body.page.total === byEntity.body.page.total,
    { body: entByBody.body.page.total, query: byEntity.body.page.total });

  // The other filters have to survive the move too, or the fallback returns a
  // different answer the moment a date range is also set.
  const datedBody = await req('POST', '/api/bills/search', { cookie,
    body: { dateType: 'due', dateFrom: '2026-09-01', dateTo: '2026-09-20' } });

  const byDate = await req('GET', '/api/bills?dateType=due&dateFrom=2026-09-01&dateTo=2026-09-20', { cookie });
  check('a date range means the same in the body', datedBody.body.rows.length === byDate.body.rows.length,
    { body: datedBody.body.rows.length, query: byDate.body.rows.length });
  check('due-date range filter works', byDate.body.rows.length === 6, byDate.body.rows.map(r => r.dueFmt));

  const byRange = await req('GET', '/api/bills?amountFrom=5000&amountTo=15000', { cookie });
  // The amount filter is on the bill total, not the outstanding balance, so the
  // fully-paid 9,840.20 bill is inside the range even though nothing is due.
  check('amount range filter works (on bill total)', byRange.body.rows.length === 5, byRange.body.rows.map(r => r.total));

  console.log('\nActions');
  const draft = drafts.body.rows[0];
  const submitted = await req('POST', '/api/bills/' + draft.id + '/submit', { cookie });
  check('submit returns ok', submitted.status === 200 && submitted.body.xeroStatus === 'SUBMITTED', submitted.body);
  const lastCall = calls[calls.length - 1];
  check('submit POSTs the right payload to Xero',
    lastCall.path === '/Invoices' && lastCall.method === 'POST' && lastCall.body.Invoices[0].Status === 'SUBMITTED' && lastCall.tenantId === draft.tenantId,
    lastCall);

  const row = await db.getOne('SELECT xero_status FROM bills WHERE id = ?', [draft.id]);
  check('local row mirrors the new Xero status', row.xero_status === 'SUBMITTED', row);

  const again = await req('POST', '/api/bills/' + draft.id + '/submit', { cookie });
  check('re-submitting the same bill is refused with 409', again.status === 409, again.body);

  const wrongAction = await req('POST', '/api/bills/' + draft.id + '/approve', { cookie });
  check('a submitted bill can be approved', wrongAction.status === 200 && wrongAction.body.xeroStatus === 'AUTHORISED', wrongAction.body);

  console.log('\nBulk');
  const remainingDrafts = (await req('GET', '/api/bills?status=draft', { cookie })).body.rows;
  const bulk = await req('POST', '/api/bills/bulk', { cookie, body: { action: 'submit', ids: remainingDrafts.map(r => r.id) } });
  check('bulk submit moves every draft', bulk.body.succeeded.length === remainingDrafts.length && bulk.body.failed.length === 0, bulk.body);

  const approvals = (await req('GET', '/api/bills?status=approval', { cookie })).body.rows;
  const bulkApprove = await req('POST', '/api/bills/bulk', { cookie, body: { action: 'approve', ids: approvals.map(r => r.id) } });
  check('one Xero rejection does not strand the rest',
    bulkApprove.body.succeeded.length === approvals.length - 1 && bulkApprove.body.failed.length === 1,
    bulkApprove.body);
  check('the failure names the bill and the Xero message',
    bulkApprove.body.failed[0].error.includes('line item') && Boolean(bulkApprove.body.failed[0].reference),
    bulkApprove.body.failed[0]);

  const badAction = await req('POST', '/api/bills/bulk', { cookie, body: { action: 'delete', ids: [1] } });
  check('an unknown bulk action is rejected', badAction.status === 400, badAction.body);

  const empty = await req('POST', '/api/bills/bulk', { cookie, body: { action: 'submit', ids: [] } });
  check('an empty selection is rejected', empty.status === 400, empty.body);

  console.log('\nScoping');
  const otherAccount = await req('GET', '/api/bills/99999', { cookie });
  check('an unknown bill id is a 404', otherAccount.status === 404, otherAccount.body);

  const noCookie = await req('GET', '/api/bills');
  check('no session is a 401', noCookie.status === 401, noCookie.status);

  console.log('\nThe organisations panel');
  const panel = await req('GET', '/api/bills/entities?all=true', { cookie });
  check('it lists every organisation with its own currency',
    panel.body.entities.length === 5 && panel.body.entities.every(e => e.baseCurrency), panel.body.entities[0]);
  check('and says where the grant comes from',
    panel.body.grantSource === 'wazzocr' && panel.body.canConnectHere === false, panel.body.grantSource);
  check('with the resolved currency alongside', panel.body.currency.symbol === 'RM', panel.body.currency);

  const hidden = await req('PATCH', '/api/bills/entities/tenant-abkk', { cookie, body: { included: false } });
  check('an organisation can be taken out of use from the panel',
    hidden.status === 200 && hidden.body.entity.included === false, hidden.body);
  const stillListed = await req('GET', '/api/bills/entities', { cookie });
  check('and then it is not listed', stillListed.body.entities.length === 4, stillListed.body.entities.length);
  const withAll = await req('GET', '/api/bills/entities?all=true', { cookie });
  check('but ?all=true still shows it', withAll.body.entities.length === 5);

  // Switching one off means "do not sync and do not show". Stopping the sync
  // alone leaves every bill pulled before the switch in the list and in the
  // totals, so the organisation vanishes from the filter and its history
  // does not — which is what the dialog promises not to do.
  const allBills = await req('GET', '/api/bills?limit=500', { cookie });
  const kkRows = (ref) => ref.body.rows.filter((r) => r.entityCode === 'ABKK').length;
  check('its bills are gone from the list too, not just the organisation',
    kkRows(allBills) === 0, allBills.body.rows.map((r) => r.entityCode));
  const kkDirect = await req('GET', '/api/bills?entities=tenant-abkk', { cookie });
  check('and asking for them by name returns none',
    kkDirect.body.rows.length === 0, kkDirect.body.rows.length);
  check('the totals no longer count them',
    !/ABKK/.test(JSON.stringify(kkDirect.body.stats)) && kkDirect.body.metaText.startsWith('0 items'),
    kkDirect.body.metaText);

  const renamed = await req('PATCH', '/api/bills/entities/tenant-abkk', { cookie, body: { code: 'kk2', included: true } });
  check('a code can be renamed, and is upper-cased', renamed.body.entity.code === 'KK2', renamed.body.entity);
  await req('PATCH', '/api/bills/entities/tenant-abkk', { cookie, body: { code: 'ABKK' } });
  const backAgain = await req('GET', '/api/bills?entities=tenant-abkk', { cookie });
  check('switching it back on brings its bills back — nothing was deleted',
    backAgain.body.rows.length > 0, backAgain.body.rows.length);

  // The other half of the pair, and the distinction is the point: `included`
  // decides what is synced at all, `inDefaultView` decides only what the
  // opening screen shows. A synced organisation kept off that screen is
  // still there the moment somebody asks for it.
  const inViewFirst = await req('GET', '/api/bills?limit=500', { cookie });
  const kjBefore = inViewFirst.body.rows.filter((r) => r.entityCode === 'ABKJ').length;
  check('the organisation has bills to begin with', kjBefore > 0, kjBefore);

  const outOfView = await req('PATCH', '/api/bills/entities/tenant-abkj',
    { cookie, body: { inDefaultView: false } });
  check('an organisation can be taken out of the default view',
    outOfView.status === 200 && outOfView.body.entity.inDefaultView === false, outOfView.body);
  check('and stays in use, because that is a different question',
    outOfView.body.entity.included === true, outOfView.body.entity);

  const defaulted = await req('GET', '/api/bills?limit=500', { cookie });
  check('its bills are off the opening screen',
    defaulted.body.rows.filter((r) => r.entityCode === 'ABKJ').length === 0,
    defaulted.body.rows.map((r) => r.entityCode));
  check('and the screen says so rather than quietly showing fewer',
    /not in the default view/.test(defaulted.body.defaultViewNote || '')
    && /ABKJ/.test(defaulted.body.defaultViewNote || ''), defaulted.body.defaultViewNote);

  const asked = await req('GET', '/api/bills?entities=tenant-abkj&limit=500', { cookie });
  check('but asking for it by name still returns every one of them',
    asked.body.rows.length === kjBefore, { asked: asked.body.rows.length, before: kjBefore });
  check('and the note goes quiet, because nothing is being hidden now',
    !asked.body.defaultViewNote, asked.body.defaultViewNote);

  check('it is still listed in the entity filter, unlike one out of use',
    defaulted.body.entities.some((e) => e.code === 'ABKJ'),
    defaulted.body.entities.map((e) => e.code));

  await req('PATCH', '/api/bills/entities/tenant-abkj', { cookie, body: { inDefaultView: true } });
  const restored = await req('GET', '/api/bills?limit=500', { cookie });
  check('putting it back restores the opening screen',
    restored.body.rows.filter((r) => r.entityCode === 'ABKJ').length === kjBefore
    && !restored.body.defaultViewNote, restored.body.defaultViewNote);

  const noSuchOrg = await req('PATCH', '/api/bills/entities/not-a-tenant', { cookie, body: { included: false } });
  check('an unknown organisation is a 404', noSuchOrg.status === 404, noSuchOrg.status);

  console.log('\nCurrency follows the organisations, not a setting');
  const entitiesModel = require('../models/entities');
  const gs = require('../lib/grantSource');
  const connAcct = await gs.connectionsAccountId(1);

  await db.execute("UPDATE entities SET base_currency = 'MYR' WHERE account_id = 1");
  const myr = await req('GET', '/api/bills', { cookie });
  check('a Malaysian organisation is labelled RM', myr.body.currency === 'RM', myr.body.currency);
  check('and every figure carries it', myr.body.stats.every(c => c.amount.startsWith('RM ')), myr.body.stats.map(c => c.amount));
  check('with no caution needed', myr.body.currencyNote === null);

  await db.execute("UPDATE entities SET base_currency = 'USD' WHERE account_id = 1 AND xero_tenant_id = 'tenant-abkk'");
  const mixed = await req('GET', '/api/bills', { cookie });
  check('organisations in two currencies print no symbol at all',
    mixed.body.currency === '' && mixed.body.stats.every(c => !/^[A-Z]/.test(c.amount)), mixed.body.stats.map(c => c.amount));
  check('and the mismatch is stated rather than hidden',
    /MYR and USD/.test(mixed.body.currencyNote || ''), mixed.body.currencyNote);

  await db.execute("UPDATE entities SET base_currency = NULL WHERE account_id = 1");
  const unknown = await req('GET', '/api/bills', { cookie });
  check('an unsynced organisation claims no currency', unknown.body.currency === '' && unknown.body.currencyNote === null);
  await db.execute("UPDATE entities SET base_currency = 'MYR' WHERE account_id = 1");

  check('the resolver agrees', (await entitiesModel.currencyFor(1, connAcct)).symbol === 'RM');

  console.log('\nShared Xero grant');
  const status = await req('GET', '/api/xero/status', { cookie });
  check('status reports the borrowed grant', status.body.connected === true && status.body.count === 5, status.body);
  check('status names where the grant comes from',
    status.body.source.database === DB_NAME && status.body.source.wazzocrAccountId === 7, status.body.source);

  const connect = await req('GET', '/api/xero/connect', { cookie });
  check('Bills Hub refuses to start its own consent', connect.status === 409, connect.status);
  check('and explains it would break WazzOCR',
    /invalidate WazzOCR|WazzOCR's Xero connection/.test(connect.body.error), connect.body.error);

  // The only column Bills Hub may write in WazzOCR is the refresh token.
  const before = await db.getOne(`SELECT refresh_token FROM ${GRANTS} WHERE account_id = 7`);
  const connBefore = await db.query(`SELECT * FROM ${CONNECTIONS} WHERE account_id = 7 ORDER BY xero_tenant_id`);
  await req('GET', '/api/bills', { cookie });
  await req('POST', '/api/bills/sync', { cookie });
  const after = await db.getOne(`SELECT refresh_token FROM ${GRANTS} WHERE account_id = 7`);
  const connAfter = await db.query(`SELECT * FROM ${CONNECTIONS} WHERE account_id = 7 ORDER BY xero_tenant_id`);
  check('reading and syncing leave WazzOCR\'s connections untouched',
    JSON.stringify(connBefore) === JSON.stringify(connAfter));
  check('the stubbed sync never needed to rotate the token',
    decrypt(before.refresh_token) === decrypt(after.refresh_token));

  const tables = await db.query(
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?`, [DB_NAME]);
  check('Bills Hub added no tables to WazzOCR\'s database',
    tables.length === 2 && tables.every(r => ['xero_grants', 'xero_connections'].includes(r.t)),
    tables.map(r => r.t));

  console.log('\nEntities & contacts');
  const ents = await req('GET', '/api/bills/entities', { cookie });
  check('entities endpoint lists all 5 orgs with codes', ents.body.entities.length === 5 && ents.body.entities[0].code === 'ABM', ents.body.entities);
  const cts = await req('GET', '/api/bills/contacts', { cookie });
  check('contacts endpoint lists distinct suppliers', cts.body.contacts.length === 10, cts.body.contacts.length);

  // The two filters are read as one question: having picked a company, the
  // contacts worth offering are the ones that company actually buys from.
  // On the live account the whole list is thousands long and most of it
  // cannot return a row beside the entity already chosen.
  const scopedCts = await req('GET', '/api/bills/contacts?entities=tenant-abkj', { cookie });
  check('naming an entity narrows the contact list',
    scopedCts.body.contacts.length > 0 && scopedCts.body.contacts.length < cts.body.contacts.length,
    { all: cts.body.contacts.length, one: scopedCts.body.contacts.length });
  check('and every one of them really does bill that entity',
    await (async () => {
      for (const c of scopedCts.body.contacts) {
        const r = await req('GET', `/api/bills?entities=tenant-abkj&contact=${encodeURIComponent(c.name)}&limit=1`, { cookie });
        if (!r.body.rows.length) return false;
      }
      return true;
    })(), scopedCts.body.contacts.map((c) => c.name));

  // The counts narrow too — "139 bills" beside a supplier with two in the
  // chosen organisation would be a number about somebody else's company.
  const shared = scopedCts.body.contacts.find((c) =>
    (cts.body.contacts.find((x) => x.name === c.name) || {}).count > c.count);
  check('the counts are about the chosen entity, not the whole account',
    Boolean(shared) || scopedCts.body.contacts.every((c) =>
      c.count === (cts.body.contacts.find((x) => x.name === c.name) || {}).count),
    shared || 'no contact spans entities in this fixture');

  const twoCts = await req('GET', '/api/bills/contacts?entities=tenant-abkj,tenant-abkk', { cookie });
  check('two entities give at least what one gives',
    twoCts.body.contacts.length >= scopedCts.body.contacts.length,
    { one: scopedCts.body.contacts.length, two: twoCts.body.contacts.length });

  // ── Sorting ───────────────────────────────────────────────────────────────
  console.log('\nSorting');
  // No limit of its own: two limit parameters in one URL parse to NaN and
  // silently fall back to the default, which made this look like a code bug.
  const sorted = (q) => req('GET', '/api/bills?' + (/(^|&)limit=/.test(q) ? q : 'limit=50&' + q), { cookie }).then((r) => r.body);

  const byContactAsc = await sorted('sort=contact&dir=asc');
  const byContactDesc = await sorted('sort=contact&dir=desc');
  check('it echoes what it sorted by', byContactAsc.page.sort === 'contact' && byContactAsc.page.dir === 'asc', byContactAsc.page);
  check('ascending really is ascending',
    byContactAsc.rows.map((r) => r.contact).join('|') ===
    byContactAsc.rows.map((r) => r.contact).sort((a, b) => a.localeCompare(b)).join('|'),
    byContactAsc.rows.slice(0, 4).map((r) => r.contact));
  check('and descending is its reverse',
    byContactDesc.rows[0].contact === byContactAsc.rows[byContactAsc.rows.length - 1].contact,
    { first: byContactDesc.rows[0].contact, last: byContactAsc.rows[byContactAsc.rows.length - 1].contact });

  const byOut = await sorted('sort=outstanding&dir=desc');
  const outs = byOut.rows.map((r) => Number(String(r.outFmt).replace(/,/g, '')));
  check('amounts sort as numbers, not as text',
    outs.every((v, i) => i === 0 || outs[i - 1] >= v), outs.slice(0, 6));

  // Status ordered by where a bill is in its life, not alphabetically —
  // otherwise "sort by status" puts approval before draft.
  const byStatus = await sorted('sort=status&dir=asc');
  const rank = { draft: 1, approval: 2, payment: 3, paid: 4 };
  const ranks = byStatus.rows.map((r) => rank[r.uiStatus] || 5);
  check('status sorts by workflow order', ranks.every((v, i) => i === 0 || ranks[i - 1] <= v), ranks.slice(0, 8));

  check('an unknown column falls back rather than erroring',
    (await sorted('sort=deleteFromBills&dir=asc')).page.sort === 'date');
  check('and an unknown direction falls back too',
    (await sorted('sort=date&dir=sideways')).page.dir === 'desc');

  // The reason ORDER BY always ends with b.id: without a deterministic
  // tiebreaker two pages of equal-valued rows can repeat and skip.
  const s1 = (await sorted('sort=status&dir=asc&limit=5&offset=0')).rows.map((r) => r.id);
  const s2 = (await sorted('sort=status&dir=asc&limit=5&offset=5')).rows.map((r) => r.id);
  check('paging a heavily-tied sort does not repeat a row',
    s2.every((id) => !s1.includes(id)), { s1, s2 });
  const s1again = (await sorted('sort=status&dir=asc&limit=5&offset=0')).rows.map((r) => r.id);
  check('and the same query twice gives the same page', s1.join() === s1again.join(), { s1, s1again });

  check('sorting does not change how many there are',
    byContactAsc.page.total === byOut.page.total, { a: byContactAsc.page.total, b: byOut.page.total });

  // ── Paging ────────────────────────────────────────────────────────────────
  // The list used to stop at the first 200 with "narrow the filters to see the
  // rest", which is not an answer when the rest is 36,000 bills.
  console.log('\nPaging');
  const p1 = await req('GET', '/api/bills?limit=3&offset=0', { cookie });
  const p2 = await req('GET', '/api/bills?limit=3&offset=3', { cookie });
  check('a page returns exactly the limit', p1.body.rows.length === 3, p1.body.rows.length);
  check('the total counts every match, not the page', p1.body.page.total > 3, p1.body.page);
  check('the total does not move between pages', p1.body.page.total === p2.body.page.total);
  check('offset reports itself back', p2.body.page.offset === 3, p2.body.page);

  const ids1 = p1.body.rows.map((r) => r.id);
  const ids2 = p2.body.rows.map((r) => r.id);
  check('page 2 is different bills', ids2.every((id) => !ids1.includes(id)), { ids1, ids2 });
  check('and no bill is skipped between them', (await req('GET', '/api/bills?limit=6&offset=0', { cookie }))
    .body.rows.map((r) => r.id).join() === ids1.concat(ids2).join());

  const lastPage = await req('GET', '/api/bills?limit=3&offset=' + (p1.body.page.total - 1), { cookie });
  check('the final page is short rather than padded', lastPage.body.rows.length === 1, lastPage.body.rows.length);
  check('and hasMore is false there', lastPage.body.page.hasMore === false, lastPage.body.page);

  // What the pager does if someone types a page number past the end.
  const past = await req('GET', '/api/bills?limit=3&offset=99999', { cookie });
  check('past the end is empty, not an error', past.status === 200 && past.body.rows.length === 0, past.status);
  check('and still reports the real total', past.body.page.total === p1.body.page.total, past.body.page);

  // Paging must not quietly widen the filter it is paging through.
  const draftsP1 = await req('GET', '/api/bills?status=draft&limit=2&offset=0', { cookie });
  const draftsP2 = await req('GET', '/api/bills?status=draft&limit=2&offset=2', { cookie });
  check('a filtered list pages within the filter',
    draftsP1.body.rows.concat(draftsP2.body.rows).every((r) => r.uiStatus === 'draft'),
    draftsP1.body.rows.concat(draftsP2.body.rows).map((r) => r.uiStatus));
  check('and its total is the filtered total',
    draftsP1.body.page.total < p1.body.page.total, { draft: draftsP1.body.page.total, all: p1.body.page.total });

  const capped = await req('GET', '/api/bills?limit=9999', { cookie });
  check('an absurd limit is capped rather than served', capped.body.page.limit === 500, capped.body.page.limit);

  // ── Filtering by contact ──────────────────────────────────────────────────
  // Expected counts come from the database rather than from me counting the
  // fixture by eye, which is how a test ends up asserting the wrong number
  // and being "fixed" by changing the code.
  console.log('\nContact filter');
  const top = (await req('GET', '/api/bills/contacts', { cookie })).body.contacts.slice(0, 2);
  const countFor = async (names) => Number((await db.getOne(
    `SELECT COUNT(*) AS n FROM bills WHERE account_id = 1 AND contact_name IN (${names.map(() => '?').join(',')})`,
    names)).n);

  const one = await req('GET', '/api/bills?limit=500&contact=' + encodeURIComponent(top[0].name), { cookie });
  check('one contact filters to just that supplier',
    one.body.rows.length === await countFor([top[0].name]), { got: one.body.rows.length, name: top[0].name });
  check('and every row really is theirs',
    one.body.rows.every((r) => r.contact === top[0].name), one.body.rows.map((r) => r.contact));

  const both = await req('GET', '/api/bills?limit=500'
    + '&contact=' + encodeURIComponent(top[0].name)
    + '&contact=' + encodeURIComponent(top[1].name), { cookie });
  check('two contacts return both suppliers, not neither',
    both.body.rows.length === await countFor([top[0].name, top[1].name]),
    { got: both.body.rows.length, names: top.map((c) => c.name) });
  check('and it is genuinely wider than one of them',
    both.body.rows.length > one.body.rows.length, { one: one.body.rows.length, both: both.body.rows.length });
  check('the rows are drawn from both',
    new Set(both.body.rows.map((r) => r.contact)).size === 2,
    [...new Set(both.body.rows.map((r) => r.contact))]);

  // A supplier name with a comma used to be split in two by the old
  // comma-joined query string, matching nothing.
  await db.execute(
    "UPDATE bills SET contact_name = 'A TO Z CARPET, SDN BHD' WHERE account_id = 1 AND contact_name = ? LIMIT 1",
    [top[0].name]);
  const comma = await req('GET', '/api/bills?limit=500&contact=' + encodeURIComponent('A TO Z CARPET, SDN BHD'), { cookie });
  check('a comma in a supplier name is just a comma',
    comma.body.rows.length === 1 && comma.body.rows[0].contact === 'A TO Z CARPET, SDN BHD',
    comma.body.rows.map((r) => r.contact));
  await db.execute("UPDATE bills SET contact_name = ? WHERE account_id = 1 AND contact_name = 'A TO Z CARPET, SDN BHD'", [top[0].name]);

  const none = await req('GET', '/api/bills?limit=500', { cookie });
  check('no contact parameter still returns everything',
    none.body.rows.length > both.body.rows.length, none.body.rows.length);

  // The first thing anyone curls after a deploy, so it has to say which grant
  // the process is actually running on — the one setting that changes what the
  // deployment can reach.
  console.log('\nHealth');
  const health = await req('GET', '/api/health');
  check('health is served without a session', health.status === 200, health.status);
  check('and reports the database up', health.body.db === 'up', health.body);
  check('it names the grant mode', health.body.grantSource === 'wazzocr', health.body.grantSource);
  check('the grant store is readable', health.body.grantStore === 'up', health.body.grantStore);
  check("in borrowed mode it is also named as WazzOCR's",
    health.body.wazzocrGrantStore === 'up', health.body);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  server.close();
  await db.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
