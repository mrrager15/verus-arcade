/**
 * Fase 9-B: een naam aanvragen zoals Verus Mobile, bij de ECHTE draaiende server.
 *
 *   node scripts/agent/provision-live.mjs request <naam> [--recovery self|arcade] [--server http://127.0.0.1:8100]
 *   node scripts/agent/provision-live.mjs check <aanvraag> [--server …]
 *
 * `request`: maakt een QR via de site (zoals /name), leest hem zoals Mobile, maakt een nieuwe
 * sleutel en zet die meteen in de wallet van de VRSCTEST-daemon (`importprivkey`, zonder
 * rescan), zodat de nieuwe ID een eigenaar heeft en later als testspeler kan dienen. De sleutel
 * wordt nooit getoond of bewaard buiten de wallet. Daarna gaat de aanvraag naar de webhook en
 * wordt het antwoord nagekeken zoals Mobile dat doet. Kost niets en registreert niets: dat doet
 * `scripts/operator/provision.mjs approve`, na goedkeuring van deze ene naam.
 *
 * `check`: de stand via de info-URI (getekend, nagekeken zoals Mobile) en, als de ID bestaat,
 * wat er op de chain staat. Alleen lezen.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';

const { loadConfig } = await import('../../server/config.mjs');
const { createClient, parseConf } = await import('../../server/verus/requests.mjs');
const { rpc } = await import('../../server/rpc.mjs');
const { REAL_OPERATOR } = await import('../../server/test-rounds.mjs');
const { checkReplyLikeMobile, readProvisioningQr, submitNameLikeMobile } = await import('./test-provisioning.mjs');

const require = createRequire(import.meta.url);
const { ECPair, networks } = require('@bitgo/utxo-lib');

const args = process.argv.slice(2);
const flag = (name, fallback) => { const at = args.indexOf(name); return at === -1 ? fallback : args.splice(at, 2)[1]; };
const server = flag('--server', 'http://127.0.0.1:8100').replace(/\/+$/, '');
const recovery = flag('--recovery', 'self');
const [action, value] = args;
if (!['request', 'check'].includes(action) || !value) throw new Error('Gebruik: provision-live.mjs request <naam> [--recovery self|arcade] | check <aanvraag> [--server url]');
if (!['self', 'arcade'].includes(recovery)) throw new Error('--recovery is self of arcade');

const runtime = loadConfig();
if (runtime.network !== 'vrsctest') throw new Error('Alleen VRSCTEST');
const info = await rpc('getinfo');
if (info?.name !== 'VRSCTEST' || info?.testnet !== true) throw new Error('De daemon is niet VRSCTEST');
const conf = parseConf(fs.readFileSync(runtime.confPath, 'utf8'));
const client = createClient({ rpcUrl: `http://${conf.rpchost ?? '127.0.0.1'}:${conf.rpcport}`, rpcAuth: { username: conf.rpcuser, password: conf.rpcpassword } });

async function api(path, init) {
  const response = await fetch(`${server}${path}`, init ? { ...init, headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) } : undefined);
  const json = await response.json();
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${JSON.stringify(json)}`);
  return json;
}

if (action === 'request') {
  const made = await api('/api/v1/provisioning/requests', { method: 'POST', body: { recovery } });
  const qr = readProvisioningQr(made.walletUri);
  // De sleutel gaat rechtstreeks de wallet in; dit proces toont of bewaart hem nergens.
  const pair = ECPair.makeRandom({ network: networks.verus });
  const key = { address: pair.getAddress(), wif: pair.toWIF() };
  await rpc('importprivkey', [key.wif, `verus-arcade testspeler (${value})`, false]);
  const mine = await rpc('validateaddress', [key.address]);
  if (mine?.ismine !== true) throw new Error('De wallet nam de sleutel niet op');
  const sent = await submitNameLikeMobile({ qr, name: value, key });
  if (sent.status !== 200) throw new Error(`Webhook: HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
  const reply = await checkReplyLikeMobile({ client, qr, name: value, json: sent.json });
  const view = await api(`/api/v1/provisioning/requests/${made.requestId}`);
  console.log(JSON.stringify({
    operation: 'provision-live-request', requestId: made.requestId, name: view.fullyQualifiedName, identityAddress: view.identityAddress,
    playerAddress: key.address, recovery: view.recovery, status: view.status, mobileSees: reply.state, signer: qr.signerId,
  }, null, 2));
} else {
  const view = await api(`/api/v1/provisioning/requests/${value}`);
  const status = await fetch(`${server}/api/v1/provisioning/webhook/${value}/status`);
  const json = await status.json();
  // Zoals Mobile: het antwoord moet van dezelfde ID komen als de QR (Arcade@).
  const qr = { signerId: REAL_OPERATOR.iAddress, parentId: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
  const reply = status.ok ? await checkReplyLikeMobile({ client, qr, name: view.name, json }) : null;
  let chain = null;
  try {
    const id = await rpc('getidentity', [view.identityAddress]);
    chain = {
      name: id.fullyqualifiedname, status: id.status, primaryaddresses: id.identity.primaryaddresses, revocation: id.identity.revocationauthority,
      recovery: id.identity.recoveryauthority, blockheight: id.blockheight, walletCanSpend: id.canspendfor === true,
    };
  } catch (error) {
    if (error?.code !== -5) throw error;
  }
  console.log(JSON.stringify({ operation: 'provision-live-check', site: { status: view.status, name: view.fullyQualifiedName, recovery: view.recovery }, mobileSees: reply, chain }, null, 2));
}
