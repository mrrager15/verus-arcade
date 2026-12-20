import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { ANSWERS } from '../../shared/games/word-grid/1.0.0/answers.mjs';
import { calculate, normalizeAction } from '../../shared/games/number-target/1.0.0/rules.mjs';
import { evaluateGuess } from '../../shared/games/word-grid/1.0.0/rules.mjs';
import { testIdentity, testKey } from '../../shared/testing/bundle-receipt.mjs';
import { P, TESTNET_SYSTEM_ID, VerusRequests } from '../../server/verus/requests.mjs';
import { nextWord, solveNumberTarget } from './test-player.mjs';
import { TestWallet } from './test-wallet.mjs';

const require = createRequire(import.meta.url);
const { VerusIdInterface } = require('verusid-ts-client');
const ARCADE = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp';
const PLAYER = 'i9ARtCeKDBH84LvevYPoMxtZNxfts3c5SN';
const TIP = 2_000;
const MESSAGE = 'Verus Arcade attempt v1\nround:x';
const REQUEST_ID = '00112233445566778899aabbccddeeff00112233';
const sdk = new VerusIdInterface('VRSCTEST', 'http://127.0.0.1:1');
const keys = { [ARCADE]: testKey(), [PLAYER]: testKey() };
const record = (id) => testIdentity(id, keys[id], TIP);

const digestOf = (id, datahash) => P.SignatureData.fromJson({
  version: 1, systemid: TESTNET_SYSTEM_ID, hashtype: 5, signaturehash: datahash, identityid: id, signaturetype: 1, signature: '',
}).getIdentityHash({ version: 2, hash_type: 5, height: TIP });

/** Nep-daemon die echt tekent (testsleutels), zoals `signdata` en `verifysignature`. */
function daemon(overrides = {}) {
  const calls = [];
  const rpc = async (method, params = []) => {
    calls.push({ method, params });
    if (overrides[method]) return overrides[method](...params);
    if (method === 'getinfo') return { blocks: TIP };
    if (method === 'signdata') {
      const [{ address, datahash }] = params;
      return { signature: await sdk.signHash(address, digestOf(address, datahash), keys[address].toWIF(), record(address), TIP, TESTNET_SYSTEM_ID) };
    }
    if (method === 'verifysignature') {
      const [{ address, signature, datahash }] = params;
      const ok = await sdk.verifyHash(address, signature, digestOf(address, datahash), record(address), TESTNET_SYSTEM_ID);
      return { signaturestatus: ok ? 'verified' : 'invalid' };
    }
    if (method === 'updateidentity') return 'aabb';
    if (method === 'decoderawtransaction') return { txid: '9'.repeat(64) };
    throw new Error(`Unexpected RPC ${method}`);
  };
  return { rpc, calls };
}

/** De echte server-kant (VerusRequests) op een nagebootste chain. */
function arcade({ signer = ARCADE } = {}) {
  const now = Date.now();
  const client = new VerusIdInterface('VRSCTEST', 'http://127.0.0.1:1');
  client.interface = {
    async getInfo() { return { result: { chainid: TESTNET_SYSTEM_ID, name: 'VRSCTEST', testnet: true, blocks: TIP } }; },
    async getIdentity(id) { return { result: record(id) }; },
    async getBlock() { return { result: { time: Math.floor(now / 1000) } }; },
  };
  return new VerusRequests({ client, serviceId: signer, serviceWif: keys[signer].toWIF(), now: () => now });
}

const wallet = (overrides, options = {}) => {
  const { rpc, calls } = daemon(overrides);
  return { wallet: new TestWallet({ rpc, identityId: PLAYER, serviceId: ARCADE, ...options }), calls };
};
const signRequest = (server, input = {}) => server.createSignRequest({
  message: MESSAGE, callbackUrl: 'http://127.0.0.1:8110/api/v1/sign-jobs/x/response', requestIdHex: REQUEST_ID, responseMode: 'redirect', ...input,
});

test('testwallet: de server aanvaardt de handtekening op een poging', async () => {
  const server = arcade();
  const built = await signRequest(server);
  const { wallet: phone } = wallet();
  const approved = await phone.approve(built.walletUri);
  assert.equal(approved.kind, 'sign');
  assert.deepEqual(approved.returnTo, { url: 'http://127.0.0.1:8110/api/v1/sign-jobs/x/response', redirect: true });
  const verified = await server.verifySignResponse({ body: approved.body, requestHex: built.requestHex, message: MESSAGE, requestIdHex: REQUEST_ID, expectedSigner: PLAYER });
  assert.equal(verified.identityId, PLAYER);
  assert.equal(verified.signingHeight, TIP);
});

test('testwallet: antwoorden met een andere ID wordt door de server herkend', async () => {
  const server = arcade();
  const built = await signRequest(server);
  const approved = await wallet().wallet.approve(built.walletUri, { signAs: ARCADE });
  await assert.rejects(
    server.verifySignResponse({ body: approved.body, requestHex: built.requestHex, message: MESSAGE, requestIdHex: REQUEST_ID, expectedSigner: PLAYER }),
    (error) => error.code === 'SIGNER_MISMATCH',
  );
});

test('testwallet weigert onleesbare verzoeken, een andere dienst en een ongeldige handtekening', async () => {
  const built = await signRequest(arcade());
  await assert.rejects(wallet().wallet.approve('verus://onzin'), (error) => error.code === 'MALFORMED_REQUEST');
  const other = await signRequest(arcade({ signer: PLAYER }));
  await assert.rejects(wallet().wallet.approve(other.walletUri), (error) => error.code === 'UNKNOWN_SERVICE');
  const { wallet: suspicious, calls } = wallet({ verifysignature: () => ({ signaturestatus: 'invalid' }) });
  await assert.rejects(suspicious.approve(built.walletUri), (error) => error.code === 'INVALID_REQUEST_SIGNATURE');
  assert.equal(calls.some((call) => call.method === 'signdata'), false, 'niets getekend');
});

test('testwallet bouwt een identity-update alleen (returntx) en zendt zelf niets uit', async () => {
  const server = arcade();
  const recordJson = '{"schema":"x"}';
  const input = {
    playerId: PLAYER, playerName: 'arcade-storage-poc', playerParent: TESTNET_SYSTEM_ID,
    keyFqn: 'Arcade.VRSCTEST.::arcade.player.result.x',
  };
  const keyId = P.getDataKey(input.keyFqn).id;
  const built = await server.createPlayerResultRequest({ ...input, keyId, recordJson, callbackUrl: 'http://127.0.0.1:8110/r', requestIdHex: REQUEST_ID, responseMode: 'redirect' });
  const { wallet: phone, calls } = wallet();
  const approved = await phone.approve(built.walletUri);
  assert.equal(approved.kind, 'publish');
  assert.equal(approved.broadcast, false);
  const [update] = calls.filter((call) => call.method === 'updateidentity');
  assert.equal(update.params[1], true, 'returntx');
  assert.equal(calls.some((call) => call.method === 'sendrawtransaction'), false);
  const verified = await server.verifyPlayerResultResponse({ body: approved.body, requestHex: built.requestHex, requestIdHex: REQUEST_ID, playerId: PLAYER, keyId, recordJson });
  assert.equal(verified.txid, '9'.repeat(64));

  const { wallet: stranger } = wallet({}, { identityId: ARCADE });
  await assert.rejects(stranger.approve(built.walletUri), (error) => error.code === 'UNSAFE_UPDATE');
  const { wallet: late } = wallet({ getinfo: () => ({ blocks: TIP + 61 }) });
  await assert.rejects(late.approve(built.walletUri), (error) => error.code === 'REQUEST_EXPIRED');
});

test('testspeler: lost Number Target op met het openbare deel van de puzzel', () => {
  for (const puzzle of [
    { numbers: [100, 25, 7, 3, 2, 9], target: 107 },
    { numbers: [75, 50, 2, 3, 8, 7], target: 812 },
    { numbers: [25, 100, 1, 1, 10, 4], target: 999 },
  ]) {
    const move = solveNumberTarget(puzzle);
    assert.equal(calculate(normalizeAction(move), puzzle.numbers), puzzle.target, move);
  }
  assert.equal(solveNumberTarget({ numbers: [100, 25, 7, 3, 2, 9], target: 107 }), '100+7', 'kortste oplossing');
  assert.equal(solveNumberTarget({ numbers: [1, 1, 1, 1, 1, 1], target: 999 }), null);
});

test('testspeler: volgt bij Word Grid alleen de feedback', () => {
  for (const answer of [ANSWERS[0], ANSWERS[57], ANSWERS.at(-1)]) {
    const history = [];
    while (history.length < 6 && history.at(-1)?.guess !== answer) {
      const guess = nextWord(history);
      history.push({ guess, pattern: evaluateGuess(guess, answer) });
    }
    assert.equal(history.at(-1).guess, answer);
  }
  const solved = evaluateGuess(ANSWERS[0], ANSWERS[0]);
  const missed = evaluateGuess(ANSWERS[0], ANSWERS.find((word) => word !== ANSWERS[0]));
  assert.equal(nextWord([{ guess: ANSWERS[0], pattern: solved }, { guess: ANSWERS[0], pattern: missed }]), null, 'tegenstrijdige feedback');
});

test('testwallet met broadcast: betaalt alleen de fee uit de eigen ID, anders wordt er niets uitgezonden', async () => {
  const server = arcade();
  const keyId = P.getDataKey('Arcade.VRSCTEST.::arcade.player.result.x').id;
  const built = await server.createPlayerResultRequest({
    playerId: PLAYER, playerName: 'arcade-storage-poc', playerParent: TESTNET_SYSTEM_ID, keyFqn: 'Arcade.VRSCTEST.::arcade.player.result.x',
    keyId, recordJson: '{"schema":"x"}', callbackUrl: 'http://127.0.0.1:8110/r', requestIdHex: REQUEST_ID, responseMode: 'redirect',
  });
  const [base, coin, txid] = ['a', 'b', '9'].map((c) => c.repeat(64));
  const send = async ({ change = 99_500_000, to = PLAYER, spend = coin } = {}) => {
    const sent = [];
    const { wallet: phone, calls } = wallet({
      getidentity: () => ({ txid: base, vout: 0 }),
      getaddressutxos: () => [{ txid: base, outputIndex: 0, satoshis: 0 }, { txid: coin, outputIndex: 1, satoshis: 100_000_000 }],
      decoderawtransaction: () => ({
        txid, vin: [{ txid: base, vout: 0 }, { txid: spend, vout: 1 }],
        vout: [{ valueSat: 0, scriptPubKey: {} }, { valueSat: change, scriptPubKey: { addresses: [to] } }],
      }),
    }, { broadcast: async (raw) => { sent.push(raw); return txid; } });
    const outcome = await phone.approve(built.walletUri).then((approved) => approved.broadcast, (error) => error.code);
    return { outcome, sent: sent.length, params: calls.find((call) => call.method === 'updateidentity').params.slice(1) };
  };
  assert.deepEqual(await send(), { outcome: true, sent: 1, params: [true, false, 0.005, PLAYER] });
  for (const bad of [{ change: 98_000_000 }, { change: 100_000_000 }, { to: ARCADE }, { spend: 'c'.repeat(64) }]) {
    const { outcome, sent } = await send(bad);
    assert.deepEqual([outcome, sent], ['UNSAFE_UPDATE', 0], JSON.stringify(bad));
  }
});
