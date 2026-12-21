/**
 * Fase 9-B: "kies je naam" — aanvragen bekijken en goedgekeurde namen registreren (operator-commando).
 *
 *   list [--all]                  → lopende aanvragen (alleen lezen)
 *   show <aanvraag>               → één aanvraag (alleen lezen; nooit het zout van de reservering)
 *   funds                         → betaaladres en saldo (alleen lezen)
 *   funds-create                  → nieuw betaaladres in de wallet maken en bewaren
 *                                   (ACK CREATE_VRSCTEST_PROVISIONING_FUNDS). Vullen doet een mens.
 *   approve <aanvraag> [--max-wait <s>]
 *                                 → goedkeuren en registreren: reservering, wachten, registratie
 *                                   nakijken en uitzenden, wachten tot de ID op de chain staat
 *                                   (ACK REGISTER_VRSCTEST_IDENTITY). Kost 80 VRSCTEST van het
 *                                   betaaladres, waarvan 20 naar Arcade@. Alleen na Simons "ja"
 *                                   voor deze ene naam.
 *   reconcile [<aanvraag>] [--max-wait <s>]
 *                                 → goedgekeurde aanvragen verder afwerken (ACK REGISTER_VRSCTEST_IDENTITY)
 *   reject <aanvraag> <reden…>    → weigeren vóór er iets uitgezonden is; Mobile ziet de reden
 *                                   (ACK REJECT_VRSCTEST_IDENTITY_REQUEST)
 *
 * Exitcode: 0 klaar, 3 nog niet bevestigd (later `reconcile`), 1 geblokkeerd of fout.
 * Betaaladres: ARCADE_PROVISIONING_FUNDS of server/data/provisioning-funds.json. Geld komt
 * alleen van dat adres (de testnet-wallet wordt gedeeld met andere projecten).
 * Geen service-sleutel nodig: registreren doet de wallet van de daemon. Alleen VRSCTEST.
 * Niet tijdens de nachtcyclus (server/data/daily-cycle.lock).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

try { if (fs.existsSync('.env')) process.loadEnvFile('.env'); } catch { /* omgeving levert het */ }
(await import('../../server/test-rounds.mjs')).applyTestRoundEnvironment();
const { loadConfig } = await import('../../server/config.mjs');
const { migrate } = await import('../../server/db/migrate.mjs');
const { ProvisioningRepository } = await import('../../server/db/provisioning-repository.mjs');
const { ProvisioningBlockedError, ProvisioningRegistrar } = await import('../../server/provisioning-registrar.mjs');
const { REAL_OPERATOR } = await import('../../server/test-rounds.mjs');
const { rpc } = await import('../../server/rpc.mjs');

const args = process.argv.slice(2);
const takeFlag = (name, fallback) => {
  const at = args.indexOf(name);
  return at === -1 ? fallback : args.splice(at, 2)[1];
};
const maxWaitSeconds = Number(takeFlag('--max-wait', '600'));
const all = args.includes('--all') ? (args.splice(args.indexOf('--all'), 1), true) : false;
const [action, ...rest] = args;
const usage = 'Gebruik: node scripts/operator/provision.mjs list [--all] | show <aanvraag> | funds | funds-create | approve <aanvraag> [--max-wait s] | reconcile [<aanvraag>] [--max-wait s] | reject <aanvraag> <reden…>';
const acks = {
  'funds-create': 'CREATE_VRSCTEST_PROVISIONING_FUNDS',
  approve: 'REGISTER_VRSCTEST_IDENTITY',
  reconcile: 'REGISTER_VRSCTEST_IDENTITY',
  reject: 'REJECT_VRSCTEST_IDENTITY_REQUEST',
};
const arity = { list: [0, 0], show: [1, 1], funds: [0, 0], 'funds-create': [0, 0], approve: [1, 1], reconcile: [0, 1], reject: [2, Infinity] };
if (!(action in arity) || rest.length < arity[action][0] || rest.length > arity[action][1]) throw new Error(usage);
if (!Number.isSafeInteger(maxWaitSeconds) || maxWaitSeconds < 0 || maxWaitSeconds > 3600) throw new Error('--max-wait moet tussen 0 en 3600 seconden liggen');
if (acks[action] && process.env.VERUS_OPERATOR_ACK !== acks[action]) throw new Error(`Zet VERUS_OPERATOR_ACK=${acks[action]} voor ${action}`);

const runtime = loadConfig();
if (runtime.network !== 'vrsctest') throw new Error('Alleen VRSCTEST');
const info = await rpc('getinfo');
if (info?.name !== 'VRSCTEST' || info?.testnet !== true) throw new Error('De daemon is niet VRSCTEST');
if (acks[action] && fs.existsSync(path.resolve('server', 'data', 'daily-cycle.lock'))) {
  throw new Error('De nachtcyclus loopt (server/data/daily-cycle.lock): probeer het later');
}

const databasePath = process.env.ARCADE_DATABASE_PATH ?? path.resolve('server', 'data', 'arcade.sqlite');
const database = new DatabaseSync(databasePath);
database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
migrate(database);
const store = new ProvisioningRepository(database);

const FUNDS_FILE = path.resolve('server', 'data', 'provisioning-funds.json');
const fundsAddress = process.env.ARCADE_PROVISIONING_FUNDS
  ?? (fs.existsSync(FUNDS_FILE) ? JSON.parse(fs.readFileSync(FUNDS_FILE, 'utf8')).address : null);

/** Wat we tonen: nooit het zout van de reservering of de aanvraag-JSON. */
function summary(row) {
  const commitment = row.commitmentJson ? JSON.parse(row.commitmentJson) : null;
  return {
    requestId: row.requestId, status: row.status, name: row.name ? `${row.name}.VRSCTEST@` : null, identityAddress: row.identityAddress,
    playerAddress: row.primaryAddress, recovery: row.recovery, requestedAt: row.requestedAtMs ? new Date(row.requestedAtMs).toISOString() : null,
    commitmentTxid: row.commitmentTxid, registrationTxid: row.registrationTxid, cost: commitment?.registration?.costSats != null ? commitment.registration.costSats / 1e8 : null,
    registeredHeight: row.registeredHeight, error: row.errorDesc,
  };
}
const print = (value) => console.log(JSON.stringify(value, null, 2));
const COIN = 100_000_000;

async function fundsBalance(address) {
  const utxos = await rpc('listunspent', [0, 9_999_999, [address]]);
  return utxos.filter((u) => u.address === address).reduce((sum, u) => sum + Math.round(u.amount * COIN), 0) / COIN;
}

let exitCode = 0;
try {
  if (action === 'list') {
    const statuses = all ? ['open', 'requested', 'approved', 'committed', 'registered', 'complete', 'failed', 'expired'] : ['requested', 'approved', 'committed', 'registered'];
    store.expireOpen(Date.now());
    print({ operation: 'provision-list', requests: store.list(statuses).map(summary) });
  } else if (action === 'show') {
    const row = store.get(rest[0]);
    if (!row) throw new Error('Onbekende aanvraag');
    print({ operation: 'provision-show', ...summary(row) });
  } else if (action === 'funds') {
    print({ operation: 'provision-funds', address: fundsAddress, balance: fundsAddress ? await fundsBalance(fundsAddress) : null, needsPerName: 80.02 });
  } else if (action === 'funds-create') {
    if (fundsAddress) throw new Error(`Er is al een betaaladres: ${fundsAddress}`);
    const address = await rpc('getnewaddress', []);
    const checked = await rpc('validateaddress', [address]);
    if (!/^R/.test(address) || checked?.ismine !== true) throw new Error('De wallet gaf geen eigen R-adres');
    fs.writeFileSync(FUNDS_FILE, `${JSON.stringify({ address, createdAt: new Date().toISOString(), purpose: 'Verus Arcade: namen registreren (fase 9-B)' }, null, 2)}\n`, { flag: 'wx' });
    print({ operation: 'provision-funds-create', address, balance: 0, next: 'Stuur hier zelf ±81 VRSCTEST per naam heen; Claude verstuurt nooit munten.' });
  } else if (action === 'reject') {
    const registrar = new ProvisioningRegistrar({ store, rpc, arcadeId: REAL_OPERATOR.iAddress, fundsAddress });
    print({ operation: 'provision-reject', ...summary(registrar.reject(rest[0], rest.slice(1).join(' '))) });
  } else {
    const registrar = new ProvisioningRegistrar({
      store, rpc, arcadeId: REAL_OPERATOR.iAddress, fundsAddress,
      log: (line) => console.error(`[provision] ${line}`),
    });
    if (action === 'approve') {
      const row = store.get(rest[0]);
      if (!row) throw new Error('Onbekende aanvraag');
      if (row.status === 'requested') registrar.approve(row.requestId);
    }
    const ids = action === 'approve' || rest[0] ? [rest[0]] : store.list(['approved', 'committed', 'registered']).map((row) => row.requestId);
    const results = [];
    for (const requestId of ids) {
      const result = await registrar.advance(requestId, { maxWaitMs: maxWaitSeconds * 1000 });
      results.push({ ...summary(result.row), outcome: result.outcome, steps: result.steps });
      if (result.outcome === 'pending' && exitCode === 0) exitCode = 3;
      if (result.outcome === 'failed') exitCode = 1;
    }
    print({ operation: `provision-${action}`, results });
  }
} catch (error) {
  exitCode = 1;
  const blocked = error instanceof ProvisioningBlockedError;
  print({ operation: `provision-${action}`, outcome: 'blocked', code: error.code ?? null, error: error.message, ...(blocked && error.details ? { details: error.details } : {}) });
} finally {
  database.close();
}
process.exit(exitCode);
