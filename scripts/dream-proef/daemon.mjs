/**
 * Proef opslag-ID: verbindingen. Alleen voor de opdrachtregel (proef.mjs, dry-run.mjs);
 * de modules zelf krijgen hun RPC-functies mee, zodat de tests zonder netwerk draaien.
 *
 *  - eigen daemon (VRSCTEST, gegevens uit vrsctest.conf; nooit getoond), met een vaste lijst
 *    toegestane aanroepen. Uitzenden (`registernamecommitment`, `sendrawtransaction`) kan alleen
 *    via een apart object dat de opdrachtregel pas na de ACK maakt;
 *  - de publieke node api.verustest.net (alleen lezen);
 *  - een SDK-client (verusid-ts-client 249b42d) op de eigen daemon, voor de gebundelde transactie.
 */
import fs from 'node:fs';

import { VerusIdInterface } from 'verusid-ts-client';

import { loadConfig } from '../../server/config.mjs';

import { PUBLIC_RPC_URL, assertDaemonWindow, check } from './config.mjs';

/** Lezen, tekenen en bouwen; niets dat uitzendt. `registeridentity` alleen met returntx. */
const READ_AND_SIGN = new Set([
  'getinfo', 'getidentity', 'getidentitycontent', 'getcurrency', 'getaddressutxos', 'getrawtransaction', 'decoderawtransaction',
  'signdata', 'verifysignature', 'signrawtransaction', 'fundrawtransaction', 'listunspent', 'decryptdata', 'registeridentity',
  'getidentitieswithrevocation', 'z_validateaddress',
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
    body: JSON.stringify({ jsonrpc: '1.0', id: `dream-proef-${method}`, method, params }),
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
 * De eigen VRSCTEST-daemon. Weigert tijdens de nachtcyclus.
 * @param {{ allowBroadcast?: boolean }} [options]  alleen na de ACK in de opdrachtregel
 */
export function localDaemon({ allowBroadcast = false } = {}) {
  const runtime = loadConfig();
  check(runtime.network === 'vrsctest', 'NOT_TESTNET', 'The proef runs on VRSCTEST only');
  const conf = parseConf(runtime.confPath);
  const url = `http://${conf.rpchost ?? '127.0.0.1'}:${conf.rpcport}`;
  const auth = { username: conf.rpcuser, password: conf.rpcpassword };
  check(conf.rpcport && auth.username && auth.password, 'NO_DAEMON_CONF', 'vrsctest.conf has no RPC settings');
  const rpc = async (/** @type {string} */ method, /** @type {any[]} */ params = []) => {
    assertDaemonWindow();
    const allowed = READ_AND_SIGN.has(method) || (allowBroadcast && BROADCAST.has(method));
    check(allowed, 'RPC_NOT_ALLOWED', `The proef does not call ${method}${BROADCAST.has(method) ? ' without its ACK' : ''}`);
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
