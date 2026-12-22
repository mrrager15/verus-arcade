#!/usr/bin/env node
/**
 * Proef opslag-ID (DREAM): operator-commando's. Alleen VRSCTEST.
 *
 *   node scripts/dream-proef/proef.mjs reply-key [--create]
 *       antwoord-adres tonen; met --create eerst een geheim maken in server/data/dream-proef/
 *   node scripts/dream-proef/proef.mjs pairing-qr [--user <id>] [--return-url <url>] [--ttl <s>] [--png <bestand>]
 *       koppel-QR bouwen en laten tekenen door D (de daemon); niets uitgezonden
 *   node scripts/dream-proef/proef.mjs read-response [<url|base64url|hex|@bestand>] [--expect-user <id>] [--expect-storage <id,id>]
 *       antwoord van Verus Mobile lezen (zonder argument: het nieuwste dat de server bewaarde in
 *       server/data/dream-proef/inbox/); bewaart het kanaal (zs + ivk) alleen in server/data/dream-proef/
 *   node scripts/dream-proef/proef.mjs register-check <naam> (--self <R-adres> | --player <id>)
 *       vooraf: naam vrij onder dudecoin, betaaladres genoeg; niets uitgezonden.
 *       --self: de speler U zelf (primair dit R-adres, intrekken en herstellen bij zichzelf);
 *       --player: een opslag-ID (S1, S2) met de speler als primair adres en autoriteit. Eerst U.
 *   node scripts/dream-proef/proef.mjs register-commit <naam> (--self <R-adres> | --player <id>)   (ACK REGISTER_VRSCTEST_DREAM_STORAGE)
 *       naamreservering (zendt meteen uit, ±0,0002, van het betaaladres); alleen na Simons "ja" voor die naam
 *   node scripts/dream-proef/proef.mjs register <naam> [--send]                  (--send: ACK REGISTER_VRSCTEST_DREAM_STORAGE)
 *       registratie bouwen (returntx), nakijken; met --send uitzenden
 *   node scripts/dream-proef/proef.mjs write --day <JJJJ-MM-DD> [--send]       (--send: ACK WRITE_VRSCTEST_DREAM_STORAGE)
 *       proefrecord in S1 (privé) en S2 (openbaar) in één transactie, fee van D; zonder --send niets uitgezonden
 *   node scripts/dream-proef/proef.mjs read --day <JJJJ-MM-DD> [--user <id>]
 *       via alleen de publieke node: opslag vinden, S2 lezen, S1 zonder en met sleutel
 *
 * ACK: `VERUS_OPERATOR_ACK=<naam>`, zoals de andere operator-scripts. Nooit tussen 01:00 en 02:30
 * en niet zolang server/data/daily-cycle.lock bestaat. Toont nooit een geheim of leessleutel.
 */
import fs from 'node:fs';
import path from 'node:path';

import { hexToBytes } from '../../shared/verus-decrypt.mjs';

import { newSecretHex, replyKeyFromSecret } from './channel-crypto.mjs';
import { COIN, DELEGATE_ID, DUDECOIN_ID, FUNDS_ADDRESS, ProefError, check, dataDir, readJsonIfExists, writePrivateJson } from './config.mjs';
import { localDaemon, prevoutsOf, publicNode } from './daemon.mjs';
import { daemonSigner, makePairingRequest, prepareWrite } from './flow.mjs';
import { readStoredRequest } from './pairing-request.mjs';
import { readPairingResponse, responseBytesFromText } from './pairing-response.mjs';
import { findStorage, readAsOutsiderAndOwner, storageValues } from './reader.mjs';
import { buildProefRecords, privateValue, proefKeyId, publicValue } from './record.mjs';
import { checkRegistrationPreconditions, checkSubIdRegistration, expectedPlayerIdentity, expectedStorageIdentity, registrationIdentity } from './registration.mjs';

const ACK_WRITE = 'WRITE_VRSCTEST_DREAM_STORAGE';
const ACK_REGISTER = 'REGISTER_VRSCTEST_DREAM_STORAGE';
const DEFAULT_RETURN_URL = 'http://192.168.0.240:8100/verus/dream-proef/return';

const [command, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(`--${name}`);
const option = (name) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : undefined);
const VALUE_OPTIONS = new Set(['--user', '--return-url', '--ttl', '--png', '--expect-user', '--expect-storage', '--player', '--self', '--day']);
const positional = rest.find((a, i) => !a.startsWith('--') && !VALUE_OPTIONS.has(rest[i - 1]));
const dir = dataDir();
const file = (name) => path.join(dir, name);
const out = (value) => console.log(JSON.stringify(value, null, 2));
const requireAck = (ack) => check(process.env.VERUS_OPERATOR_ACK === ack, 'ACK_REQUIRED', `Set VERUS_OPERATOR_ACK=${ack} for this step`);

function replyKey({ create = false } = {}) {
  let stored = readJsonIfExists(file('reply-secret.json'));
  if (!stored) {
    check(create, 'NO_REPLY_KEY', 'No reply key yet: run `reply-key --create` first');
    stored = { secretHex: newSecretHex(), createdAt: new Date().toISOString() };
    writePrivateJson(file('reply-secret.json'), stored);
  }
  return replyKeyFromSecret(stored.secretHex);
}

/** Het nieuwste antwoord in inbox/ (namen beginnen met het tijdstip, zie server/dream-proef-return.mjs). */
function latestInboxFile() {
  const inbox = file('inbox');
  const names = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((name) => /^\d{8}T\d{6}Z-[0-9a-f]{8}\.txt$/.test(name)).sort() : [];
  check(names.length > 0, 'NO_RESPONSE_YET', 'No wallet response stored yet: scan the pairing QR first, or give the URL');
  return path.join(inbox, names[names.length - 1]);
}

function channelKey() {
  const stored = readJsonIfExists(file('channel.json'));
  check(stored?.channel?.ivkHex, 'NO_CHANNEL', 'No channel yet: read the response of Verus Mobile first (read-response)');
  return { ...stored, ivk: hexToBytes(stored.channel.ivkHex) };
}

async function main() {
  switch (command) {
    case 'reply-key': {
      const key = replyKey({ create: flag('create') });
      return out({ replyAddress: key.address, stored: path.relative(process.cwd(), file('reply-secret.json')) });
    }

    case 'pairing-qr': {
      const key = replyKey();
      const daemon = localDaemon();
      const pub = publicNode();
      const made = await makePairingRequest({
        daemonRpc: daemon.rpc, daemonSdk: daemon.sdk(), publicRpc: pub.rpc, replyAddress: key.address,
        returnUrl: option('return-url') ?? DEFAULT_RETURN_URL, userId: option('user'), ttlSeconds: option('ttl') ? Number(option('ttl')) : undefined,
      });
      const expiresAt = new Date(made.expiresAtSeconds * 1000).toISOString();
      // `expiresAt` opent het terugkeeradres van de server tot dan (server/dream-proef-return.mjs).
      writePrivateJson(file('pairing-request.json'), {
        requestId: made.requestId, requestHex: made.request.toBuffer().toString('hex'), createdAt: new Date().toISOString(), expiresAt,
        userId: option('user') ?? null, returnUrl: option('return-url') ?? DEFAULT_RETURN_URL,
      });
      const png = option('png');
      if (png) {
        const { default: QRCode } = await import('qrcode');
        await QRCode.toFile(png, made.deeplink, { errorCorrectionLevel: 'M', margin: 2, width: 640 });
      }
      return out({ requestId: made.requestId, deeplinkChars: made.deeplinkChars, signedBy: DELEGATE_ID, sdkValid: made.sdkValid, expiresAt, png: png ?? null, broadcast: false });
    }

    case 'read-response': {
      // Zonder argument: het nieuwste antwoord dat de server bewaarde (server/dream-proef-return.mjs).
      const source = positional ?? `@${latestInboxFile()}`;
      const text = source.startsWith('@') ? fs.readFileSync(source.slice(1), 'utf8') : source;
      const stored = readJsonIfExists(file('pairing-request.json'));
      check(stored?.requestHex, 'NO_REQUEST', 'No pairing request stored');
      const request = readStoredRequest(stored.requestHex);
      const key = replyKey();
      const daemon = localDaemon();
      const sdk = daemon.sdk();
      const bytes = responseBytesFromText(text);
      const result = await readPairingResponse({
        responseBytes: bytes, request, replyIvk: key.ivk,
        expectedUserId: option('expect-user') ?? stored.userId ?? undefined,
        expectedStorageIds: option('expect-storage')?.split(','),
        verifySignature: (response, req, user, decrypt) => sdk.verifyAppAuthorizationResponse(response, req, user, undefined, decrypt),
      });
      fs.writeFileSync(file('pairing-response.hex'), `${bytes.toString('hex')}\n`, { mode: 0o600 });
      if (result.channel) {
        writePrivateJson(file('channel.json'), {
          readAt: new Date().toISOString(), requestId: result.requestId, user: result.user, storageIds: result.storageIds, channel: result.channel,
        });
      }
      return out({
        source: positional ? 'argument' : path.relative(dir, source.slice(1)),
        outcome: result.outcome, user: result.user.identityID, storageIds: result.storageIds, channelAddress: result.channel?.address ?? null, channelKeyStored: Boolean(result.channel),
      });
    }

    case 'register-check':
    case 'register-commit': {
      if (command === 'register-commit') requireAck(ACK_REGISTER);
      const name = positional;
      const player = option('player');
      const self = option('self');
      check(Boolean(player) !== Boolean(self), 'USAGE', 'Give --self <R-address> for the player identity, or --player <id> for a storage identity');
      const daemon = localDaemon({ allowBroadcast: command === 'register-commit' });
      const pub = publicNode();
      let expected;
      if (self) {
        expected = expectedPlayerIdentity({ name, primary: self });
      } else {
        const playerId = (await pub.rpc('getidentity', [player]).catch((e) => (e.code === -5 ? null : Promise.reject(e))))?.identity;
        check(playerId, 'NO_PLAYER', 'The player identity does not exist (register the player first)');
        check(playerId.primaryaddresses.length === 1, 'PLAYER_KEYS', 'The player has more than one primary address: choose one explicitly');
        expected = expectedStorageIdentity({ name, playerPrimary: playerId.primaryaddresses[0], playerId: playerId.identityaddress });
      }
      const currency = await pub.rpc('getcurrency', [DUDECOIN_ID]);
      const existing = await pub.rpc('getidentity', [`${name}.dudecoin.VRSCTEST@`]).catch((e) => (e.code === -5 ? null : Promise.reject(e)));
      const funds = await daemon.rpc('getaddressutxos', [{ addresses: [FUNDS_ADDRESS] }]);
      const fundsSats = funds.reduce((s, u) => s + u.satoshis, 0);
      checkRegistrationPreconditions({ currency, existing, fundsSats });
      const role = self ? 'player' : 'storage';
      if (command === 'register-check') {
        return out({ name: `${name}.dudecoin.VRSCTEST@`, role, identityAddress: expected.identityaddress, free: true, fundsVrsctest: fundsSats / COIN, identity: registrationIdentity(expected), broadcast: false });
      }
      check(!readJsonIfExists(file(`registration-${name}.json`)), 'ALREADY_COMMITTED', 'There is already a commitment for this name');
      const commitment = await daemon.rpc('registernamecommitment', [name, FUNDS_ADDRESS, '', DUDECOIN_ID, FUNDS_ADDRESS]);
      writePrivateJson(file(`registration-${name}.json`), { name, role, player: expected.revocationauthority, expected, commitment, committedAt: new Date().toISOString() });
      // De daemon leidt het i-adres zelf af; het moet gelijk zijn aan wat we verwachten (anders niet registreren).
      check(commitment?.namereservation?.nameid === expected.identityaddress, 'WRONG_IDENTITY_ADDRESS', `The commitment is for ${commitment?.namereservation?.nameid}, expected ${expected.identityaddress}`);
      return out({ name, role, identityAddress: expected.identityaddress, commitmentTxid: commitment.txid, broadcast: true, next: `wait for 1 confirmation, then: register ${name}` });
    }

    case 'register': {
      const name = positional;
      const send = flag('send');
      if (send) requireAck(ACK_REGISTER);
      const saved = readJsonIfExists(file(`registration-${name}.json`));
      check(saved?.commitment?.txid, 'NO_COMMITMENT', 'No name commitment for this name');
      const daemon = localDaemon({ allowBroadcast: send });
      const commitmentTx = await daemon.rpc('getrawtransaction', [saved.commitment.txid, 1]);
      check((commitmentTx.confirmations ?? 0) >= 1, 'UNCONFIRMED', 'Wait for one confirmation of the name commitment');
      const hex = await daemon.rpc('registeridentity', [{ txid: saved.commitment.txid, namereservation: saved.commitment.namereservation, identity: registrationIdentity(saved.expected) }, true, 0, FUNDS_ADDRESS]);
      const decoded = await daemon.rpc('decoderawtransaction', [hex]);
      const prevouts = await prevoutsOf(daemon.rpc, decoded);
      const result = checkSubIdRegistration({ decoded, prevouts, expected: saved.expected, fundsAddress: FUNDS_ADDRESS, commitmentTxid: saved.commitment.txid });
      if (!send) return out({ name, identityAddress: result.identityAddress, costVrsctest: result.costSats / COIN, checked: true, broadcast: false });
      const txid = await daemon.rpc('sendrawtransaction', [hex]);
      writePrivateJson(file(`registration-${name}.json`), { ...saved, registrationTxid: txid, identityAddress: result.identityAddress, sentAt: new Date().toISOString() });
      return out({ name, identityAddress: result.identityAddress, txid, costVrsctest: result.costSats / COIN, broadcast: true });
    }

    case 'write': {
      const day = option('day');
      const send = flag('send');
      if (send) requireAck(ACK_WRITE);
      const stored = channelKey();
      const [s1, s2] = stored.storageIds;
      check(s1 && s2 && stored.storageIds.length === 2, 'STORAGE', 'Expected exactly two storage identities (S1 private, S2 public)');
      const daemon = localDaemon({ allowBroadcast: send });
      const records = await buildProefRecords({ day, player: stored.user.identityID, signRoot: daemonSigner(daemon.rpc, DELEGATE_ID) });
      const keyId = proefKeyId(day);
      const prepared = await prepareWrite({
        rpc: daemon.rpc, sdk: daemon.sdk(), payer: DELEGATE_ID,
        entries: [
          { id: s1, keyId, value: privateValue(stored.channel.address, records.privateBytes), privateBytes: records.privateBytes, channelIvk: stored.ivk },
          { id: s2, keyId, value: publicValue(records.publicBytes), publicBytes: records.publicBytes },
        ],
      });
      const summary = { day, keyId, txid: prepared.check.txid, sizeBytes: prepared.sizeBytes, feeVrsctest: prepared.check.feeSats / COIN, identities: prepared.check.identities };
      if (!send) return out({ ...summary, checked: true, broadcast: false });
      const txid = await daemon.rpc('sendrawtransaction', [prepared.signedHex]);
      check(txid === prepared.check.txid, 'TXID_MISMATCH', 'The daemon returned another txid');
      writePrivateJson(file(`write-${day}.json`), { ...summary, sentAt: new Date().toISOString() });
      return out({ ...summary, broadcast: true });
    }

    case 'read': {
      const day = option('day');
      const pub = publicNode();
      const stored = readJsonIfExists(file('channel.json'));
      const user = option('user') ?? stored?.user?.identityID;
      check(user, 'USAGE', 'Give --user or read the response first');
      const keyId = proefKeyId(day);
      const found = await findStorage({ rpc: pub.rpc, userId: user, delegateId: DELEGATE_ID });
      const ivk = stored?.channel?.ivkHex ? hexToBytes(stored.channel.ivkHex) : undefined;
      const storage = [];
      for (const s of found.storage) {
        const { values, blockheight } = await storageValues({ rpc: pub.rpc, id: s.id, keyId });
        storage.push({
          id: s.id, name: s.name, blockheight,
          values: values.map((v) => {
            const read = readAsOutsiderAndOwner(v, ivk);
            const show = (r) => r && (r.readable ? { readable: true, visibility: r.visibility, round: r.record.round, player: r.record.player, hasSalts: Boolean(r.record.attestation?.descriptor) } : r);
            return { outsider: show(read.outsider), withChannelKey: show(read.owner) };
          }),
        });
      }
      return out({ user: found.userId, delegateKeys: found.delegateKeys, keyId, storage, via: 'api.verustest.net' });
    }

    default:
      throw new ProefError('USAGE', 'Commands: reply-key, pairing-qr, read-response, register-check, register-commit, register, write, read');
  }
}

main().catch((error) => {
  console.error(`${error.code ?? 'ERROR'}: ${error.message}`);
  process.exitCode = 1;
});

