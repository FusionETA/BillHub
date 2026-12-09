// Bank files API.
//
//   GET    /api/payments                 the Bank files view model
//   POST   /api/payments/sync            pull bank accounts + payee details from Xero
//   GET    /api/payments/bank-accounts   paying accounts, with their file formats
//   PATCH  /api/payments/bank-accounts/:id
//   GET    /api/payments/formats         available file layouts
//   PUT    /api/payments/formats/:key    create or edit this account's layout
//   GET    /api/payments/payees          supplier bank details
//   PUT    /api/payments/payees/:tenantId/:contactId
//   POST   /api/payments/preview         dry-run a batch: totals, warnings, sample file
//   POST   /api/payments/batches         create a batch
//   GET    /api/payments/batches/:id/file    download it
//   POST   /api/payments/batches/:id/uploaded   confirm sent, and post to Xero
//   POST   /api/payments/batches/:id/receipt   attach the bank's acknowledgement
//   POST   /api/payments/batches/:id/cancel
const express = require('express');
const router = express.Router();

const payments = require('./payments');
const batches = require('../models/batches');
const bankAccounts = require('../models/bankAccounts');
const bankFormats = require('../models/bankFormats');
const payees = require('../models/payees');
const syncState = require('../models/syncState');
const entities = require('../models/entities');
const grantSource = require('../lib/grantSource');
const vm = require('./viewModel');
const testMode = require('../lib/testMode');
const { attachUser, requireAuth } = require('../auth/middleware');

router.use(attachUser, requireAuth);

function needAccount(req, res) {
  if (!req.user.account_id) { res.status(400).json({ error: 'This user has no account.' }); return null; }
  return req.user.account_id;
}

// Same split as the bills router: a Xero auth problem is not a lost session.
// The label for money on screen: the organisations' own base currency, or
// nothing at all when they disagree — see models/entities.currencyFor.
async function currencyFor(req) {
  const connAccountId = await grantSource.connectionsAccountId(req.user.account_id);
  return entities.currencyFor(req.user.account_id, connAccountId);
}

// `accountId` is optional, and when given any Xero tenant id in the message
// is swapped for the organisation it names — the allowlist refuses by GUID,
// and a toast reading "may not write to e1434619-aa20-…" tells nobody which
// company to go and fix.
async function fail(res, err, fallback = 500, accountId = null) {
  const xeroAuth = err.statusCode === 401;
  const message = accountId
    ? await entities.describeTenantsIn(accountId, err.message)
    : err.message;
  res.status(xeroAuth ? 424 : (err.statusCode || fallback))
     .json({ error: message, ...(xeroAuth ? { needsXeroReconnect: true } : {}) });
}

// ── The view ────────────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const cur = await currencyFor(req);
    const currency = cur.symbol;
    // Test batches belong to testing mode. With the switch off they are not
    // files anyone has to act on, and sitting in the same list as the real
    // ones is exactly how someone ends up uploading nothing to the bank.
    const includeTest = await testMode.isOn(accountId);
    // The search box. Scoped here rather than in the browser because the list
    // is capped at 100 and there are several hundred batches: filtering what
    // was already fetched would quietly search the most recent 100 only, and
    // report "nothing found" for a file that exists.
    const search = String(req.query.q || '').trim() || null;
    const LIMIT = 100;
    const listOpts = { status: req.query.status || null, includeTest, search };
    const [batchRows, matched, stats, bankSummary, payeeSummary, lastSynced, syncFailures] = await Promise.all([
      batches.list(accountId, { ...listOpts, limit: LIMIT }),
      batches.countMatching(accountId, listOpts),
      batches.summary(accountId, { includeTest }),
      bankAccounts.summary(accountId),
      payees.summary(accountId),
      syncState.payeesLastSyncedAt(accountId),
      syncState.payeesFailing(accountId)
    ]);

    const cards = [];
    for (const b of batchRows) {
      cards.push(vm.batchCard(b, await batches.lines(b.id), currency));
    }

    res.json({
      bankStats: vm.bankStatCards(stats, bankSummary, currency),
      batchCards: cards,
      search,
      // What matched, and what the cap let through. Equal means the list is
      // complete; different means narrow the search rather than scroll.
      matched,
      shown: cards.length,
      limit: LIMIT,
      payeeWarning: payeeSummary.missing
        ? `${payeeSummary.missing} supplier${payeeSummary.missing === 1 ? ' has' : 's have'} no bank account number.`
        : null,
      unconfiguredFormats: bankSummary.unconfigured,
      // When the suppliers and bank accounts on this screen were last read
      // from Xero. A contact created in Xero since then is not here yet, which
      // is the first thing to know when one cannot be found.
      lastSyncedAt: lastSynced,
      syncFailures,
      testMode: includeTest,
      currency
    });
  } catch (err) {
    console.error('[payments] view failed:', err.message);
    await fail(res, err, 500, accountId);
  }
});

router.post('/sync', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    res.json(await payments.syncAll(accountId));
  } catch (err) {
    console.error('[payments] sync failed:', err.message);
    await fail(res, err, 500, accountId);
  }
});

// ── Paying accounts ─────────────────────────────────────────────────────────

router.get('/bank-accounts', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const rows = await bankAccounts.listByAccount(accountId, {
      tenantId: req.query.tenantId || null,
      enabledOnly: req.query.all !== 'true'
    });
    res.json({ bankAccounts: rows.map(vm.bankAccountRow) });
  } catch (err) { await fail(res, err, 500, accountId); }
});

router.patch('/bank-accounts/:id(\\d+)', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const n = await bankAccounts.update(accountId, Number(req.params.id), req.body || {});
    if (!n) return res.status(404).json({ error: 'Paying account not found.' });
    res.json({ ok: true, bankAccount: vm.bankAccountRow(await bankAccounts.getById(accountId, Number(req.params.id))) });
  } catch (err) { await fail(res, err, 500, accountId); }
});

// ── File layouts ────────────────────────────────────────────────────────────

router.get('/formats', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const rows = await bankFormats.listForAccount(accountId);
    res.json({ formats: rows.map(vm.bankFormatRow) });
  } catch (err) { await fail(res, err, 500, accountId); }
});

router.put('/formats/:key', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  const key = String(req.params.key || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/i.test(key)) {
    return res.status(400).json({ error: 'A format key is 2–64 letters, digits or hyphens.' });
  }
  try {
    const body = req.body || {};
    if (body.columns !== undefined) {
      if (!Array.isArray(body.columns) || !body.columns.length) {
        return res.status(400).json({ error: 'columns must be a non-empty array.' });
      }
      const bad = body.columns.find((c) => !c || (c.field == null && c.literal == null));
      if (bad) return res.status(400).json({ error: 'Every column needs a "field" or a "literal".' });
    }
    await bankFormats.upsertForAccount(accountId, key, body);
    res.json({ ok: true, format: vm.bankFormatRow(await bankFormats.get(accountId, key)) });
  } catch (err) { await fail(res, err, 500, accountId); }
});

router.delete('/formats/:key', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const n = await bankFormats.removeForAccount(accountId, req.params.key);
    if (!n) return res.status(404).json({ error: 'No layout of your own with that key.' });
    res.json({ ok: true });
  } catch (err) { await fail(res, err, 500, accountId); }
});

// ── Payees ──────────────────────────────────────────────────────────────────

router.get('/payees', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const rows = await payees.listByAccount(accountId, {
      tenantId: req.query.tenantId || null,
      missingOnly: req.query.missing === 'true'
    });
    res.json({ payees: rows.map(vm.payeeRow), summary: await payees.summary(accountId) });
  } catch (err) { await fail(res, err, 500, accountId); }
});

router.put('/payees/:tenantId/:contactId', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    await payees.setManual(accountId, req.params.tenantId, req.params.contactId, req.body || {});
    res.json({ ok: true, payee: vm.payeeRow(await payees.get(accountId, req.params.tenantId, req.params.contactId)) });
  } catch (err) { await fail(res, err, 500, accountId); }
});

// ── Batches ─────────────────────────────────────────────────────────────────

// Dry run: everything createBatch would check, plus the file it would produce,
// without writing anything.
router.post('/preview', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const planned = await payments.planRuns(accountId, req.body || {});
    const { render } = require('../lib/bankFile');
    const nextRef = await batches.nextReference(accountId);

    const files = planned.runs.map((run) => {
      if (!run.format) {
        return { rail: run.rail, railLabel: run.railLabel, lineCount: run.lines.length,
                 total: vm.money(run.total), format: null, filePreview: null, fileName: null,
                 warnings: run.warnings };
      }
      const sample = render(run.format, {
        reference: nextRef,
        payment_date: planned.paymentDate,
        currency_code: planned.currencyCode,
        total: run.total,
        line_count: run.lines.length,
        payer_name: planned.bank.entity_short,
        payer_account: planned.bank.account_number,
        entity_code: planned.bank.entity_code
      }, run.lines.map(payments.lineForRender));
      return {
        rail: run.rail,
        railLabel: run.railLabel,
        lineCount: run.lines.length,
        total: vm.money(run.total),
        format: vm.bankFormatRow(run.format),
        filePreview: sample.text.split(/\r?\n/).slice(0, 12).join('\n'),
        fileName: sample.fileName,
        // Both sets: planRuns catches what is missing, the renderer catches
        // what the layout cannot carry.
        warnings: [...run.warnings, ...(sample.warnings || [])]
      };
    });

    res.json({
      reference: nextRef,
      // The dialog says what the button will do, and in testing mode it does
      // something different, so the preview is where that has to come from.
      testMode: await testMode.isOn(accountId),
      // Whether a recharge posts itself. The dialog promised the opposite
      // for months after this was switched on by default.
      autoPost: Boolean(Number((await require('../models/recharge').getSettings(accountId)).auto_post)),
      bankAccount: vm.bankAccountRow(planned.bank),
      paymentDate: planned.paymentDate,
      currency: planned.currencyCode || '',
      total: vm.money(planned.runs.reduce((s, x) => s + x.total, 0)),
      lineCount: planned.runs.reduce((s, x) => s + x.lines.length, 0),
      // One entry per rail. A run of suppliers alone has one; add a utility
      // and there are two, because they are two uploads at the bank.
      files,
      // The dialog shows this list on its own, so it has to read once. The
      // planner already names every payee missing an account in one line; the
      // renderer then repeats each of them individually, which turned one
      // problem into three paragraphs saying the same thing. Keep the
      // renderer's other warnings — a bank it cannot map, a field too long for
      // the mode — because those are things the summary does not cover.
      warnings: [...new Set(files.flatMap((f) => f.warnings))]
        .filter((w) => !/ has no (bank|biller) account number\.$/.test(w)),
      missingPayeeAccounts: planned.runs.flatMap((x) => x.missingPayeeAccounts)
    });
  } catch (err) { await fail(res, err, 500, accountId); }
});

router.post('/batches', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const made = await payments.createRuns(accountId, req.body || {});
    if (!made.length) throw Object.assign(new Error('Nothing to pay.'), { statusCode: 400 });
    res.status(201).json({
      ok: true,
      batches: made.map((b) => ({ id: b.id, reference: b.reference, format: b.format, lineCount: b.line_count ?? b.lineCount ?? (b.lines || []).length })),
      // Kept for anything still expecting one.
      ...made[0]
    });
  } catch (err) {
    console.error('[payments] create batch failed:', err.message);
    await fail(res, err, 400, accountId);
  }
});

router.get('/batches/:id(\\d+)', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const batch = await batches.getById(accountId, Number(req.params.id));
    if (!batch) return res.status(404).json({ error: 'Batch not found.' });
    const cur = await currencyFor(req);
    const currency = cur.symbol;
    res.json({ batch: vm.batchCard(batch, await batches.lines(batch.id), currency) });
  } catch (err) { await fail(res, err, 500, accountId); }
});

const extOf = (name) => String(name || '').split('.').pop().toLowerCase();

// A macro-enabled workbook is a different type from a plain one, and Excel
// checks that the type matches the extension before it will open anything.
const MIME = {
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv; charset=utf-8',
  txt: 'text/plain; charset=utf-8'
};
const mimeFor = (name) => MIME[extOf(name)] || 'application/octet-stream';

// Downloading is what moves a batch from ready to downloaded, so the list shows
// what is still waiting to be sent to the bank.
router.get('/batches/:id(\\d+)/file', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const { text, buffer, fileName, batch } = await payments.renderFile(accountId, Number(req.params.id));
    if (batch.status === 'cancelled') return res.status(409).json({ error: 'That batch was cancelled.' });
    await batches.markDownloaded(accountId, batch.id);
    // The name the renderer produced wins over the one stored when the batch
    // was created. They differ when the bank's own workbook is not on this
    // server: the batch was named .xlsm from the layout, and what came out is
    // the .xlsx fallback sheet. Serving one as the other is exactly what Excel
    // means by "the file format or file extension is not valid".
    const stored = batch.file_name || fileName;
    const name = extOf(stored) === extOf(fileName) ? stored : fileName;
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    if (buffer) {
      res.setHeader('Content-Type', mimeFor(name));
      return res.send(buffer);
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send(text);
  } catch (err) { await fail(res, err, 500, accountId); }
});

// Confirming the file reached the banking portal. The bills were paid in Xero
// when the user marked them paid, so for those this is only a bookkeeping flag
// — posting again would pay them twice. A batch created before that change, or
// one whose posting failed, still has nothing in Xero, and this is where it
// gets recorded.
router.post('/batches/:id(\\d+)/uploaded', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const id = Number(req.params.id);
    const batch = await batches.getById(accountId, id);
    if (!batch) return res.status(404).json({ error: 'Batch not found.' });
    if (batch.status === 'cancelled') return res.status(409).json({ error: `Batch ${batch.reference} was cancelled.` });

    // A test batch has nothing in Xero and is never going to, so posting it
    // here would be the one write testing mode was meant to prevent.
    if (batch.xero_posted_at || batch.test_mode) {
      await batches.markUploaded(accountId, id);
      return res.json({
        ok: true, alreadyPosted: true, testMode: Boolean(batch.test_mode), reference: batch.reference
      });
    }

    const out = await payments.postToXero(accountId, id, {
      reference: (req.body || {}).reference || null
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    console.error('[payments] marking uploaded failed:', err.message);
    await fail(res, err, 500, accountId);
  }
});

// The file arrives as raw bytes with its own Content-Type, and its name in a
// header — no multipart parser to add for a single field. express.json above
// ignores it, because a PDF is not application/json.
router.post('/batches/:id(\\d+)/receipt',
  express.raw({ type: () => true, limit: '12mb' }),
  async (req, res) => {
    const accountId = needAccount(req, res); if (!accountId) return;
    try {
      const out = await payments.attachReceipt(accountId, Number(req.params.id), {
        fileName: req.get('X-File-Name') || 'receipt.pdf',
        contentType: req.get('Content-Type'),
        bytes: req.body,
        replace: req.query.replace === '1',
        // A slip proves the money left; a receipt is what the bank sent back.
        // Different documents, so different names on the bill.
        kind: req.query.kind === 'slip' ? 'payment-slip' : 'bank-receipt'
      });
      res.json({ ok: true, ...out });
    } catch (err) {
      console.error('[payments] attaching the receipt failed:', err.message);
      await fail(res, err, 500, accountId);
    }
  });

router.post('/batches/:id(\\d+)/cancel', async (req, res) => {
  const accountId = needAccount(req, res); if (!accountId) return;
  try {
    const n = await batches.cancel(accountId, Number(req.params.id));
    if (!n) {
      return res.status(409).json({
        error: 'Only a batch that has not reached Xero can be cancelled. Reverse the payment in Xero instead.'
      });
    }
    res.json({ ok: true });
  } catch (err) { await fail(res, err, 500, accountId); }
});

module.exports = router;
