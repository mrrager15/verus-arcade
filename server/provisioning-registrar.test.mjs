import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { migrate } from './db/migrate.mjs';
import { ProvisioningRepository } from './db/provisioning-repository.mjs';
import { ProvisioningRegistrar, checkRegistrationTransaction } from './provisioning-registrar.mjs';
import { PROVISIONING_ERROR_KEYS, nativeIdentityAddress } from './verus/provisioning-requests.mjs';
import { TESTNET_SYSTEM_ID } from './verus/requests.mjs';

const ARCADE = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp';
const FUNDS = 'RDj4ePxriVANbxdyBapJUjf23LkBYsVxa7';
const PLAYER = 'RPF3kWdJ5LW2B9v4nddcTRiRfv6ZvudmVs';
const OTHER = 'R9txC8e9jmbCdyuSAgRofxqA9nN2qnUHHp';
const hex = (n) => n.toString(16).padStart(64, '0');
const notFound = () => Object.assign(new Error('not found'), { code: -5 });

/**
 * Nagebootste VRSCTEST-daemon: reservering, registratie met returntx, uitzenden, blokken.
 * `tamper(decoded)` mag de gebouwde registratie veranderen, zoals een fout in de daemon of in ons.
 */
function fakeDaemon({ funds = 100, tamper = (d) => d, identityFromMempool = false } = {}) {
  const calls = [];
  const txs = new Map();
  const identities = new Map();
  let tip = 1_369_800;
  let counter = 0;
  let pendingRegistration = null;
  const daemon = {
    calls,
    txs,
    identities,
    get tip() { return tip; },
    /** Eén blok: alles wat uitgezonden is, wordt bevestigd. */
    mine() {
      tip += 1;
      for (const tx of txs.values()) if (tx.confirmations === 0 && !tx.dropped) tx.confirmations = 1;
      if (pendingRegistration && !pendingRegistration.tx.dropped) {
        identities.set(pendingRegistration.identity.identityaddress, { identity: pendingRegistration.identity, blockheight: tip, status: 'active' });
        pendingRegistration = null;
      }
    },
    /** De registratie verdwijnt uit de mempool zonder opgenomen te worden. */
    dropRegistration() { pendingRegistration.tx.dropped = true; pendingRegistration = null; },
    async rpc(method, params = []) {
      calls.push([method, params]);
      if (method === 'getidentity') {
        const found = identities.get(params[0]);
        if (!found) throw notFound();
        return found;
      }
      if (method === 'listunspent') return [{ address: FUNDS, amount: funds, spendable: true }];
      if (method === 'getblockcount') return tip;
      if (method === 'getrawtransaction') {
        const tx = txs.get(params[0]);
        if (!tx || tx.dropped) throw notFound();
        return { txid: params[0], ...tx };
      }
      if (method === 'registernamecommitment') {
        const [name, control, referral, , source] = params;
        assert.equal(control, FUNDS);
        assert.equal(source, FUNDS);
        const txid = hex(++counter);
        // Zoals de echte daemon (21 dec): uitvoer 0 = reservering (commitmenthash), 1 = wisselgeld naar de bron.
        txs.set(txid, { confirmations: 0, expiryheight: tip + 20, vout: [{ value: 0, scriptPubKey: { type: 'cryptocondition', addresses: [control], commitmenthash: {} } }, { value: funds - 0.0001, scriptPubKey: { type: 'pubkeyhash', addresses: [source] } }] });
        return { txid, namereservation: { version: 1, name, parent: '', salt: 'aa'.repeat(32), referral, nameid: nativeIdentityAddress(name) } };
      }
      if (method === 'registeridentity') {
        const [registration, returnTx, feeOffer, source] = params;
        assert.equal(returnTx, true);
        assert.equal(feeOffer, 80);
        assert.equal(source, FUNDS);
        const commitment = txs.get(registration.txid);
        if (!(commitment?.confirmations >= 1)) throw Object.assign(new Error('Invalid or unconfirmed commitment transaction id'), { code: -8 });
        const identityaddress = registration.namereservation.nameid;
        const identity = {
          version: 3, flags: 0, name: registration.identity.name, parent: TESTNET_SYSTEM_ID, identityaddress,
          primaryaddresses: registration.identity.primaryaddresses, minimumsignatures: registration.identity.minimumsignatures,
          revocationauthority: registration.identity.revocationauthority ?? identityaddress, recoveryauthority: registration.identity.recoveryauthority ?? identityaddress,
        };
        const decoded = {
          expiryheight: tip + 20,
          // Zoals de echte daemon: de reservering én haar wisselgeld (zelfde transactie).
          vin: [{ txid: registration.txid, vout: 0 }, { txid: registration.txid, vout: 1 }],
          vout: [
            { n: 0, value: 0, scriptPubKey: { type: 'cryptocondition', addresses: [identityaddress], identityprimary: identity } },
            { n: 1, value: 0, scriptPubKey: { type: 'cryptocondition', addresses: [identityaddress], identityreservation: { ...registration.namereservation } } },
            { n: 2, value: 20, scriptPubKey: { type: 'cryptocondition', addresses: [ARCADE] } },
            { n: 3, value: funds - 0.0001 - 80 - 0.0001, scriptPubKey: { type: 'pubkeyhash', addresses: [FUNDS] } },
          ],
        };
        const built = tamper(structuredClone(decoded));
        daemon.lastBuilt = { hex: `beef${counter}`, decoded: built, identity: built.vout.find((o) => o.scriptPubKey.identityprimary)?.scriptPubKey.identityprimary };
        return daemon.lastBuilt.hex;
      }
      if (method === 'decoderawtransaction') return daemon.lastBuilt.decoded;
      if (method === 'sendrawtransaction') {
        const txid = hex(++counter);
        const tx = { confirmations: 0, expiryheight: daemon.lastBuilt.decoded.expiryheight, vout: daemon.lastBuilt.decoded.vout };
        txs.set(txid, tx);
        pendingRegistration = { tx, identity: daemon.lastBuilt.identity };
        if (identityFromMempool) identities.set(daemon.lastBuilt.identity.identityaddress, { identity: daemon.lastBuilt.identity, blockheight: tip + 1, status: 'active' });
        return txid;
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  };
  return daemon;
}

function setup({ recovery = 'self', name = 'nieuwe-speler', funds, tamper, fundsAddress = FUNDS, blocksPerWait = 1, identityFromMempool = false } = {}) {
  const database = new DatabaseSync(':memory:');
  migrate(database);
  const store = new ProvisioningRepository(database);
  const daemon = fakeDaemon({ funds, tamper, identityFromMempool });
  let clock = Date.UTC(2026, 11, 21, 10);
  store.createOpen({ requestId: 'iAcDcBdNwFffsRV67GgLEZDq33YTZy3FoA', requestHex: '00', walletUri: 'verus://x', recovery, createdAtMs: clock, expiresAtMs: clock + 1_800_000 });
  store.markRequested({ requestId: 'iAcDcBdNwFffsRV67GgLEZDq33YTZy3FoA', name, identityAddress: nativeIdentityAddress(name), primaryAddress: PLAYER, walletRequestJson: '{}', now: clock });
  const registrar = new ProvisioningRegistrar({
    store, rpc: daemon.rpc, arcadeId: ARCADE, fundsAddress, now: () => clock, pollMs: 15_000,
    sleep: async (ms) => { clock += ms; for (let i = 0; i < blocksPerWait; i += 1) daemon.mine(); },
  });
  return { store, daemon, registrar, requestId: 'iAcDcBdNwFffsRV67GgLEZDq33YTZy3FoA' };
}

const sent = (daemon) => daemon.calls.filter(([method]) => method === 'sendrawtransaction').length;

test('goedgekeurde naam: reservering, registratie nagekeken en uitgezonden, ID op de chain', async () => {
  const { store, daemon, registrar, requestId } = setup();
  registrar.approve(requestId);
  const result = await registrar.advance(requestId);
  assert.equal(result.outcome, 'complete');
  assert.deepEqual(result.steps.map((s) => s.action), ['commit', 'register', 'confirm']);
  const registerStep = result.steps[1];
  assert.equal(registerStep.costSats, 8_000_010_000);
  assert.equal(registerStep.referralSats, 2_000_000_000);
  const [commitCall] = daemon.calls.filter(([m]) => m === 'registernamecommitment');
  assert.deepEqual(commitCall[1], ['nieuwe-speler', FUNDS, ARCADE, '', FUNDS]);
  const [registerCall] = daemon.calls.filter(([m]) => m === 'registeridentity');
  const identity = registerCall[1][0].identity;
  assert.deepEqual(identity.primaryaddresses, [PLAYER]);
  assert.equal(identity.revocationauthority, nativeIdentityAddress('nieuwe-speler'));
  assert.equal(identity.recoveryauthority, nativeIdentityAddress('nieuwe-speler'));
  const row = store.get(requestId);
  assert.equal(row.status, 'complete');
  assert.ok(row.registrationTxid && row.commitmentTxid && row.registeredHeight);
  assert.equal(sent(daemon), 1);
});

test('"Arcade@ mag me helpen": intrekken én herstellen bij Arcade@', async () => {
  const { daemon, registrar, requestId } = setup({ recovery: 'arcade' });
  registrar.approve(requestId);
  assert.equal((await registrar.advance(requestId)).outcome, 'complete');
  const identity = daemon.calls.find(([m]) => m === 'registeridentity')[1][0].identity;
  assert.equal(identity.revocationauthority, ARCADE);
  assert.equal(identity.recoveryauthority, ARCADE);
});

test('een afwijkende registratie wordt nooit uitgezonden', async () => {
  const cases = {
    'ander primair adres': (d) => { d.vout[0].scriptPubKey.identityprimary.primaryaddresses = [OTHER]; return d; },
    'herstel bij iemand anders': (d) => { d.vout[0].scriptPubKey.identityprimary.recoveryauthority = ARCADE; return d; },
    'twee handtekeningen nodig': (d) => { d.vout[0].scriptPubKey.identityprimary.minimumsignatures = 2; return d; },
    'andere naam': (d) => { d.vout[0].scriptPubKey.identityprimary.name = 'iets-anders'; return d; },
    'met inhoud': (d) => { d.vout[0].scriptPubKey.identityprimary.contentmultimap = { x: ['y'] }; return d; },
    'geld naar een vreemd adres': (d) => { d.vout.push({ n: 4, value: 1, scriptPubKey: { type: 'pubkeyhash', addresses: [OTHER] } }); return d; },
    'te duur': (d) => { d.vout[3].value -= 5; return d; },
    'geen aanbrenger': (d) => { d.vout.splice(2, 1); return d; },
    'aanbrenger iemand anders': (d) => { d.vout[2].scriptPubKey.addresses = ['i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g']; return d; },
    'reservering zonder aanbrenger': (d) => { d.vout[1].scriptPubKey.identityreservation.referral = ''; return d; },
    'reservering niet gebruikt': (d) => { d.vin.splice(0, 1); return d; },
    'reservering twee keer': (d) => { d.vin.push({ txid: d.vin[0].txid, vout: 0 }); return d; },
  };
  for (const [label, tamper] of Object.entries(cases)) {
    const { store, daemon, registrar, requestId } = setup({ tamper });
    registrar.approve(requestId);
    await assert.rejects(registrar.advance(requestId), { code: 'REGISTRATION_CHECK_FAILED' }, label);
    assert.equal(sent(daemon), 0, label);
    assert.equal(store.get(requestId).status, 'committed', label);
  }
});

test('geld van een ander adres dan het betaaladres wordt geweigerd', () => {
  const row = { name: 'x-speler', identityAddress: nativeIdentityAddress('x-speler'), primaryAddress: PLAYER, recovery: 'self' };
  assert.throws(() => checkRegistrationTransaction({
    decoded: { vin: [{ txid: hex(1), vout: 0 }, { txid: hex(2), vout: 0 }], vout: [] },
    prevouts: [{ value: 0, addresses: [FUNDS], commitment: true }, { value: 100, addresses: [OTHER] }],
    row, fundsAddress: FUNDS, arcadeId: ARCADE, commitmentTxid: hex(1),
  }), { code: 'REGISTRATION_CHECK_FAILED', message: /another address/ });
});

test('te weinig op het betaaladres: niets gereserveerd, aanvraag blijft goedgekeurd', async () => {
  const { store, daemon, registrar, requestId } = setup({ funds: 80.01 });
  registrar.approve(requestId);
  await assert.rejects(registrar.advance(requestId), { code: 'FUNDS_INSUFFICIENT' });
  assert.equal(daemon.calls.some(([m]) => m === 'registernamecommitment'), false);
  assert.equal(store.get(requestId).status, 'approved');
});

test('zonder betaaladres kan er niets gebeuren', async () => {
  const { registrar, requestId } = setup({ fundsAddress: null });
  registrar.approve(requestId);
  await assert.rejects(registrar.advance(requestId), { code: 'NO_FUNDS_ADDRESS' });
});

test('naam intussen door iemand anders genomen: mislukt, niets betaald', async () => {
  const { store, daemon, registrar, requestId } = setup();
  daemon.identities.set(nativeIdentityAddress('nieuwe-speler'), { identity: { primaryaddresses: [OTHER] }, blockheight: 1 });
  registrar.approve(requestId);
  assert.equal((await registrar.advance(requestId)).outcome, 'failed');
  const row = store.get(requestId);
  assert.equal(row.errorKey, PROVISIONING_ERROR_KEYS.nameTaken);
  assert.equal(daemon.calls.some(([m]) => m === 'registernamecommitment'), false);
});

test('nog niet bevestigd: "pending", en een latere run maakt het af', async () => {
  const { daemon, registrar, requestId } = setup({ blocksPerWait: 0 });
  registrar.approve(requestId);
  const first = await registrar.advance(requestId, { maxWaitMs: 60_000 });
  assert.equal(first.outcome, 'pending');
  assert.equal(first.row.status, 'committed');
  daemon.mine();
  const second = await registrar.advance(requestId, { maxWaitMs: 0 });
  assert.equal(second.row.status, 'registered');
  daemon.mine();
  assert.equal((await registrar.advance(requestId, { maxWaitMs: 0 })).outcome, 'complete');
});

test('vervallen registratie: dezelfde reservering opnieuw gebruiken', async () => {
  const { daemon, registrar, requestId, store } = setup({ blocksPerWait: 0 });
  registrar.approve(requestId);
  await registrar.advance(requestId, { maxWaitMs: 0 });
  daemon.mine();
  await registrar.advance(requestId, { maxWaitMs: 0 });
  assert.equal(store.get(requestId).status, 'registered');
  daemon.dropRegistration();
  for (let i = 0; i < 21; i += 1) daemon.mine();
  const again = await registrar.advance(requestId, { maxWaitMs: 0 });
  assert.equal(again.steps[0].action, 'register-expired');
  assert.equal(daemon.calls.filter(([m]) => m === 'registernamecommitment').length, 1, 'the same commitment is reused');
  assert.equal(daemon.calls.filter(([m]) => m === 'registeridentity').length, 2);
  daemon.mine();
  assert.equal((await registrar.advance(requestId, { maxWaitMs: 0 })).outcome, 'complete');
});

test('weigeren kan alleen vóór er iets uitgezonden is', async () => {
  const first = setup();
  first.registrar.reject(first.requestId, 'Geen namen vandaag.');
  assert.equal(first.store.get(first.requestId).status, 'failed');
  assert.equal(first.store.get(first.requestId).errorDesc, 'Geen namen vandaag.');
  const second = setup({ blocksPerWait: 0 });
  second.registrar.approve(second.requestId);
  await second.registrar.advance(second.requestId, { maxWaitMs: 0 });
  assert.throws(() => second.registrar.reject(second.requestId, 'te laat'), { code: 'PROVISIONING_STATE_CONFLICT' });
});

test('een ID die de daemon al uit de mempool toont, is pas klaar na een blok', async () => {
  const { daemon, registrar, requestId, store } = setup({ blocksPerWait: 0, identityFromMempool: true });
  registrar.approve(requestId);
  await registrar.advance(requestId, { maxWaitMs: 0 });
  daemon.mine();
  const sent = await registrar.advance(requestId, { maxWaitMs: 0 });
  assert.equal(sent.row.status, 'registered', 'not complete while the registration is unconfirmed');
  assert.equal(store.get(requestId).status, 'registered');
  daemon.mine();
  const done = await registrar.advance(requestId, { maxWaitMs: 0 });
  assert.equal(done.outcome, 'complete');
});
