// Checks everything a real sync needs, before running one.
//
//   node scripts/preflight.js            read-only; touches Xero not at all
//   node scripts/preflight.js --xero     also does ONE real Xero call
//
// What it checks depends on XERO_GRANT_SOURCE:
//
//   own       Bills Hub's own tables, its own consent. Self-contained.
//   wazzocr   WazzOCR's tables, borrowed. The default run is the stage-2 dry
//             run: it proves the cross-database GRANTs, proves the encryption
//             key decrypts WazzOCR's token, and reads the granted SCOPES off
//             the stored grant — all without a single Xero call, so WazzOCR's
//             refresh token is not rotated and its live pipeline is untouched.
//
// --xero refreshes the grant to call /connections. In `wazzocr` mode that
// ROTATES WazzOCR's refresh token (Xero invalidates the old one on use). It is
// the same thing WazzOCR itself does many times a day and the new token is
// saved back, but run it when nobody is pushing bills through WazzOCR, and take
// a backup first:
//   SELECT id, refresh_token FROM wazzocr.xero_grants;
require('../lib/env');
const db = require('../db');
const entities = require('../models/entities');
const grantSource = require('../lib/grantSource');
const localTime = require('../lib/localTime');
const xero = require('../lib/xero');

const { GRANTS, CONNECTIONS, WAZZOCR_DB: DB_NAME, BORROWED } = grantSource;

let problems = 0;
let warnings = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, hint) => { problems += 1; console.log(`  FAIL  ${m}`); if (hint) console.log(`        → ${hint}`); };
const warn = (m, hint) => { warnings += 1; console.log(`  warn  ${m}`); if (hint) console.log(`        → ${hint}`); };
const note = (m) => console.log(`  note  ${m}`);

// Whose tables these are, in words, so `own` mode never claims to have proved
// something about WazzOCR that it has not looked at.
const STORE = BORROWED ? `WazzOCR's Xero tables (${DB_NAME})` : "Bills Hub's own Xero tables";

(async () => {
  const withXero = process.argv.includes('--xero');

  console.log(`\nBills Hub preflight — database "${process.env.DB_NAME}", ${grantSource.describe()}\n`);

  console.log('Configuration');
  for (const key of ['DB_HOST', 'DB_NAME', 'APP_ENCRYPTION_KEY', 'XERO_CLIENT_ID', 'XERO_CLIENT_SECRET']) {
    if (process.env[key]) ok(`${key} is set`);
    else bad(`${key} is not set`, 'see .env.example');
  }
  // Catch a half-filled config here, with the variable named, rather than as a
  // DNS failure or a decryption error three sections later.
  const PLACEHOLDER = /^PASTE-|not-real|placeholder|changeme/i;
  for (const key of ['XERO_CLIENT_SECRET', 'APP_ENCRYPTION_KEY', 'DB_HOST', 'DB_USER', 'DB_PASSWORD']) {
    if (PLACEHOLDER.test(process.env[key] || '')) {
      bad(`${key} is still a placeholder`,
          key === 'APP_ENCRYPTION_KEY' && BORROWED
            ? "copy it VERBATIM from WazzOCR's .env — a generated one cannot decrypt its token"
            : 'fill it in before running this');
    }
  }
  if (String(process.env.AUTH_DISABLED).toLowerCase() === 'true') {
    warn('AUTH_DISABLED=true — no sign-in at all.', 'fine on localhost; never on a public host');
  }

  // A borrowed grant reaches every live organisation. The allowlist is the only
  // thing that makes a write structurally impossible, so its absence is a
  // finding here rather than a footnote.
  if (BORROWED) {
    if (xero.ALLOWLIST) ok(`XERO_TENANT_ALLOWLIST limits writes to ${xero.ALLOWLIST.size} organisation(s)`);
    else warn('XERO_TENANT_ALLOWLIST is empty, on a borrowed grant',
              'writes would be allowed to every live organisation — set it while testing');
  }

  console.log('\nOwn database');
  try { await db.ping(); ok('connected'); }
  catch (err) { bad(`cannot connect: ${err.message}`); await finish(); return; }

  const tables = (await db.query('SHOW TABLES')).map((t) => Object.values(t)[0]);
  for (const t of ['accounts', 'entities', 'bills', 'bill_sync_state']) {
    if (tables.includes(t)) ok(`table ${t}`);
    else bad(`table ${t} is missing`, 'run npm run db:migrate');
  }

  // Every time this app shows a person — the activity log above all — is a
  // DATETIME read back through mysql2, which turns the stored string into an
  // instant using *this host's* timezone. A row therefore only reads back as
  // the moment it actually happened while the database's clock and this host's
  // clock agree. Nothing enforces that. Change the droplet's TZ, or move to a
  // database server in another zone, and every timestamp on screen shifts by
  // the difference — silently, with no error anywhere and nothing on the page
  // to suggest it. That is worth a check rather than a comment.
  try {
    const t = await db.getOne(
      "SELECT NOW() AS roundTrip, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ') AS dbUtc");
    const hours = (ms) => (ms / 3600000).toFixed(1).replace('.0', '');

    // Does a time written now read back as now? This is the invariant the
    // activity log rests on, so it is asked directly rather than inferred
    // from the two timezone settings.
    const skew = Math.abs(new Date(t.roundTrip).getTime() - Date.now());
    if (skew < 120000) ok(`a stored time reads back as the moment it happened (${localTime.TIMEZONE} on screen, ${localTime.zoneLabel()})`);
    else bad(`a time stored now reads back ${hours(skew)}h away from now`,
             'the database and this host disagree about the timezone — every time on screen is wrong by that much');

    // And is the database's own clock right? The check above passes happily
    // when both ends are wrong together, which is how a host drifts for weeks
    // without anybody noticing.
    const clock = Math.abs(new Date(t.dbUtc).getTime() - Date.now());
    if (clock >= 120000) {
      warn(`the database clock is ${hours(clock)}h from real UTC`,
           'times will be recorded wrong even though they read back consistently');
    }
  } catch (err) {
    warn(`could not check the database clock: ${err.message}`);
  }

  console.log(`\n${STORE}`);
  let connections = [];
  try {
    connections = await db.query(`SELECT * FROM ${CONNECTIONS}`);
    ok(`SELECT on xero_connections — ${connections.length} row(s)`);
  } catch (err) {
    bad(`cannot read ${CONNECTIONS}: ${err.code || err.message}`,
        BORROWED ? `GRANT SELECT ON \`${DB_NAME}\`.\`xero_connections\` TO '${process.env.DB_USER}'@'%';` : 'run npm run db:migrate');
  }

  let grants = [];
  let allGrants = [];
  try {
    allGrants = await db.query(`SELECT id, account_id, scope FROM ${GRANTS}`);
    ok(`SELECT on xero_grants — ${allGrants.length} grant(s)`);

    // Narrow to the grants this deployment will actually use: the ones its own
    // accounts reach through an active connection, exactly as
    // xeroConnections.getGrantForTenant does at runtime.
    //
    // Reading every row and pooling the scopes was wrong in the one mode where
    // it matters. A borrowed wazzocr.xero_grants holds a row per WazzOCR
    // account; if any other account's grant carried accounting.payments, the
    // pooled string said "ok" while the grant Bills Hub borrows did not have
    // it — and the first real pay run would fail against live organisations.
    const connIds = [];
    for (const a of await db.query('SELECT id FROM accounts')) {
      try { connIds.push(await grantSource.connectionsAccountId(a.id)); } catch { /* reported under Accounts */ }
    }
    const usable = connIds.filter((v) => v !== null && v !== undefined);
    if (usable.length) {
      grants = await db.query(
        `SELECT DISTINCT g.id, g.account_id, g.scope
           FROM ${GRANTS} g JOIN ${CONNECTIONS} c ON c.grant_id = g.id
          WHERE c.status = 'active' AND c.account_id IN (${usable.map(() => '?').join(',')})`,
        usable
      );
    }
    if (!grants.length && allGrants.length) {
      note(`none of the ${allGrants.length} grant(s) is reached by an active connection from this deployment`);
    }
  } catch (err) {
    bad(`cannot read ${GRANTS}: ${err.code || err.message}`,
        BORROWED ? `GRANT SELECT, UPDATE ON \`${DB_NAME}\`.\`xero_grants\` TO '${process.env.DB_USER}'@'%';` : 'run npm run db:migrate');
  }

  // Prove UPDATE without changing anything: assign the column to itself, then
  // roll back. Needs the privilege, leaves no trace either way.
  if (grants.length) {
    try {
      await db.transaction(async (conn) => {
        await conn.execute(`UPDATE ${GRANTS} SET refresh_token = refresh_token WHERE id = ?`, [grants[0].id]);
        throw new Error('__rollback__');
      });
    } catch (err) {
      if (err.message === '__rollback__') ok('UPDATE on xero_grants (no-op, rolled back)');
      else bad(`no UPDATE on ${GRANTS}: ${err.code || err.message}`,
               `GRANT UPDATE ON \`${DB_NAME}\`.\`xero_grants\` TO '${process.env.DB_USER}'@'%';`);
    }
  }

  // ── Scopes, read off the stored grant ─────────────────────────────────────
  // No Xero call: the scope string was recorded at consent. This is the check
  // that decides whether switching to a borrowed grant costs a feature, and it
  // is free to run.
  console.log('\nScopes on the stored grant');
  if (grants.length) {
    note(`read from grant ${grants.map((g) => '#' + g.id).join(', ')}`
      + (allGrants.length > grants.length ? ` — the ${allGrants.length - grants.length} other row(s) in the table are not used here` : ''));
  }
  if (!grants.length) {
    note('no grant to read scopes from');
  } else {
    const withScope = grants.filter((g) => String(g.scope || '').trim());
    if (!withScope.length) {
      warn('the grant records no scope string', 'older grants predate the column — prove them with --xero instead');
    } else {
      if (withScope.some((g) => /\baccounting\.transactions\b/.test(g.scope))) {
        note('a grant here uses the broad accounting.transactions scope (an app predating March 2026)');
      }
      // Per grant, not pooled. Each organisation is reached through one grant,
      // so a scope present on only some of them is a scope some organisations
      // do not have — and pooling the strings reports that as fine.
      for (const [scope, what] of xero.SCOPES_REQUIRED) {
        const lacking = withScope.filter((g) =>
          xero.missingScopes(g.scope).some(([s]) => s === scope));
        if (!lacking.length) { ok(`${scope.padEnd(26)} ${what}`); continue; }
        const which = lacking.length === withScope.length
          ? 'MISSING'
          : `MISSING from grant ${lacking.map((g) => '#' + g.id).join(', ')}`;
        bad(`${scope.padEnd(26)} ${which} — needed for ${what}`,
            BORROWED
              ? `add ${scope} to WazzOCR's XERO_SCOPES, deploy it, and reconnect Xero IN WAZZOCR`
              : `add ${scope} to XERO_SCOPES and reconnect`);
      }
    }
  }

  console.log('\nEncryption key');
  if (grants.length) {
    const xc = require('../models/xeroConnections');
    const sample = connections.find((c) => c.status === 'active');
    if (!sample) bad('no active connection to test the key against');
    else {
      try {
        const g = await xc.getGrantForTenant(sample.account_id, sample.xero_tenant_id);
        // Never print the token; its length is enough to show it decrypted.
        if (g && g.refreshToken) ok(`APP_ENCRYPTION_KEY decrypts the token (${g.refreshToken.length} chars)`);
        else bad('could not load the grant for an active connection');
      } catch (err) {
        bad(err.message, BORROWED
          ? "copy APP_ENCRYPTION_KEY from WazzOCR's .env — do not generate a new one"
          : 'the key has changed since you connected — reconnect Xero');
      }
    }
  }

  console.log('\nAccounts');
  const localAccounts = await db.query('SELECT id, name, wazzocr_account_id FROM accounts ORDER BY id');
  if (!localAccounts.length) {
    bad('no Bills Hub account', `npm run create-account "<name>" <email>${BORROWED ? ' <wazzocrAccountId>' : ''}`);
  }
  const byConnAccount = new Map();
  for (const c of connections) byConnAccount.set(c.account_id, (byConnAccount.get(c.account_id) || 0) + 1);
  const candidates = () => [...byConnAccount.entries()].map(([id, n]) => `${id} (${n} orgs)`).join(', ') || 'none';

  for (const a of localAccounts) {
    if (!BORROWED) {
      // The mapping is a `wazzocr` mode concept; in own mode it is correctly null.
      const n = byConnAccount.get(a.id) || 0;
      if (n) ok(`account ${a.id} "${a.name}" — ${n} organisation(s) connected`);
      else warn(`account ${a.id} "${a.name}" has no Xero connection`, 'press Connect Xero in the header');
      if (a.wazzocr_account_id != null) {
        note(`account ${a.id} has wazzocr_account_id ${a.wazzocr_account_id}, unused in own mode`);
      }
    } else if (a.wazzocr_account_id == null) {
      bad(`account ${a.id} "${a.name}" has no wazzocr_account_id`,
          `candidates in ${DB_NAME}: ${candidates()}`);
    } else if (!byConnAccount.has(a.wazzocr_account_id)) {
      bad(`account ${a.id} points at WazzOCR account ${a.wazzocr_account_id}, which has no connections`,
          `candidates: ${candidates()}`);
    } else {
      ok(`account ${a.id} "${a.name}" → WazzOCR account ${a.wazzocr_account_id} (${byConnAccount.get(a.wazzocr_account_id)} orgs)`);
    }
  }

  console.log('\nOrganisations that would sync, and their derived codes');
  for (const a of localAccounts) {
    let connAccountId;
    try { connAccountId = await grantSource.connectionsAccountId(a.id); }
    catch { continue; }   // already reported above as a missing mapping
    let list = [];
    try { list = await entities.listSyncable(a.id, connAccountId); }
    catch (err) { bad(err.message); continue; }
    if (!list.length) { warn(`account ${a.id} has no syncable organisations`); continue; }
    console.log(`  account ${a.id}: ${list.length} organisation(s)`);
    const seen = new Map();
    for (const t of list) {
      const code = t.code || entities.codeFrom(t.tenant_name);
      const short = t.short_name || entities.shortNameFrom(t.tenant_name);
      seen.set(code, (seen.get(code) || 0) + 1);
      console.log(`      ${code.padEnd(8)} ${short.padEnd(30)} ${t.code ? '' : '(would be created)'}`);
    }
    const clashes = [...seen.entries()].filter(([, n]) => n > 1);
    if (clashes.length) {
      note(`${clashes.length} code(s) would collide and get a numeric suffix: ${clashes.map(([c]) => c).join(', ')}`);
    }
  }

  if (withXero) {
    console.log(`\nLive Xero call${BORROWED ? '  (this rotates WazzOCR\'s shared refresh token)' : ''}`);
    const target = localAccounts[0];
    let connAccountId = null;
    try { connAccountId = target && await grantSource.connectionsAccountId(target.id); } catch { /* reported above */ }
    const conn = connections.find((c) => c.account_id === connAccountId && c.status === 'active');
    if (!target || !conn) bad('nothing to call with — fix the problems above first');
    else {
      try {
        const token = await xero.accessTokenFor(target.id, conn.xero_tenant_id);
        ok('refreshed the grant and got an access token');
        const live = await xero.fetchTenants(token);
        ok(`Xero reports ${live.length} organisation(s) reachable with this token`);
        const known = new Set(connections.filter((c) => c.status === 'active').map((c) => c.xero_tenant_id));
        const missing = live.filter((t) => !known.has(t.tenantId));
        if (missing.length) {
          note(`${missing.length} org(s) Xero allows but the connections table has not recorded: ${missing.map((t) => t.tenantName).join(', ')}`);
          console.log(`        → reconnect ${BORROWED ? 'in WazzOCR' : 'here'} to pick them up`);
        } else ok('the connections table matches what Xero allows');
      } catch (err) {
        bad(`Xero call failed: ${err.message}`);
      }
    }
  } else {
    console.log('\n  (skipped the live Xero call — add --xero to include it)');
  }

  await finish();

  async function finish() {
    const bits = [];
    if (problems) bits.push(`${problems} problem(s)`);
    if (warnings) bits.push(`${warnings} warning(s)`);
    console.log(bits.length ? `\n${bits.join(', ')}.\n` : '\nAll checks passed.\n');
    await db.close();
    process.exit(problems ? 1 : 0);
  }
})().catch(async (err) => {
  console.error('\npreflight FAILED:', err.message, '\n');
  try { await db.close(); } catch { /* already closed */ }
  process.exit(1);
});
