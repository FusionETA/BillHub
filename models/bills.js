// Bills: the local mirror of Xero ACCPAY invoices, plus the queries the Bills
// list and its stat cards run against it.
const db = require('../db');
const { CONNECTIONS } = require('../lib/grantSource');

// Xero's status vocabulary mapped to the four tabs the UI shows. AUTHORISED
// splits on whether anything is still owed, because Xero leaves a part-paid
// bill AUTHORISED and only flips it to PAID once amount_due hits zero.
const UI_STATUS_SQL = `
  CASE
    WHEN b.xero_status = 'DRAFT'     THEN 'draft'
    WHEN b.xero_status = 'SUBMITTED' THEN 'approval'
    WHEN b.xero_status = 'PAID'      THEN 'paid'
    WHEN b.xero_status = 'AUTHORISED' AND b.amount_due <= 0 THEN 'paid'
    WHEN b.xero_status = 'AUTHORISED' THEN 'payment'
    ELSE 'other'
  END`;

// Bills that are visible in the hub at all. VOIDED and DELETED stay in the table
// (so a re-sync doesn't resurrect them) but never appear in a list or a total.
const LIVE = "b.xero_status IN ('DRAFT','SUBMITTED','AUTHORISED','PAID')";

// Bills belonging to an organisation somebody switched off in Settings →
// Xero organisations.
//
// Switching one off means "do not sync and do not show". Stopping the sync
// alone left every bill pulled before the switch sitting in the list,
// counted in the totals and offered for payment — the organisation
// disappeared from the filter and its history did not, which is the
// opposite of what that dialog promises.
//
// NOT EXISTS rather than a join: a bill whose organisation has no entities
// row yet counts as in use, the same rule entities.listSyncable applies, and
// the row count of the outer query is left alone.
// The opening screen, as opposed to what exists at all.
//
// An organisation can be synced and reachable and still not be what somebody
// wants to see first: forty-three of them is a lot to read past. This narrows
// a request that named no entity, and nothing else — picking that
// organisation in the filter still shows its bills, which is the whole
// difference between this and IN_USE.
const IN_DEFAULT_VIEW = `NOT EXISTS (
    SELECT 1 FROM entities dv
     WHERE dv.account_id = b.account_id
       AND dv.xero_tenant_id = b.xero_tenant_id
       AND dv.in_default_view = 0)`;

const IN_USE = `NOT EXISTS (
    SELECT 1 FROM entities ex
     WHERE ex.account_id = b.account_id
       AND ex.xero_tenant_id = b.xero_tenant_id
       AND ex.included = 0)`;

// Build the shared WHERE clause + params from the UI's filter set.
function buildWhere(accountId, f = {}) {
  const where = ['b.account_id = ?', LIVE, IN_USE];
  const params = [accountId];

  if (f.tenantIds && f.tenantIds.length) {
    where.push(`b.xero_tenant_id IN (${f.tenantIds.map(() => '?').join(',')})`);
    params.push(...f.tenantIds);
  } else {
    // Only when nothing was asked for. Naming an organisation is asking for
    // it, and an explicit request outranks a default every time.
    where.push(IN_DEFAULT_VIEW);
  }
  if (f.status && f.status !== 'all') {
    where.push(`${UI_STATUS_SQL} = ?`);
    params.push(f.status);
  }
  if (f.contact) {
    // One name or several. Kept as separate values rather than a joined string
    // because supplier names contain commas often enough to matter.
    const names = (Array.isArray(f.contact) ? f.contact : [f.contact]).filter(Boolean);
    if (names.length === 1) {
      where.push('b.contact_name = ?');
      params.push(names[0]);
    } else if (names.length > 1) {
      where.push(`b.contact_name IN (${names.map(() => '?').join(',')})`);
      params.push(...names);
    }
  }
  // A Xero contact group, matched by name across whichever organisations are
  // in scope. By name because a group belongs to one organisation: "Landlord"
  // in forty companies is forty groups, and the only thing they share is what
  // they are called.
  //
  // EXISTS rather than a join: a contact in three groups would otherwise
  // multiply its bills by three, and every total on the page with it.
  if (f.group) {
    where.push(`EXISTS (
      SELECT 1 FROM contact_groups g
       WHERE g.account_id = b.account_id
         AND g.xero_tenant_id = b.xero_tenant_id
         AND g.contact_id = b.contact_id
         AND g.group_name = ?)`);
    params.push(String(f.group));
  }
  // Free-text box: matches a reference, an invoice number, a supplier, or an
  // exact amount, because the UI offers one field for all four.
  if (f.search) {
    const q = String(f.search).trim();
    const like = `%${q}%`;
    const amount = Number(q.replace(/,/g, ''));
    if (Number.isFinite(amount) && /^[\d,.]+$/.test(q)) {
      where.push('(b.reference LIKE ? OR b.invoice_number LIKE ? OR b.contact_name LIKE ? OR b.total = ? OR b.amount_due = ?)');
      params.push(like, like, like, amount, amount);
    } else {
      where.push('(b.reference LIKE ? OR b.invoice_number LIKE ? OR b.contact_name LIKE ?)');
      params.push(like, like, like);
    }
  }
  if (f.amountFrom != null && f.amountFrom !== '') { where.push('b.total >= ?'); params.push(Number(f.amountFrom)); }
  if (f.amountTo   != null && f.amountTo   !== '') { where.push('b.total <= ?'); params.push(Number(f.amountTo)); }

  // dateType picks which column the range applies to.
  const col = { bill: 'b.bill_date', due: 'b.due_date', paid: 'b.fully_paid_on' }[f.dateType] || null;
  if (col && f.dateFrom) { where.push(`${col} >= ?`); params.push(f.dateFrom); }
  if (col && f.dateTo)   { where.push(`${col} <= ?`); params.push(f.dateTo); }
  // "Any date" range: match if either the bill date or the due date falls inside.
  if (!col && (f.dateFrom || f.dateTo)) {
    if (f.dateFrom) { where.push('(b.bill_date >= ? OR b.due_date >= ?)'); params.push(f.dateFrom, f.dateFrom); }
    if (f.dateTo)   { where.push('(b.bill_date <= ? OR b.due_date <= ?)'); params.push(f.dateTo, f.dateTo); }
  }

  return { sql: where.join(' AND '), params };
}

// What the table may be sorted by. A whitelist rather than interpolation:
// the value arrives from a query string, and ORDER BY cannot be parameterised.
//
// Status sorts by where a bill is in its life rather than alphabetically —
// "approval, draft, paid, payment" is the wrong answer to "sort by status".
const SORTS = {
  entity: 'e.code',
  contact: 'b.contact_name',
  status: "CASE ui_status WHEN 'draft' THEN 1 WHEN 'approval' THEN 2 WHEN 'payment' THEN 3 WHEN 'paid' THEN 4 ELSE 5 END",
  reference: 'b.reference',
  date: 'b.bill_date',
  dueDate: 'b.due_date',
  paid: 'b.amount_paid',
  outstanding: 'b.amount_due',
  files: 'b.attachment_count',
  // The Account column shows one account for a single-line bill and "N accounts"
  // for several, so it sorts by the first line's account (name, else code).
  account: `(SELECT COALESCE(a.name, l.account_code)
               FROM bill_lines l
               LEFT JOIN xero_accounts a
                 ON a.account_id = b.account_id AND a.xero_tenant_id = b.xero_tenant_id
                AND a.code = l.account_code
              WHERE l.bill_id = b.id ORDER BY l.line_no LIMIT 1)`,
  // The supplier's details come from the payees join in list().
  bankName: 'p.bank_name',
  bankAcct: 'p.account_number',
  email: 'p.email'
};

// Columns where blank is common: blanks go last in both directions, so
// sorting never opens on a screenful of empty cells.
const BLANK_LAST = new Set(['account', 'bankName', 'bankAcct', 'email']);

function orderBy(sort, dir) {
  const col = SORTS[sort] || SORTS.date;
  const way = String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  if (BLANK_LAST.has(sort)) return `(${col} IS NULL OR ${col} = '') ASC, ${col} ${way}, b.id DESC`;
  // b.id last, always: two bills with the same date must come back in the same
  // order every time, or paging quietly repeats and skips rows.
  return `${col} ${way}, b.id DESC`;
}

// One page of bills, newest bill date first, decorated with entity code/name.
async function list(accountId, wazzocrAccountId, filters = {}, { limit = 100, offset = 0, sort = 'date', dir = 'desc' } = {}) {
  const { sql, params } = buildWhere(accountId, filters);
  const rows = await db.query(
    `SELECT b.*, ${UI_STATUS_SQL} AS ui_status,
            e.code AS entity_code, e.short_name AS entity_short, c.tenant_name,
            -- The supplier's bank details, so they can be checked against the
            -- amount on the same screen rather than in Xero, where anybody can
            -- change them between the check and the bank file.
            p.bank_name AS payee_bank, p.bank_account_name AS payee_bank_account_name,
            p.account_number AS payee_account, p.source AS payee_source,
            p.email AS payee_email
       FROM bills b
       LEFT JOIN entities e
         ON e.account_id = b.account_id AND e.xero_tenant_id = b.xero_tenant_id
       LEFT JOIN ${CONNECTIONS} c
         ON c.account_id = ? AND c.xero_tenant_id = b.xero_tenant_id
       LEFT JOIN payees p
         ON p.account_id = b.account_id AND p.xero_tenant_id = b.xero_tenant_id
        AND p.contact_id = b.contact_id
      WHERE ${sql}
      ORDER BY ${orderBy(sort, dir)}
      LIMIT ? OFFSET ?`,
    [wazzocrAccountId, ...params, Number(limit), Number(offset)]
  );
  const lines = await linesFor(accountId, rows.map((r) => r.id));
  for (const r of rows) r.lines = lines.get(r.id) || [];
  return rows;
}

// Row count + outstanding total for the "28 items · RM … outstanding" line.
async function listMeta(accountId, filters = {}) {
  const { sql, params } = buildWhere(accountId, filters);
  const row = await db.getOne(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(b.amount_due), 0) AS outstanding,
            COUNT(DISTINCT b.xero_tenant_id) AS entities
       FROM bills b WHERE ${sql}`,
    params
  );
  return {
    count: Number(row?.n || 0),
    outstanding: Number(row?.outstanding || 0),
    entities: Number(row?.entities || 0)
  };
}

// Counts per tab. Ignores the status filter (a tab must show its own count even
// while another tab is selected) but honours every other filter.
async function tabCounts(accountId, filters = {}) {
  const { sql, params } = buildWhere(accountId, { ...filters, status: 'all' });
  const rows = await db.query(
    `SELECT ${UI_STATUS_SQL} AS ui_status, COUNT(*) AS n
       FROM bills b WHERE ${sql} GROUP BY ui_status`,
    params
  );
  const out = { all: 0, draft: 0, approval: 0, payment: 0, paid: 0 };
  for (const r of rows) {
    if (r.ui_status in out) out[r.ui_status] = Number(r.n);
    out.all += Number(r.n);
  }
  return out;
}

// The four stat cards. Overdue is a slice of "awaiting payment", not a fifth
// status, so it is counted separately rather than in the CASE above.
async function stats(accountId, filters = {}) {
  const { sql, params } = buildWhere(accountId, { ...filters, status: 'all' });
  const row = await db.getOne(
    `SELECT
       SUM(${UI_STATUS_SQL} = 'draft')                       AS draft_n,
       SUM(CASE WHEN ${UI_STATUS_SQL} = 'draft'    THEN b.amount_due ELSE 0 END) AS draft_amt,
       COUNT(DISTINCT CASE WHEN ${UI_STATUS_SQL} = 'draft' THEN b.xero_tenant_id END) AS draft_entities,
       SUM(${UI_STATUS_SQL} = 'approval')                    AS approval_n,
       SUM(CASE WHEN ${UI_STATUS_SQL} = 'approval' THEN b.amount_due ELSE 0 END) AS approval_amt,
       SUM(${UI_STATUS_SQL} = 'payment')                     AS payment_n,
       SUM(CASE WHEN ${UI_STATUS_SQL} = 'payment'  THEN b.amount_due ELSE 0 END) AS payment_amt,
       SUM(${UI_STATUS_SQL} = 'payment' AND b.due_date < CURDATE()) AS overdue_n,
       SUM(CASE WHEN ${UI_STATUS_SQL} = 'payment' AND b.due_date < CURDATE() THEN b.amount_due ELSE 0 END) AS overdue_amt
     FROM bills b WHERE ${sql}`,
    params
  );
  const n = (v) => Number(v || 0);
  return {
    draft:    { count: n(row?.draft_n),    amount: n(row?.draft_amt), entities: n(row?.draft_entities) },
    approval: { count: n(row?.approval_n), amount: n(row?.approval_amt) },
    payment:  { count: n(row?.payment_n),  amount: n(row?.payment_amt) },
    overdue:  { count: n(row?.overdue_n),  amount: n(row?.overdue_amt) }
  };
}

// Distinct suppliers, for the Contact filter.
//
// Narrowed to the organisations the entity filter has chosen, because the
// two filters are read as one question: having picked a company, the
// contacts worth offering are the ones that company actually buys from. On
// this account the whole list is thousands long and most of it cannot
// return a single row beside the entity already chosen.
//
// The counts narrow with it, for the same reason — "139 bills" beside a
// supplier that has two in the selected organisation would be a number
// about somebody else's company.
function contacts(accountId, tenantIds = null) {
  const scoped = Array.isArray(tenantIds) && tenantIds.length;
  return db.query(
    `SELECT contact_name AS name, COUNT(*) AS n
       FROM bills b
      WHERE b.account_id = ? AND ${LIVE} AND ${IN_USE}
        AND b.contact_name IS NOT NULL AND b.contact_name <> ''
        ${scoped ? `AND b.xero_tenant_id IN (${tenantIds.map(() => '?').join(',')})` : ''}
      GROUP BY contact_name ORDER BY contact_name`,
    scoped ? [accountId, ...tenantIds] : [accountId]
  );
}

// The suppliers one organisation actually buys from. Distinct from
// contacts() above, which spans all forty-odd: a contact exists per Xero
// organisation, so offering the whole list on a row that has already named
// who pays invites a pairing that cannot match a real bill.
function contactsForTenant(accountId, tenantId) {
  return db.query(
    `SELECT contact_name AS name, COUNT(*) AS n
       FROM bills b
      WHERE b.account_id = ? AND b.xero_tenant_id = ? AND ${LIVE} AND ${IN_USE}
        AND b.contact_name IS NOT NULL AND b.contact_name <> ''
      GROUP BY contact_name ORDER BY contact_name`,
    [accountId, tenantId]
  );
}

function getById(accountId, id) {
  return db.getOne(
    `SELECT b.*, ${UI_STATUS_SQL} AS ui_status FROM bills b WHERE b.account_id = ? AND b.id = ?`,
    [accountId, id]
  );
}

// Look up several bills by id, scoped to the account (used by bulk actions).
async function getManyByIds(accountId, ids = []) {
  if (!ids.length) return [];
  return db.query(
    `SELECT b.*, ${UI_STATUS_SQL} AS ui_status
       FROM bills b
      WHERE b.account_id = ? AND b.id IN (${ids.map(() => '?').join(',')})`,
    [accountId, ...ids]
  );
}

// Insert or refresh one bill from a Xero Invoice payload.
// Widths of the VARCHAR columns that take free text straight from Xero. A
// value longer than its column does not fail one row in MySQL — it aborts the
// whole statement, and with it whatever the caller was part-way through. Xero's
// documented maxima are not reliable (Reference is documented as 255 and comes
// back longer), so cut to fit rather than trusting the source.
const WIDTHS = { line_description: 500, account_code: 32, invoice_number: 255, reference: 500, contact_name: 255, currency_code: 8, xero_status: 16 };

function fit(value, column) {
  if (value == null) return null;
  const s = String(value);
  const max = WIDTHS[column];
  return max && s.length > max ? s.slice(0, max) : s;
}

async function upsertFromXero(accountId, tenantId, inv, { isInterco = false, attachmentCount = null } = {}) {
  const num = (v) => (v == null || v === '' ? 0 : Number(v));
  // Xero dates arrive as "/Date(1693526400000+0000)/" on some endpoints and as
  // "2026-09-04T00:00:00" on others; normalise both to a plain DATE.
  const date = (v) => {
    if (!v) return null;
    const ms = /\/Date\((-?\d+)/.exec(v);
    const d = ms ? new Date(Number(ms[1])) : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  };
  const datetime = (v) => {
    if (!v) return null;
    const ms = /\/Date\((-?\d+)/.exec(v);
    const d = ms ? new Date(Number(ms[1])) : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19).replace('T', ' ');
  };

  // Xero's summaryOnly response — which the sync uses, because it is what
  // keeps 41 organisations inside the rate limit — carries neither
  // FullyPaidOnDate nor a populated Payments array. Writing the missing
  // value straight through therefore BLANKED the paid date on every sync:
  // Bills Hub would record the date when it paid a bill, and the next
  // sync, minutes later, would wipe it. The Bills tab's Paid column and its
  // paid-date filter were empty across the whole account as a result.
  //
  // The upsert below keeps the stored date when this sync cannot see one,
  // and clears it only when the bill genuinely owes money again — a
  // reversed payment should not leave a date behind.
  const paidOn = date(inv.FullyPaidOnDate);

  await db.execute(
    `INSERT INTO bills (
       account_id, xero_tenant_id, xero_invoice_id, invoice_number, reference,
       contact_id, contact_name, xero_status, bill_date, due_date, fully_paid_on,
       currency_code, currency_rate, sub_total, total_tax, total,
       amount_paid, amount_due, amount_credited,
       has_attachments, attachment_count, is_interco, updated_date_utc
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       invoice_number = VALUES(invoice_number), reference = VALUES(reference),
       contact_id = VALUES(contact_id), contact_name = VALUES(contact_name),
       xero_status = VALUES(xero_status), bill_date = VALUES(bill_date),
       due_date = VALUES(due_date),
       -- Keep the date we have when this sync could not see one, but let a
       -- bill that is no longer paid lose it.
       fully_paid_on = IF(VALUES(amount_due) > 0, NULL,
                          COALESCE(VALUES(fully_paid_on), fully_paid_on)),
       currency_code = VALUES(currency_code), currency_rate = VALUES(currency_rate),
       sub_total = VALUES(sub_total), total_tax = VALUES(total_tax), total = VALUES(total),
       amount_paid = VALUES(amount_paid), amount_due = VALUES(amount_due),
       amount_credited = VALUES(amount_credited),
       has_attachments = VALUES(has_attachments),
       -- A summary-only sync doesn't know the count; keep what we already had.
       attachment_count = COALESCE(VALUES(attachment_count), attachment_count),
       is_interco = VALUES(is_interco), updated_date_utc = VALUES(updated_date_utc)`,
    [
      accountId, tenantId, inv.InvoiceID,
      fit(inv.InvoiceNumber, 'invoice_number'), fit(inv.Reference, 'reference'),
      inv.Contact?.ContactID || null, fit(inv.Contact?.Name, 'contact_name'),
      fit(inv.Status, 'xero_status') || 'DRAFT',
      date(inv.Date), date(inv.DueDate), paidOn,
      fit(inv.CurrencyCode, 'currency_code'), inv.CurrencyRate == null ? null : Number(inv.CurrencyRate),
      num(inv.SubTotal), num(inv.TotalTax), num(inv.Total),
      num(inv.AmountPaid), num(inv.AmountDue), num(inv.AmountCredited),
      inv.HasAttachments ? 1 : 0, attachmentCount,
      isInterco ? 1 : 0, datetime(inv.UpdatedDateUTC)
    ]
  );

  // Line items arrive only when the list is not summaryOnly. When they are
  // absent the lines already stored are left alone: replacing them with
  // nothing would blank the Account column on every summary read.
  if (Array.isArray(inv.LineItems)) await replaceLines(accountId, tenantId, inv);
}

async function replaceLines(accountId, tenantId, inv) {
  const num = (v) => (v == null || v === '' ? 0 : Number(v));
  const row = await db.getOne(
    'SELECT id FROM bills WHERE account_id = ? AND xero_tenant_id = ? AND xero_invoice_id = ?',
    [accountId, tenantId, inv.InvoiceID]
  );
  if (!row) return;
  await db.transaction(async (conn) => {
    await conn.execute('DELETE FROM bill_lines WHERE bill_id = ?', [row.id]);
    let n = 0;
    for (const li of inv.LineItems) {
      n += 1;
      await conn.execute(
        `INSERT INTO bill_lines (bill_id, line_no, description, account_code, line_amount, tax_amount)
         VALUES (?,?,?,?,?,?)`,
        [row.id, n, fit(li.Description, 'line_description'), fit(li.AccountCode, 'account_code'),
         num(li.LineAmount), num(li.TaxAmount)]
      );
    }
  });
}

// The accounts of one organisation's chart, keyed by code.
async function replaceAccounts(accountId, tenantId, list) {
  await db.transaction(async (conn) => {
    for (const a of list) {
      if (!a.Code) continue;
      await conn.execute(
        `INSERT INTO xero_accounts (account_id, xero_tenant_id, code, name) VALUES (?,?,?,?)
         ON DUPLICATE KEY UPDATE name = VALUES(name)`,
        [accountId, tenantId, String(a.Code).slice(0, 32), a.Name ? String(a.Name).slice(0, 255) : null]
      );
    }
  });
}

async function hasAccounts(accountId, tenantId) {
  const r = await db.getOne(
    'SELECT COUNT(*) AS n FROM xero_accounts WHERE account_id = ? AND xero_tenant_id = ?',
    [accountId, tenantId]);
  return Number(r?.n || 0) > 0;
}

// The lines of a page of bills, with the account name where the chart is
// known. One query for the page, not one per bill.
async function linesFor(accountId, billIds) {
  if (!billIds.length) return new Map();
  const rows = await db.query(
    `SELECT l.bill_id, l.line_no, l.description, l.account_code, l.line_amount,
            a.name AS account_name
       FROM bill_lines l
       JOIN bills b ON b.id = l.bill_id
       LEFT JOIN xero_accounts a
         ON a.account_id = b.account_id AND a.xero_tenant_id = b.xero_tenant_id
        AND a.code = l.account_code
      WHERE b.account_id = ? AND l.bill_id IN (${billIds.map(() => '?').join(',')})
      ORDER BY l.bill_id, l.line_no`,
    [accountId, ...billIds]);
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.bill_id)) by.set(r.bill_id, []);
    by.get(r.bill_id).push(r);
  }
  return by;
}

// Apply a status change we've already made in Xero, so the list reflects it
// without waiting for the next sync.
async function applyStatus(accountId, id, xeroStatus) {
  const res = await db.execute(
    'UPDATE bills SET xero_status = ? WHERE account_id = ? AND id = ?',
    [xeroStatus, accountId, id]
  );
  return res.affectedRows;
}

module.exports = {
  list, listMeta, tabCounts, stats, contacts, contactsForTenant, SORTS, IN_USE, IN_DEFAULT_VIEW,
  getById, getManyByIds, upsertFromXero, replaceAccounts, hasAccounts, linesFor, applyStatus, fit, WIDTHS,
  UI_STATUS_SQL
};
