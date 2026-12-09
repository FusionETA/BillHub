// Payment batches: a set of bills paid together from one bank account.
//
// A batch maps onto a Xero BatchPayment (PAYBATCH), which constrains its shape:
// Xero's API only accepts batches within a single organisation, in that
// organisation's base currency, containing bills and nothing else. Those rules
// are enforced when the batch is built, not discovered when Xero rejects it.
const db = require('../db');

// Statuses a batch can still be worked on from. A cancelled batch releases its
// bills so they can go into another run.
const LIVE_STATUSES = ['ready', 'downloaded', 'uploaded', 'posted'];

// `includeTest` follows the testing-mode switch. A batch made while testing
// paid nothing and will never go to a bank, so once the switch is off it is
// not one of the files waiting to be dealt with — it is a leftover sitting
// among the real ones looking exactly like them. Hidden rather than deleted:
// turn testing back on and they are all still there.
// The search box on the Bank files screen. One field, because the person
// hunting for a file is rarely the person who made it — they have been told
// one thing about it over chat and it could be any of these: the batch
// reference, the bank, the company paying, a supplier inside the file, or
// the amount. Asking them which kind of thing they have is asking them to
// know something they do not.
//
// Payees are matched with EXISTS rather than another join, so a batch of
// forty lines stays one row instead of arriving forty times.
function searchWhere(search, params) {
  const q = String(search == null ? '' : search).trim();
  if (!q) return null;
  const like = `%${q}%`;
  const cols = ['b.reference', 'b.file_name', 'ba.bank_name', 'ba.name',
                'e.code', 'e.short_name'];
  const parts = cols.map((c) => `${c} LIKE ?`);
  params.push(...cols.map(() => like));
  parts.push(`EXISTS (SELECT 1 FROM payment_batch_lines l
                       WHERE l.batch_id = b.id
                         AND (l.contact_name LIKE ? OR l.reference LIKE ?))`);
  params.push(like, like);
  // A total typed in, same as the Bills screen's box. "2000" should find the
  // RM 2,000.00 file, and it is a number a person actually has to hand.
  const amount = Number(q.replace(/,/g, ''));
  if (Number.isFinite(amount) && /^[\d,.]+$/.test(q)) {
    parts.push('b.total = ?');
    params.push(amount);
  }
  return `(${parts.join(' OR ')})`;
}

// Shared by list() and countMatching() so the two can never disagree about
// what matched — a count that does not match the rows under it is worse than
// no count at all.
function listWhere({ accountId, status, tenantId, includeTest, search }) {
  const where = ['b.account_id = ?'];
  const params = [accountId];
  if (!includeTest) where.push('b.test_mode = 0');
  if (status && status !== 'all') { where.push('b.status = ?'); params.push(status); }
  if (tenantId) { where.push('b.xero_tenant_id = ?'); params.push(tenantId); }
  const s = searchWhere(search, params);
  if (s) where.push(s);
  return { where: where.join(' AND '), params };
}

const LIST_FROM = `FROM payment_batches b
       JOIN bank_accounts ba ON ba.id = b.bank_account_id
       LEFT JOIN entities e
         ON e.account_id = b.account_id AND e.xero_tenant_id = b.xero_tenant_id`;

function list(accountId, { status = null, tenantId = null, limit = 100, includeTest = true, search = null } = {}) {
  const { where, params } = listWhere({ accountId, status, tenantId, includeTest, search });
  return db.query(
    `SELECT b.*, ba.name AS bank_account_name, ba.bank_name, ba.currency_code AS bank_currency,
            e.code AS entity_code, e.short_name AS entity_short
       ${LIST_FROM}
      WHERE ${where}
      ORDER BY b.created_at DESC, b.id DESC
      LIMIT ?`,
    [...params, Number(limit)]
  );
}

// How many batches match, ignoring the limit. The list is capped, and a
// capped list with no count looks exactly like a complete one — which is how
// somebody concludes their file is not there and goes looking in the bank
// portal instead.
async function countMatching(accountId, { status = null, tenantId = null, includeTest = true, search = null } = {}) {
  const { where, params } = listWhere({ accountId, status, tenantId, includeTest, search });
  const row = await db.getOne(`SELECT COUNT(*) AS n ${LIST_FROM} WHERE ${where}`, params);
  return Number(row && row.n) || 0;
}

function getById(accountId, id) {
  return db.getOne(
    `SELECT b.*, ba.name AS bank_account_name, ba.bank_name, ba.account_number AS payer_account,
            ba.xero_account_id, ba.currency_code AS bank_currency, ba.format_key AS bank_format_key,
            e.code AS entity_code, e.short_name AS entity_short,
            e.short_name AS payer_name
       FROM payment_batches b
       JOIN bank_accounts ba ON ba.id = b.bank_account_id
       LEFT JOIN entities e
         ON e.account_id = b.account_id AND e.xero_tenant_id = b.xero_tenant_id
      WHERE b.account_id = ? AND b.id = ?`,
    [accountId, id]
  );
}

function lines(batchId) {
  return db.query(
    'SELECT * FROM payment_batch_lines WHERE batch_id = ? ORDER BY id', [batchId]
  );
}

// Bills already committed to a live batch, so they can't be paid twice.
async function billsInLiveBatches(accountId, billIds = []) {
  if (!billIds.length) return new Map();
  const rows = await db.query(
    `SELECT l.bill_id, b.reference, b.status
       FROM payment_batch_lines l
       JOIN payment_batches b ON b.id = l.batch_id
      WHERE b.account_id = ?
        AND b.test_mode = 0
        AND b.status IN (${LIVE_STATUSES.map(() => '?').join(',')})
        AND l.bill_id IN (${billIds.map(() => '?').join(',')})`,
    [accountId, ...LIVE_STATUSES, ...billIds]
  );
  return new Map(rows.map((r) => [r.bill_id, { reference: r.reference, status: r.status }]));
}

// PAY-0001, PAY-0002, … Unique per account.
async function nextReference(accountId) {
  const row = await db.getOne(
    `SELECT reference FROM payment_batches
      WHERE account_id = ? AND reference REGEXP '^PAY-[0-9]+$'
      ORDER BY CAST(SUBSTRING(reference, 5) AS UNSIGNED) DESC LIMIT 1`,
    [accountId]
  );
  const last = row ? Number(row.reference.slice(4)) : 0;
  return `PAY-${String(last + 1).padStart(4, '0')}`;
}

// Creates the batch and its lines in one transaction, so a failure part-way
// through can't leave bills attached to a batch that has no total.
async function create(accountId, {
  tenantId, bankAccountId, paymentDate, currencyCode, formatKey, fileName, status = 'ready',
  testMode = false, lines: lineRows
}) {
  return db.transaction(async (conn) => {
    const reference = await nextReference(accountId);
    const total = lineRows.reduce((sum, l) => sum + Number(l.amount), 0);

    const [res] = await conn.execute(
      `INSERT INTO payment_batches
        (account_id, xero_tenant_id, reference, bank_account_id, payment_date, currency_code,
         total, line_count, status, test_mode, file_name, format_key)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [accountId, tenantId, reference, bankAccountId, paymentDate, currencyCode,
       total.toFixed(2), lineRows.length, status, testMode ? 1 : 0, fileName || null, formatKey || null]
    );
    const batchId = res.insertId;

    for (const l of lineRows) {
      await conn.execute(
        `INSERT INTO payment_batch_lines
          (batch_id, bill_id, xero_invoice_id, contact_name, payee_account, payee_bank,
           payee_bank_account_name, payee_details, payee_code, payee_email, amount,
           bill_date, reference)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [batchId, l.billId, l.xeroInvoiceId, l.contactName || null,
         l.payeeAccount || null, l.payeeBank || null,
         l.payeeBankAccountName || null, l.payeeDetails || null, l.payeeCode || null, l.payeeEmail || null,
         Number(l.amount).toFixed(2), l.billDate || null, l.reference || null]
      );
    }
    return { id: batchId, reference, total };
  });
}

async function markDownloaded(accountId, id) {
  const res = await db.execute(
    `UPDATE payment_batches
        SET status = IF(status = 'ready', 'downloaded', status),
            downloaded_at = COALESCE(downloaded_at, NOW())
      WHERE account_id = ? AND id = ? AND status IN ('ready','downloaded')`,
    [accountId, id]
  );
  return res.affectedRows;
}

// Called once Xero has accepted the batch payment. `xero_posted_at` is what
// stops a second post — the batch payment id is null when the organisation's
// edition made us pay bill by bill, so it cannot be the thing we check.
//
// Posting no longer implies the file reached the bank. Bills are paid in Xero
// the moment the user marks them paid, while the file still has to be
// downloaded and uploaded to the portal, so `uploaded_at` is stamped only by a
// status that actually means uploaded.
async function markPosted(accountId, id, { xeroBatchPaymentId, payments = [], status = 'uploaded' }) {
  const isUpload = ['uploaded', 'posted'].includes(status);
  await db.transaction(async (conn) => {
    await conn.execute(
      `UPDATE payment_batches
          SET xero_batch_payment_id = ?, xero_posted_at = NOW(), post_error = NULL,
              status = ?, uploaded_at = IF(?, COALESCE(uploaded_at, NOW()), uploaded_at)
        WHERE account_id = ? AND id = ?`,
      [xeroBatchPaymentId, status, isUpload ? 1 : 0, accountId, id]
    );
    // Xero returns the payments in the order they were sent.
    for (const p of payments) {
      if (!p.paymentId || !p.xeroInvoiceId) continue;
      await conn.execute(
        'UPDATE payment_batch_lines SET xero_payment_id = ? WHERE batch_id = ? AND xero_invoice_id = ?',
        [p.paymentId, id, p.xeroInvoiceId]
      );
    }
  });
}

// The bills are already paid in Xero by this point; this is the bookkeeping
// flag that says the file was taken to the banking portal, so the tab can show
// what is still waiting to be sent.
async function markUploaded(accountId, id) {
  const res = await db.execute(
    `UPDATE payment_batches
        SET status = 'uploaded', uploaded_at = COALESCE(uploaded_at, NOW())
      WHERE account_id = ? AND id = ? AND status IN ('ready','downloaded')`,
    [accountId, id]
  );
  return res.affectedRows;
}

// Written per payment rather than in one go at the end, so a run that dies
// halfway leaves an honest record: the bills already paid in Xero are marked
// here too, and a retry can tell them from the ones still owing.
async function recordLinePayment(batchId, xeroInvoiceId, paymentId) {
  await db.execute(
    'UPDATE payment_batch_lines SET xero_payment_id = ? WHERE batch_id = ? AND xero_invoice_id = ?',
    [paymentId, batchId, xeroInvoiceId]
  );
}

async function markLineReceipted(batchId, xeroInvoiceId) {
  await db.execute(
    'UPDATE payment_batch_lines SET receipt_attached = 1 WHERE batch_id = ? AND xero_invoice_id = ?',
    [batchId, xeroInvoiceId]
  );
}

async function markReceiptAttached(accountId, id, fileName) {
  await db.execute(
    `UPDATE payment_batches SET receipt_name = ?, receipt_attached_at = NOW()
      WHERE account_id = ? AND id = ?`,
    [String(fileName).slice(0, 255), accountId, id]
  );
}

async function markPostFailed(accountId, id, message) {
  await db.execute(
    'UPDATE payment_batches SET post_error = ? WHERE account_id = ? AND id = ?',
    [String(message || '').slice(0, 512), accountId, id]
  );
}

// Only a batch that never reached Xero can be cancelled; once a payment exists
// there, reversing it is a Xero operation and not ours to fake.
async function cancel(accountId, id) {
  const res = await db.execute(
    `UPDATE payment_batches SET status = 'cancelled'
      WHERE account_id = ? AND id = ? AND xero_batch_payment_id IS NULL
        AND status IN ('ready','downloaded')`,
    [accountId, id]
  );
  return res.affectedRows;
}

// The four stat cards on the Bank files screen.
async function summary(accountId, { includeTest = true } = {}) {
  const row = await db.getOne(
    `SELECT
       SUM(status = 'ready')                                        AS ready_n,
       SUM(CASE WHEN status = 'ready'      THEN total ELSE 0 END)    AS ready_amt,
       SUM(status = 'downloaded')                                   AS downloaded_n,
       SUM(CASE WHEN status = 'downloaded' THEN total ELSE 0 END)    AS downloaded_amt,
       SUM(status IN ('uploaded','posted'))                         AS uploaded_n,
       SUM(CASE WHEN status IN ('uploaded','posted') THEN total ELSE 0 END) AS uploaded_amt
     FROM payment_batches WHERE account_id = ?${includeTest ? '' : ' AND test_mode = 0'}`,
    [accountId]
  );
  const n = (v) => Number(v || 0);
  return {
    ready: { count: n(row?.ready_n), amount: n(row?.ready_amt) },
    downloaded: { count: n(row?.downloaded_n), amount: n(row?.downloaded_amt) },
    uploaded: { count: n(row?.uploaded_n), amount: n(row?.uploaded_amt) }
  };
}

module.exports = {
  recordLinePayment, markLineReceipted, markReceiptAttached,
  list, countMatching, getById, lines, billsInLiveBatches, nextReference, create,
  markDownloaded, markUploaded, markPosted, markPostFailed, cancel, summary, LIVE_STATUSES
};
