/**
 * V1 opslag-ID: verbindingen, voor operator-scripts. De modules zelf krijgen hun RPC-functies mee,
 * zodat de tests zonder netwerk draaien. Afgeleid van de proef (scripts/dream-proef/daemon.mjs).
 *
 *  - eigen daemon (VRSCTEST, gegevens uit vrsctest.conf; nooit getoond), met een vaste lijst
 *    toegestane aanroepen. Geen `fundrawtransaction` of `sendcurrency`: geld komt alleen van een
 *    met naam gekozen adres, via `createrawtransaction`. Uitzenden (`registernamecommitment`,
 *    `sendrawtransaction`) kan alleen via een object dat de opdrachtregel pas na de ACK maakt;
 *  - de publieke node api.verustest.net (alleen lezen);
 *  - een SDK-client (verusid-ts-client 249b42d) op de eigen daemon, voor de gebundelde transactie.
 */
import fs from 'node:fs';

import { VerusIdInterface } from 'verusid-ts-client';

import { loadConfig } from '../server/config.mjs';

import { PUBLIC_RPC_URL, assertDaemonWindow, check } from './config.mjs';

/** Lezen, tekenen en bouwen; niets dat uitzendt. `registeridentity` alleen met returntx. */
const READ_AND_SIGN = new Set([
  'getinfo', 'getidentity', 'getidentitycontent', 'getcurrency', 'getaddressutxos', 'getrawtransaction', 'decoderawtransaction',
  'signdata', 'verifysignature', 'signrawtransaction', 'createrawtransaction', 'decryptdata', 'registeridentity',
  'getidentitieswithrevocation', 'getidentitieswithaddress', 'z_validateaddress', 'getaddressbalance', 'getblockcount',
]);
const BROADCAST = new Set(['registernamecommitment', 'sendrawtransaction']);

function parseConf(file) {
  const out = /** @type {Record<string, string>} */ ({});
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) out[t.slice(0, eq).trim().toLowerCase()] = t.slice(eq + 1).trim();
  }
  return out;
}

async function jsonRpc(url, auth, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}` } : {}) },
    body: JSON.stringify({ jsonrpc: '1.0', id: `arcade-dream-${method}`, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => null);
  if (body?.error) {
    const error = new Error(`${method}: ${body.error.message}`);
    /** @type {any} */ (error).code = body.error.code;
    throw error;
  }
  check(response.ok && body, 'RPC_FAILED', `${method}: HTTP ${response.status}`);
  return body.result;
}

/**
 * De eigen VRSCTEST-daemon. Voor operator-scripts weigert ze tijdens de nachtcyclus; de server
 * (alleen lezen en tekenen, nooit uitzenden) geeft `respectNightWindow: false`.
 * @param {{ allowBroadcast?: boolean, respectNightWindow?: boolean }} [options]  allowBroadcast alleen na de ACK in de opdrachtregel
 */
export function localDaemon({ allowBroadcast = false, respectNightWindow = true } = {}) {
  check(!(allowBroadcast && !respectNightWindow), 'RPC_NOT_ALLOWED', 'Broadcasting always respects the night window');
  const runtime = loadConfig();
  check(runtime.network === 'vrsctest', 'NOT_TESTNET', 'Only VRSCTEST');
  const conf = parseConf(runtime.confPath);
  const url = `http://${conf.rpchost ?? '127.0.0.1'}:${conf.rpcport}`;
  const auth = { username: conf.rpcuser, password: conf.rpcpassword };
  check(conf.rpcport && auth.username && auth.password, 'NO_DAEMON_CONF', 'vrsctest.conf has no RPC settings');
  const rpc = async (/** @type {string} */ method, /** @type {any[]} */ params = []) => {
    if (respectNightWindow) assertDaemonWindow();
    const allowed = READ_AND_SIGN.has(method) || (allowBroadcast && BROADCAST.has(method));
    check(allowed, 'RPC_NOT_ALLOWED', `Not allowed here: ${method}${BROADCAST.has(method) ? ' without its ACK' : ''}`);
    if (method === 'registeridentity') check(params[1] === true, 'RPC_NOT_ALLOWED', 'registeridentity only with returntx');
    return jsonRpc(url, auth, method, params);
  };
  return { rpc, sdk: () => new VerusIdInterface('VRSCTEST', url, { auth, timeout: 30_000 }) };
}

/** De publieke node (alleen lezen). */
export function publicNode() {
  const rpc = (/** @type {string} */ method, /** @type {any[]} */ params = []) => jsonRpc(PUBLIC_RPC_URL, null, method, params);
  return { rpc, sdk: () => new VerusIdInterface('VRSCTEST', PUBLIC_RPC_URL, { timeout: 30_000 }) };
}

/** Haalt de vorige uitvoer van elke invoer op (waarde, adressen, ID-definitie, reservering). */
export async function prevoutsOf(rpc, decoded) {
  const cache = new Map();
  const prevouts = [];
  for (const input of decoded.vin) {
    if (!cache.has(input.txid)) cache.set(input.txid, await rpc('getrawtransaction', [input.txid, 1]));
    const out = cache.get(input.txid).vout[input.vout];
    const script = out.scriptPubKey ?? {};
    prevouts.push({
      txid: input.txid, vout: input.vout, value: out.value, addresses: script.addresses ?? [],
      identityprimary: script.identityprimary, commitment: Boolean(script.commitmenthash),
    });
  }
  return prevouts;
}

/** Tekent een hash van 32 bytes als `identityId` via `signdata` op de daemon (v2-handtekening, base64). */
export const daemonSigner = (rpc, identityId) => async (/** @type {Uint8Array} */ hash) => {
  const signed = await rpc('signdata', [{ address: identityId, datahash: Buffer.from(hash).toString('hex') }]);
  check(typeof signed?.signature === 'string', 'NO_SIGNATURE', `The daemon did not sign as ${identityId}`);
  return signed.signature;
};
