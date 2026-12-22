#!/usr/bin/env node
/**
 * Droge run van de proef opslag-ID: bouwt en tekent alles, zendt NIETS uit.
 *
 *   node scripts/dream-proef/dry-run.mjs [--json <bestand>]
 *
 * Gebruikt de eigen VRSCTEST-daemon (lezen, `signdata`, `signrawtransaction`, `fundrawtransaction`,
 * `decryptdata`) en de publieke node. Geen ACK nodig: er staat geen enkele uitzendende aanroep in,
 * en de daemon-verbinding weigert ze (daemon.mjs). Wegwerpsleutels in het geheugen; de echte
 * antwoord-sleutel en het kanaal in server/data/dream-proef/ blijven onaangeroerd.
 *
 * Stand-ins (S1, S2, de speler en de betaler bestaan nog niet, en D heeft nog geen saldo):
 *   speler U  → arcade-storage-poc@ (sleutel in de wallet; tekent het nagebootste antwoord)
 *   S1, S2    → testspeler-2@ en arcade-storage-poc@ (beide sleutels in de wallet)
 *   betaler   → arcade-storage-poc@ (in de echte proef: alleen het i-adres van D)
 */
import fs from 'node:fs';

import { DATA_DESCRIPTOR_KEY } from '../../shared/verus-decrypt.mjs';

import { addressMatchesIvk, newSecretHex, replyKeyFromSecret } from './channel-crypto.mjs';
import { COIN, DELEGATE_ID, DUDECOIN_ID, FUNDS_ADDRESS, ProefError, assertDaemonWindow } from './config.mjs';
import { localDaemon, publicNode } from './daemon.mjs';
import { daemonSigner, makePairingRequest, prepareWrite } from './flow.mjs';
import { simulateMobileResponse } from './mobile-sim.mjs';
import { readPairingResponse } from './pairing-response.mjs';
import { readAsOutsiderAndOwner, findStorage, storageValues } from './reader.mjs';
import { buildProefRecords, privateValue, proefKeyId, publicValue, readProefValue } from './record.mjs';
import { checkBundledUpdate } from './writer.mjs';
import { checkRegistrationPreconditions, expectedPlayerIdentity, expectedStorageIdentity, registrationIdentity } from './registration.mjs';

const STAND_IN_USER = 'i9ARtCeKDBH84LvevYPoMxtZNxfts3c5SN'; // arcade-storage-poc@
const STAND_IN_S1 = DELEGATE_ID; // testspeler-2@
const STAND_IN_S2 = STAND_IN_USER;
const ZDAR_USER = 'iAMrrithZ6tdv34GJU7tiGN4N69xZCR4wE'; // daringmoon.VRSCTEST@
const ZDAR_STORAGE = 'iBVPuwnBtcbYgkK8edqSVofPMnDJBGrd9a'; // behaveskull.dudecoin.VRSCTEST@
const ZDAR_DELEGATE = 'trustysage.VRSCTEST@';
const RETURN_URL = 'http://192.168.0.240:8100/verus/dream-proef/return';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
const fixtureOut = args.includes('--fixture') ? args[args.indexOf('--fixture') + 1] : null;
const steps = [];
const started = Date.now();
const log = (line) => console.log(line);

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    steps.push({ step: name, ok: true, ms: Date.now() - t0, ...detail });
    log(`ok   ${name} (${Date.now() - t0} ms)${detail?.note ? ` — ${detail.note}` : ''}`);
    return detail;
  } catch (error) {
    steps.push({ step: name, ok: false, ms: Date.now() - t0, error: `${error?.code ?? ''} ${error?.message ?? error}`.trim() });
    log(`FOUT ${name}: ${error?.code ?? ''} ${error?.message ?? error}`);
    return null;
  }
}

/** Moet mislukken: bewijst dat de controle bijt. */
async function mustFail(name, fn) {
  return step(name, async () => {
    try { await fn(); } catch (error) { return { note: `geweigerd zoals verwacht (${error?.code ?? 'fout'}: ${String(error?.message ?? '').slice(0, 90)})` }; }
    throw new ProefError('NOT_REFUSED', 'This should have been refused');
  });
}

assertDaemonWindow();
const daemon = localDaemon();
const pub = publicNode();
const reply = replyKeyFromSecret(newSecretHex());
const channel = replyKeyFromSecret(newSecretHex());
const day = new Date().toISOString().slice(0, 10);
const keyId = proefKeyId(day);
let request = null;
let records = null;
let pairing = null;

await step('1. daemon en publieke node: VRSCTEST', async () => {
  const [local, remote] = await Promise.all([daemon.rpc('getinfo'), pub.rpc('getinfo')]);
  if (local.name !== 'VRSCTEST' || remote.name !== 'VRSCTEST') throw new ProefError('NOT_TESTNET', 'Not VRSCTEST');
  return { note: `daemon ${local.blocks}, publiek ${remote.blocks}`, daemonBlocks: local.blocks, publicBlocks: remote.blocks };
});

await step('2. D en het betaaladres', async () => {
  const d = await pub.rpc('getidentity', [DELEGATE_ID]);
  const utxos = await daemon.rpc('getaddressutxos', [{ addresses: [DELEGATE_ID] }]);
  const spendable = utxos.filter((u) => u.isspendable !== 0 && u.satoshis > 0).reduce((s, u) => s + u.satoshis, 0);
  const funds = await daemon.rpc('getaddressutxos', [{ addresses: [FUNDS_ADDRESS] }]);
  const fundsSats = funds.reduce((s, u) => s + u.satoshis, 0);
  return {
    note: `D ${d.fullyqualifiedname} primair ${d.identity.primaryaddresses.join(',')}, saldo ${spendable / COIN}; betaaladres ${fundsSats / COIN}`,
    delegatePrimary: d.identity.primaryaddresses, delegateSpendable: spendable / COIN, fundsAddress: fundsSats / COIN,
  };
});

await step('3. antwoord-adres (wegwerpsleutel): adres en ivk horen samen', async () => {
  if (!addressMatchesIvk(reply.address, reply.ivk)) throw new ProefError('MISMATCH', 'Address and ivk differ');
  const validated = await daemon.rpc('z_validateaddress', [reply.address]).catch(() => null);
  return { note: `zs-adres van ${reply.address.length} tekens${validated ? `, daemon: ${validated.isvalid ? 'geldig' : 'ONGELDIG'}` : ''}` };
});

await step('4. koppel-QR gebouwd, getekend door D (daemon) en nagekeken (daemon verifysignature + SDK verifyGenericRequest; Arcade@ zonder delegator-profiel op de publieke node)', async () => {
  const made = await makePairingRequest({ daemonRpc: daemon.rpc, publicRpc: pub.rpc, daemonSdk: daemon.sdk(), replyAddress: reply.address, returnUrl: RETURN_URL });
  request = made.request;
  return { note: `deeplink ${made.deeplinkChars} tekens (grens 2045), verzoek ${made.requestBytes} bytes, SDK ${made.sdkValid}, daemon ${made.daemonStatus}`, deeplinkChars: made.deeplinkChars, requestBytes: made.requestBytes };
});

await step('4b. koppel-QR met vaste speler (recipientConstraints)', async () => {
  const made = await makePairingRequest({ daemonRpc: daemon.rpc, publicRpc: pub.rpc, daemonSdk: daemon.sdk(), replyAddress: reply.address, returnUrl: RETURN_URL, userId: STAND_IN_USER });
  return { note: `deeplink ${made.deeplinkChars} tekens`, deeplinkChars: made.deeplinkChars };
});

await step('5. nagebootst antwoord van Mobile, getekend door de stand-in-speler (daemon), ontsleuteld en nagekeken (SDK verifyAppAuthorizationResponse op de eigen daemon)', async () => {
  if (!request) throw new ProefError('SKIPPED', 'No request');
  const sign = async (hash, identityId) => Buffer.from(await daemonSigner(daemon.rpc, identityId)(hash), 'base64');
  const bytes = await simulateMobileResponse({ request, user: STAND_IN_USER, storage: [ZDAR_STORAGE, 'iRDM52Uxpgcm57G9MP8DTmgKMdtWYN9tun'], channel, sign });
  const sdk = daemon.sdk();
  pairing = await readPairingResponse({
    responseBytes: bytes, request, replyIvk: reply.ivk, expectedUserId: STAND_IN_USER,
    verifySignature: (response, req, user, decrypt) => sdk.verifyAppAuthorizationResponse(response, req, user, undefined, decrypt),
  });
  if (pairing.channel.address !== channel.address) throw new ProefError('MISMATCH', 'Wrong channel');
  return { note: `${bytes.length} bytes (${bytes.toString('base64url').length} tekens base64url), uitkomst ${pairing.outcome}, ${pairing.storageIds.length} opslag-ID's, kanaal klopt`, responseBytes: bytes.length };
});

await mustFail('5b. zelfde antwoord met een verkeerde handtekening (andere ID tekent) wordt geweigerd', async () => {
  const sign = async (hash) => Buffer.from(await daemonSigner(daemon.rpc, DELEGATE_ID)(hash), 'base64');
  const bytes = await simulateMobileResponse({ request, user: STAND_IN_USER, storage: [ZDAR_STORAGE], channel, sign });
  const sdk = daemon.sdk();
  await readPairingResponse({ responseBytes: bytes, request, replyIvk: reply.ivk, verifySignature: (r, q, u, d) => sdk.verifyAppAuthorizationResponse(r, q, u, undefined, d) });
});

await step('6. proefrecord (attestatie getekend door D via de daemon)', async () => {
  records = await buildProefRecords({ day, player: STAND_IN_USER, signRoot: daemonSigner(daemon.rpc, DELEGATE_ID) });
  const pubRead = readProefValue(publicValue(records.publicBytes));
  const s1 = privateValue(channel.address, records.privateBytes);
  return { note: `key ${keyId}; openbaar ${records.publicBytes.length} bytes, privé ${records.privateBytes.length} bytes (versleuteld ${s1[DATA_DESCRIPTOR_KEY].objectdata.length / 2})`, publicBytes: records.publicBytes.length, privateBytes: records.privateBytes.length, roundTrip: pubRead.record.day === day };
});

await step('7. versleuteling uit JavaScript, geopend door de eigen daemon (decryptdata met de ivk)', async () => {
  const value = privateValue(channel.address, records.privateBytes)[DATA_DESCRIPTOR_KEY];
  const result = await daemon.rpc('decryptdata', [{ datadescriptor: value, ivk: channel.ivkHex }]);
  // De daemon geeft de klare objectdata terug als hex (of een descriptor met objectdata).
  const first = Array.isArray(result) ? result[0] : result;
  const hex = typeof first === 'string' ? first : (first?.[DATA_DESCRIPTOR_KEY]?.objectdata ?? first?.objectdata);
  const text = typeof hex === 'string' ? Buffer.from(hex, 'hex').toString('utf8') : hex?.message;
  if (text !== Buffer.from(records.privateBytes).toString('utf8')) throw new ProefError('DAEMON_DECRYPT', `The daemon read something else: ${JSON.stringify(result).slice(0, 200)}`);
  return { note: 'daemon leest exact het privé-record' };
});

let write = null;
await step('8. gebundelde schrijfactie (stand-ins) gebouwd door de SDK, getekend door de daemon, nagekeken — NIET uitgezonden', async () => {
  write = await prepareWrite({
    rpc: daemon.rpc, sdk: daemon.sdk(), payer: STAND_IN_USER,
    entries: [
      { id: STAND_IN_S1, keyId, value: privateValue(channel.address, records.privateBytes), privateBytes: records.privateBytes, channelIvk: channel.ivk },
      { id: STAND_IN_S2, keyId, value: publicValue(records.publicBytes), publicBytes: records.publicBytes },
    ],
  });
  return {
    note: `txid ${write.check.txid.slice(0, 16)}…, ${write.sizeBytes} bytes, fee ${write.check.feeSats / COIN} VRSCTEST, ${write.check.identities.length} ID's in één transactie`,
    txid: write.check.txid, sizeBytes: write.sizeBytes, feeSats: write.check.feeSats,
  };
});

if (write && fixtureOut) {
  // Testvoorbeeld voor writer.test.mjs: de gedecodeerde transactie ZONDER handtekeningen en
  // zonder scripts (niet opnieuw op te bouwen of uit te zenden), met een wegwerp-kanaalsleutel.
  const strip = (script) => { const { hex: _h, asm: _a, ...rest } = script ?? {}; return rest; };
  const fixture = {
    source: `droge run ${new Date().toISOString()}: gebundelde schrijfactie met stand-ins, nooit uitgezonden; handtekeningen en scripts verwijderd`,
    payer: STAND_IN_USER,
    decoded: {
      txid: write.decoded.txid, expiryheight: write.decoded.expiryheight,
      vin: write.decoded.vin.map((v) => ({ txid: v.txid, vout: v.vout })),
      vout: write.decoded.vout.map((o) => ({ n: o.n, value: o.value, scriptPubKey: strip(o.scriptPubKey) })),
    },
    prevouts: write.prevouts,
    expected: write.expected.map((e) => ({
      id: e.id, current: e.current, outpoint: e.outpoint, keyId: e.keyId,
      ...(e.publicBytes ? { publicBytesHex: Buffer.from(e.publicBytes).toString('hex') } : {}),
      ...(e.privateBytes ? { privateBytesHex: Buffer.from(e.privateBytes).toString('hex'), channelIvkHex: Buffer.from(e.channelIvk).toString('hex') } : {}),
    })),
  };
  fs.writeFileSync(fixtureOut, `${JSON.stringify(fixture, null, 1)}\n`);
}

if (write) {
  await mustFail('8b. vormcontrole met een andere betaler (D) weigert', () => checkBundledUpdate({ decoded: write.decoded, prevouts: write.prevouts, expected: write.expected, payer: DELEGATE_ID }));
  await mustFail('8c. vormcontrole met een verkeerde kanaalsleutel weigert', () => checkBundledUpdate({
    decoded: write.decoded, prevouts: write.prevouts, payer: STAND_IN_USER,
    expected: write.expected.map((e) => (e.channelIvk ? { ...e, channelIvk: reply.ivk } : e)),
  }));
  await mustFail('8d. vormcontrole met een fee-grens van 0,0001 weigert', () => checkBundledUpdate({ decoded: write.decoded, prevouts: write.prevouts, expected: write.expected, payer: STAND_IN_USER, maxFeeSats: 10_000 }));
  await step('8e. in de getekende transactie: S1 onleesbaar zonder sleutel, S2 leesbaar', async () => {
    const out = (id) => write.decoded.vout.find((o) => o.scriptPubKey?.identityprimary?.identityaddress === id).scriptPubKey.identityprimary.contentmultimap[keyId][0];
    const s1 = readAsOutsiderAndOwner(out(STAND_IN_S1), channel.ivk);
    const s2 = readAsOutsiderAndOwner(out(STAND_IN_S2));
    if (s1.outsider.readable || !s1.owner?.readable || !s2.outsider.readable) throw new ProefError('VISIBILITY', JSON.stringify({ s1, s2 }).slice(0, 300));
    return { note: `S1 buitenstaander: ${s1.outsider.reason}; S1 met sleutel: ${s1.owner.visibility}; S2: ${s2.outsider.visibility}` };
  });
}

await step('9. registratie onder dudecoin: U, S1 en S2 zoals verwacht; voorwaarden op een vrije naam (niets gereserveerd of geregistreerd)', async () => {
  const currency = await pub.rpc('getcurrency', [DUDECOIN_ID]);
  const funds = await daemon.rpc('getaddressutxos', [{ addresses: [FUNDS_ADDRESS] }]);
  const fundsSats = funds.reduce((s, u) => s + u.satoshis, 0);
  const lookup = (name) => pub.rpc('getidentity', [`${name}.dudecoin.VRSCTEST@`]).catch((e) => (e.code === -5 ? null : Promise.reject(e)));
  // U met het R-adres van Simons Mobile-wallet (beslissing 14:29); S1 en S2 met U als autoriteit.
  // Sinds 22 dec geregistreerd: dan moet het i-adres en het intrekrecht kloppen.
  const player = expectedPlayerIdentity({ name: 'arcspeler', primary: 'RPF3kWdJ5LW2B9v4nddcTRiRfv6ZvudmVs' });
  const names = {};
  for (const name of ['arcspeler', 'arcproef1', 'arcproef2']) {
    const expected = name === 'arcspeler' ? player : expectedStorageIdentity({ name, playerPrimary: player.primaryaddresses[0], playerId: player.identityaddress });
    const existing = await lookup(name);
    if (!existing) {
      checkRegistrationPreconditions({ currency, existing, fundsSats });
      names[name] = 'vrij';
      continue;
    }
    const id = existing.identity;
    if (id.identityaddress !== expected.identityaddress || id.revocationauthority !== expected.revocationauthority || id.recoveryauthority !== expected.recoveryauthority) {
      throw new ProefError('MISMATCH', `${name} differs from the expected registration`);
    }
    names[name] = `geregistreerd (${id.identityaddress}, blok ${existing.blockheight})`;
  }
  // Voorwaarden van een registratie, op een naam die vrij hoort te zijn.
  const spare = 'arcproefdroog';
  checkRegistrationPreconditions({ currency, existing: await lookup(spare), fundsSats });
  return {
    note: `${Object.entries(names).map(([n, v]) => `${n} ${v.startsWith('vrij') ? 'vrij' : 'geregistreerd'}`).join(', ')}; ${spare} vrij; dudecoin fee ${currency.idregistrationfees}, opties ${currency.options}; betaaladres ${fundsSats / COIN}`,
    names, playerExample: registrationIdentity(player),
  };
});

await step('10. lezer via alleen de publieke node (Zdar als voorbeeld): opslag vinden en lezen', async () => {
  const found = await findStorage({ rpc: pub.rpc, userId: ZDAR_USER, delegateId: ZDAR_DELEGATE });
  const values = await storageValues({ rpc: pub.rpc, id: ZDAR_STORAGE, keyId: Object.keys((await pub.rpc('getidentity', [ZDAR_STORAGE])).identity.contentmultimap)[0] });
  const reads = values.values.map((v) => readAsOutsiderAndOwner(v).outsider);
  return {
    note: `daringmoon: ${found.storage.length} opslag-ID met de sleutel van trustysage (Zdar trok die in); behaveskull: ${values.values.length} versleutelde waarden, buitenstaander: ${[...new Set(reads.map((r) => r.reason ?? r.visibility))].join(',')}`,
    found: found.storage.length,
  };
});

const failed = steps.filter((s) => !s.ok);
log(`\n${steps.length - failed.length}/${steps.length} stappen in orde, ${Date.now() - started} ms. Niets uitgezonden.`);
if (jsonOut) fs.writeFileSync(jsonOut, `${JSON.stringify({ day, steps }, null, 2)}\n`);
process.exitCode = failed.length ? 1 : 0;
