#!/usr/bin/env node
/**
 * V1 opslag-ID: de voorraad lege opslag-ID's die als cadeau in een koppel-QR gaan. Alleen VRSCTEST.
 *
 *   status                                   voorraad per status, betaaladres (alleen lezen)
 *   plan --count <n> --fund <VRSCTEST>       namen en cadeausleutels kiezen, nakijken; zendt niets uit
 *   commit <partij>                          naamreserveringen, één per keer, elk na de vorige bevestiging
 *                                            (ACK REGISTER_VRSCTEST_STORAGE_GIFTS)
 *   register <partij> [--send]               registraties bouwen en nakijken; met --send uitzenden, één per keer
 *                                            (--send: ACK REGISTER_VRSCTEST_STORAGE_GIFTS)
 *   fund <partij> [--send]                   één transactie die elk cadeau-adres het bedrag geeft, nakijken;
 *                                            met --send uitzenden; na bevestiging staan de cadeaus klaar
 *                                            (--send: ACK FUND_VRSCTEST_STORAGE_GIFTS)
 *   --max-wait <s>                           hoe lang op een bevestiging wachten (standaard 600)
 *
 * Een cadeau-ID: sub-ID onder dudecoin, primair de cadeausleutel (uit 32 bytes entropie, zoals
 * Verus Mobile ze afleidt), intrekken en herstellen bij zichzelf, leeg, met eigen munten op de
 * cadeausleutel (Mobile eist dat; plan.js 301–312). Ontwerp: werkmap/plan/v1-opslag-id.md (privé).
 *
 * Alleen na Simons akkoord voor het aantal en het bedrag. Betalen alleen van het betaaladres
 * (ARCADE_PROVISIONING_FUNDS of server/data/provisioning-funds.json), nooit met een joker. De
 * entropie (= wie ze kent, kan het cadeau opeisen) staat alleen in server/data/storage-gifts/ (of
 * ARCADE_STORAGE_GIFTS_DIR) en
 * wordt nooit getoond. Niet tussen 01:00 en 02:30 en niet zolang server/data/daily-cycle.lock bestaat.
 * Exitcodes: 0 klaar, 3 nog niet bevestigd (later opnieuw), 1 fout.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { migrate } = await import('../../server/db/migrate.mjs');
const { StorageRepository } = await import('../../server/db/storage-repository.mjs');
const { COIN, DUDECOIN_ID, assertDaemonWindow, check } = await import('../../dream/config.mjs');
const { localDaemon, prevoutsOf } = await import('../../dream/daemon.mjs');
const { giftKeyFromEntropy, newGiftEntropy } = await import('../../dream/gift-key.mjs');
const { buildGiftFunding, checkGiftFunding } = await import('../../dream/gift-funding.mjs');
const { checkRegistrationPreconditions, checkSubIdRegistration, expectedSelfOwnedIdentity, registrationIdentity, subIdAddress } = await import('../../dream/registration.mjs');

const ACK_REGISTER = 'REGISTER_VRSCTEST_STORAGE_GIFTS';
const ACK_FUND = 'FUND_VRSCTEST_STORAGE_GIFTS';
const MAX_COUNT = 50;
const MAX_FUND_COINS = 1;
const BATCH_DIR = process.env.ARCADE_STORAGE_GIFTS_DIR ? path.resolve(process.env.ARCADE_STORAGE_GIFTS_DIR) : path.resolve('server', 'data', 'storage-gifts');
const FUNDS_FILE = path.resolve('server', 'data', 'provisioning-funds.json');

const args = process.argv.slice(2);
const takeOption = (name, fallback) => {
  const at = args.indexOf(name);
  return at === -1 ? fallback : args.splice(at, 2)[1];
};
const maxWaitSeconds = Number(takeOption('--max-wait', '600'));
const count = takeOption('--count', null);
const fund = takeOption('--fund', null);
const send = args.includes('--send') ? (args.splice(args.indexOf('--send'), 1), true) : false;
const [action, batchId] = args;
const print = (value) => console.log(JSON.stringify(value, null, 2));
const coins = (value) => Number((value / COIN).toFixed(8));

const usage = 'Gebruik: node scripts/operator/storage-gifts.mjs status | plan --count <n> --fund <VRSCTEST> | commit <partij> | register <partij> [--send] | fund <partij> [--send]';
check(['status', 'plan', 'commit', 'register', 'fund'].includes(action), 'USAGE', usage);
const needsAck = action === 'commit' || ((action === 'register' || action === 'fund') && send);
const ack = action === 'fund' ? ACK_FUND : ACK_REGISTER;
if (needsAck) check(process.env.VERUS_OPERATOR_ACK === ack, 'ACK_REQUIRED', `Zet VERUS_OPERATOR_ACK=${ack} voor ${action}${send ? ' --send' : ''}`);
assertDaemonWindow();

const fundsAddress = process.env.ARCADE_PROVISIONING_FUNDS
  ?? (fs.existsSync(FUNDS_FILE) ? JSON.parse(fs.readFileSync(FUNDS_FILE, 'utf8')).address : null);
check(/^R[1-9A-HJ-NP-Za-km-z]{33}$/.test(fundsAddress ?? ''), 'NO_FUNDS_ADDRESS', 'Geen betaaladres (server/data/provisioning-funds.json)');

const databasePath = process.env.ARCADE_DATABASE_PATH ?? path.resolve('server', 'data', 'arcade.sqlite');
const database = new DatabaseSync(databasePath);
migrate(database);
const store = new StorageRepository(database);
const daemon = localDaemon({ allowBroadcast: needsAck });
const rpc = daemon.rpc;

const batchFile = (id) => {
  check(/^[0-9a-f]{16}$/.test(id ?? ''), 'USAGE', usage);
  return path.join(BATCH_DIR, `${id}.json`);
};
function readBatch(id) {
  const file = batchFile(id);
  check(fs.existsSync(file), 'NO_BATCH', `Onbekende partij ${id}`);
  const batch = JSON.parse(fs.readFileSync(file, 'utf8'));
  check(batch.format === 'arcade-storage-gift-batch' && batch.version === 1 && batch.parent === DUDECOIN_ID, 'NO_BATCH', 'Dit is geen voorraadpartij');
  return batch;
}
function saveBatch(batch) {
  fs.mkdirSync(BATCH_DIR, { recursive: true, mode: 0o700 });
  const file = batchFile(batch.batchId);
  const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(batch, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}
/** Wat we tonen: nooit de entropie of het zout van de reservering. */
const shown = (gift) => ({
  name: `${gift.name}.dudecoin.VRSCTEST@`, identityAddress: gift.identityAddress, giftAddress: gift.giftAddress,
  commitmentTxid: gift.commitment?.txid ?? null, registrationTxid: gift.registrationTxid ?? null,
});

const lookup = (id) => rpc('getidentity', [id]).catch((error) => (error.code === -5 ? null : Promise.reject(error)));
async function fundsSats() {
  const utxos = await rpc('getaddressutxos', [{ addresses: [fundsAddress] }]);
  return utxos.filter((u) => u.isspendable !== 0).reduce((sum, u) => sum + Number(u.satoshis), 0);
}
/** Wacht op 1 bevestiging; false als de tijd om is. */
async function confirmed(txid) {
  const deadline = Date.now() + maxWaitSeconds * 1000;
  for (;;) {
    const tx = await rpc('getrawtransaction', [txid, 1]).catch((error) => (error.code === -5 ? null : Promise.reject(error)));
    check(!(Number(tx?.confirmations) < 0), 'CONFLICTED', `Transactie ${txid} is in conflict: eerst uitzoeken`);
    if (Number(tx?.confirmations) >= 1) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}
/** Een cadeau-ID zoals ze moet zijn vóór het opeisen (zelfde vorm als Zdar `isCard`). */
function isGiftIdentity(result, gift) {
  const id = result?.identity;
  return result?.status === 'active' && id?.identityaddress === gift.identityAddress && id.parent === DUDECOIN_ID && Number(id.flags) === 0
    && id.minimumsignatures === 1 && id.primaryaddresses?.length === 1 && id.primaryaddresses[0] === gift.giftAddress
    && id.revocationauthority === gift.identityAddress && id.recoveryauthority === gift.identityAddress
    && !Object.keys(id.contentmultimap ?? {}).length && !id.privateaddress;
}

async function main() {
  switch (action) {
    case 'status': {
      const batches = fs.existsSync(BATCH_DIR) ? fs.readdirSync(BATCH_DIR).filter((f) => /^[0-9a-f]{16}\.json$/.test(f)).map((f) => f.slice(0, 16)) : [];
      return print({
        database: databasePath, gifts: store.countGifts(), fundsAddress, fundsVrsctest: coins(await fundsSats()),
        batches: batches.map((id) => {
          const b = readBatch(id);
          return { batchId: id, gifts: b.gifts.length, fundVrsctest: coins(b.fundSats), committed: b.gifts.filter((g) => g.commitment).length, registered: b.gifts.filter((g) => g.registeredHeight).length, funded: Boolean(b.fundedHeight) };
        }),
      });
    }

    case 'plan': {
      const n = Number(count);
      const fundCoins = Number(fund);
      check(Number.isInteger(n) && n >= 1 && n <= MAX_COUNT, 'USAGE', `--count tussen 1 en ${MAX_COUNT}`);
      check(Number.isFinite(fundCoins) && fundCoins > 0 && fundCoins <= MAX_FUND_COINS, 'USAGE', `--fund tussen 0 en ${MAX_FUND_COINS} VRSCTEST`);
      const fundSats = Math.round(fundCoins * COIN);
      const currency = await rpc('getcurrency', [DUDECOIN_ID]);
      const balance = await fundsSats();
      const used = new Set(store.listGifts().map((g) => g.name));
      const gifts = [];
      while (gifts.length < n) {
        const name = `arcbox${randomBytes(5).toString('hex').slice(0, 7)}`;
        if (used.has(name)) continue;
        used.add(name);
        if (await lookup(`${name}.dudecoin.VRSCTEST@`)) continue;
        const entropy = newGiftEntropy();
        gifts.push({ name, identityAddress: subIdAddress(name), giftAddress: giftKeyFromEntropy(entropy).address, entropy });
      }
      // Registreren kost ±0,0201 per naam (gemeten); hoogstens 0,05 volgens de controle.
      const worstCase = n * (5_000_000 + fundSats) + 100_000;
      checkRegistrationPreconditions({ currency, existing: null, fundsSats: balance });
      check(balance >= worstCase, 'NO_FUNDS', `Het betaaladres heeft ${coins(balance)} VRSCTEST; in het slechtste geval is ${coins(worstCase)} nodig`);
      const batch = { format: 'arcade-storage-gift-batch', version: 1, batchId: randomBytes(8).toString('hex'), createdAt: new Date().toISOString(), parent: DUDECOIN_ID, fundSats, gifts };
      saveBatch(batch);
      return print({
        batchId: batch.batchId, gifts: gifts.map(shown), fundPerGiftVrsctest: coins(fundSats),
        expectedCostVrsctest: coins(n * (2_010_000 + fundSats) + 10_000), worstCaseVrsctest: coins(worstCase), fundsVrsctest: coins(balance),
        stored: path.relative(process.cwd(), batchFile(batch.batchId)), broadcast: false,
      });
    }

    case 'commit': {
      const batch = readBatch(batchId);
      const currency = await rpc('getcurrency', [DUDECOIN_ID]);
      const done = [];
      for (const gift of batch.gifts) {
        if (gift.commitment) continue;
        checkRegistrationPreconditions({ currency, existing: await lookup(`${gift.name}.dudecoin.VRSCTEST@`), fundsSats: await fundsSats() });
        const commitment = await rpc('registernamecommitment', [gift.name, fundsAddress, '', DUDECOIN_ID, fundsAddress]);
        check(commitment?.namereservation?.nameid === gift.identityAddress, 'WRONG_IDENTITY_ADDRESS', `De daemon leidt voor ${gift.name} een ander i-adres af`);
        gift.commitment = commitment;
        saveBatch(batch);
        store.addCommittedGift({ identityAddress: gift.identityAddress, name: gift.name, parent: DUDECOIN_ID, giftPrimaryAddress: gift.giftAddress, commitmentTxid: commitment.txid, now: Date.now() });
        done.push(shown(gift));
        // Nooit een transactie op een onbevestigde vorige bouwen: wachten vóór de volgende.
        if (!(await confirmed(commitment.txid))) {
          print({ batchId, committed: done, waitingFor: commitment.txid, broadcast: true });
          process.exitCode = 3;
          return;
        }
      }
      return print({ batchId, committed: done, allCommitted: batch.gifts.every((g) => g.commitment), next: `register ${batchId}`, broadcast: done.length > 0 });
    }

    case 'register': {
      const batch = readBatch(batchId);
      check(batch.gifts.every((g) => g.commitment), 'NOT_COMMITTED', `Eerst commit ${batchId}`);
      const results = [];
      for (const gift of batch.gifts) {
        if (gift.registeredHeight) continue;
        if (gift.registrationTxid) {
          // Al uitgezonden in een vorige run: alleen nog op de bevestiging wachten.
          if (!send) { results.push({ ...shown(gift), state: 'sent, not yet confirmed' }); continue; }
        } else {
          const commitmentTx = await rpc('getrawtransaction', [gift.commitment.txid, 1]);
          check(Number(commitmentTx.confirmations) >= 1, 'UNCONFIRMED', `Wacht op de bevestiging van de reservering van ${gift.name}`);
          const expected = expectedSelfOwnedIdentity({ name: gift.name, primary: gift.giftAddress });
          const hex = await rpc('registeridentity', [{ txid: gift.commitment.txid, namereservation: gift.commitment.namereservation, identity: registrationIdentity(expected) }, true, 0, fundsAddress]);
          const decoded = await rpc('decoderawtransaction', [hex]);
          const checked = checkSubIdRegistration({ decoded, prevouts: await prevoutsOf(rpc, decoded), expected, fundsAddress, commitmentTxid: gift.commitment.txid });
          if (!send) { results.push({ ...shown(gift), checked: true, costVrsctest: coins(checked.costSats), broadcast: false }); continue; }
          gift.registrationTxid = await rpc('sendrawtransaction', [hex]);
          saveBatch(batch);
          results.push({ ...shown(gift), costVrsctest: coins(checked.costSats), broadcast: true });
        }
        if (!(await confirmed(gift.registrationTxid))) {
          print({ batchId, registered: results, waitingFor: gift.registrationTxid });
          process.exitCode = 3;
          return;
        }
        const found = await lookup(gift.identityAddress);
        check(isGiftIdentity(found, gift), 'NOT_A_GIFT', `${gift.name} staat niet op de chain zoals een cadeau-ID`);
        gift.registeredHeight = found.blockheight;
        saveBatch(batch);
      }
      return print({ batchId, registered: results, allRegistered: batch.gifts.every((g) => g.registeredHeight), next: send ? `fund ${batchId}` : `register ${batchId} --send` });
    }

    case 'fund': {
      const batch = readBatch(batchId);
      check(batch.gifts.every((g) => g.registeredHeight), 'NOT_REGISTERED', `Eerst register ${batchId} --send`);
      const gifts = batch.gifts.map((g) => ({ address: g.giftAddress, sats: batch.fundSats }));
      if (!batch.fundingTxid) {
        for (const gift of batch.gifts) {
          check(isGiftIdentity(await lookup(gift.identityAddress), gift), 'NOT_A_GIFT', `${gift.name} is veranderd sinds de registratie`);
          const existing = await rpc('getaddressutxos', [{ addresses: [gift.giftAddress] }]);
          check(!existing.length, 'ALREADY_FUNDED', `${gift.giftAddress} heeft al munten`);
        }
        const tip = await rpc('getblockcount');
        const built = buildGiftFunding({ utxos: await rpc('getaddressutxos', [{ addresses: [fundsAddress] }]), fundsAddress, gifts, tipHeight: tip });
        const raw = await rpc('createrawtransaction', [built.inputs, built.outputs]);
        const signed = await rpc('signrawtransaction', [raw]);
        check(signed?.complete === true, 'NOT_SIGNED', 'De daemon kon niet alle invoer tekenen');
        const decoded = await rpc('decoderawtransaction', [signed.hex]);
        const checked = checkGiftFunding({ decoded, prevouts: await prevoutsOf(rpc, decoded), fundsAddress, gifts });
        if (!send) return print({ batchId, gifts: batch.gifts.length, perGiftVrsctest: coins(batch.fundSats), totalVrsctest: coins(batch.fundSats * gifts.length), feeVrsctest: coins(checked.feeSats), checked: true, broadcast: false });
        batch.fundingTxid = await rpc('sendrawtransaction', [signed.hex]);
        saveBatch(batch);
      } else if (!send) {
        return print({ batchId, fundingTxid: batch.fundingTxid, state: 'sent', fundedHeight: batch.fundedHeight ?? null });
      }
      if (!batch.fundedHeight) {
        if (!(await confirmed(batch.fundingTxid))) {
          print({ batchId, fundingTxid: batch.fundingTxid, waiting: true });
          process.exitCode = 3;
          return;
        }
        batch.fundedHeight = (await rpc('getrawtransaction', [batch.fundingTxid, 1])).height;
        saveBatch(batch);
      }
      // Elk cadeau: nog altijd de juiste vorm, en precies één uitvoer met het bedrag. Dan in de voorraad.
      const ready = [];
      for (const gift of batch.gifts) {
        const found = await lookup(gift.identityAddress);
        check(isGiftIdentity(found, gift), 'NOT_A_GIFT', `${gift.name} is veranderd`);
        const utxos = await rpc('getaddressutxos', [{ addresses: [gift.giftAddress] }]);
        check(utxos.length === 1 && utxos[0].txid === batch.fundingTxid && Number(utxos[0].satoshis) === batch.fundSats, 'FUNDING_MISMATCH', `${gift.giftAddress} heeft niet precies het cadeaugeld`);
        if (store.getGift(gift.identityAddress)?.status === 'committed') {
          store.markGiftAvailable({ identityAddress: gift.identityAddress, registrationTxid: gift.registrationTxid, registeredHeight: gift.registeredHeight, now: Date.now() });
        }
        ready.push(gift.name);
      }
      return print({ batchId, fundingTxid: batch.fundingTxid, fundedHeight: batch.fundedHeight, available: ready, gifts: store.countGifts() });
    }

    default:
      throw new Error(usage);
  }
}

try {
  await main();
} catch (error) {
  console.error(`${error.code ?? 'ERROR'}: ${error.message}`);
  process.exitCode = 1;
} finally {
  database.close();
}
