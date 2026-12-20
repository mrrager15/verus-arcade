/**
 * Dezelfde proef als e2e-local.mjs, maar ECHT op VRSCTEST: één testronde op de
 * test-operator `arcade-storage-poc@`, gespeeld door de testspeler met diezelfde ID, van commitment tot onafhankelijke controle via de publieke node.
 *
 *   VERUS_OPERATOR_ACK=RUN_VRSCTEST_LIVE_REHEARSAL node scripts/agent/e2e-live.mjs [--game number-target|word-grid] [--minutes 10] [--port 8110]
 *
 * Wat het kost: ±8 identity-updates van de test-ID, elk hoogstens 0,01 VRSCTEST,
 * alleen uit haar eigen saldo. Duur: de ronde plus het wachten op ±8 blokken.
 *
 * Grenzen: nooit op `Arcade@` (testmodus, eigen database); voor het afsluiten wacht het
 * tot een lopende cyclus klaar is (slotbestand). Elke update wacht tot de vorige bevestigd is. Stopt het script
 * halverwege, dan maakt de cyclus in testmodus de ronde later gewoon af.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ACK = 'RUN_VRSCTEST_LIVE_REHEARSAL';
if (process.env.VERUS_OPERATOR_ACK !== ACK) throw new Error(`Zet VERUS_OPERATOR_ACK=${ACK}`);
const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? fallback : Number(process.argv[index + 1]);
  if (!Number.isSafeInteger(value)) throw new Error(`${name} vraagt een geheel getal`);
  return value;
};
const gameFlag = process.argv.indexOf('--game');
const GAME = gameFlag === -1 ? 'number-target' : process.argv[gameFlag + 1];
if (!['number-target', 'word-grid'].includes(GAME)) throw new Error('--game: number-target of word-grid');
const MINUTES = option('--minutes', 10);
const PORT = option('--port', 8110);
if (PORT === 8100) throw new Error('--port: 8100 is de gewone server');
const WAIT_MS = 40 * 60_000;
const ORIGIN = `http://127.0.0.1:${PORT}`;

delete process.env.VERUS_OPERATOR_ACK; // elk operator-commando krijgt zijn eigen ACK
Object.assign(process.env, {
  ARCADE_NETWORK: 'vrsctest', ARCADE_TEST_ROUNDS: '1', ARCADE_ORIGIN: ORIGIN, ARCADE_AUTH_PORT: String(PORT), WALLET_RESPONSE_MODE: 'redirect',
  ARCADE_STATE_PATH: path.resolve('server', 'data', 'test-state.json'),
});
const { REAL_OPERATOR, TEST_OPERATOR, applyTestRoundEnvironment } = await import('../../server/test-rounds.mjs');
applyTestRoundEnvironment();
if (fs.existsSync('.env')) process.loadEnvFile('.env');

const { makeArcadeApp, config } = await import('../../server/app.mjs');
const { createRuntimeServices } = await import('../../server/runtime-services.mjs');
const { STEP_ACKS } = await import('../../server/daily-cycle-plan.mjs');
const { rpc } = await import('../../server/rpc.mjs');
const { TestPlayer } = await import('./test-player.mjs');
const { TestWallet } = await import('./test-wallet.mjs');

const started = Date.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text) => console.log(`${new Date().toTimeString().slice(0, 8)} ${text}`);
function expect(ok, message) { if (!ok) throw new Error(message); }

/** Een bestaand script uitvoeren; geeft zijn JSON terug. */
function run(script, args, ack = null) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    if (ack) env.VERUS_OPERATOR_ACK = ack;
    const child = spawn(process.execPath, [path.join('scripts', ...script.split('/')), ...args], { env });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out.slice(out.indexOf('{'))); } catch { /* geen JSON */ }
      const error = err.split('\n').map((l) => l.trim()).find((l) => /^\w*Error(?: \[\w+\])?: /.test(l)) ?? null;
      resolve({ code, json, error });
    });
  });
}
async function lifecycle(action, args) {
  const result = await run('operator/round-lifecycle.mjs', [action, ...args], STEP_ACKS[action]);
  expect(result.code === 0, `${action}: ${result.error ?? `exit ${result.code}`}`);
  return result.json;
}
async function until(label, probe, everyMs = 15_000) {
  const limit = Date.now() + WAIT_MS;
  for (;;) {
    const value = await probe();
    if (value) return value;
    expect(Date.now() < limit, `${label}: niet bevestigd binnen ${WAIT_MS / 60_000} minuten`);
    await sleep(everyMs);
  }
}

const lock = path.resolve('server', 'data', 'daily-cycle.lock');
const funds = async () => (await rpc('getaddressutxos', [{ addresses: [TEST_OPERATOR.iAddress] }])).reduce((sum, u) => sum + u.satoshis, 0) / 1e8;
const before = await funds();
expect(before >= 0.1, `${TEST_OPERATOR.name} heeft ${before} VRSCTEST; minstens 0,1 nodig`);
say(`saldo van ${TEST_OPERATOR.name}: ${before} VRSCTEST`);

const services = createRuntimeServices({ runtime: config.runtime });
const server = makeArcadeApp(services).listen(PORT, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });

let roundId = null;
try {
  const wallet = new TestWallet({
    rpc, identityId: TEST_OPERATOR.iAddress, serviceId: REAL_OPERATOR.iAddress,
    broadcast: (raw) => rpc('sendrawtransaction', [raw]),
  });
  const player = new TestPlayer({ origin: ORIGIN, wallet });

  // 1. Een echte testronde: commitment op de chain, dan open.
  const created = await lifecycle('round-create', ['--game', GAME, '--test-minutes', String(MINUTES)]);
  roundId = created.round.roundId;
  say(`ronde ${roundId} gemaakt; commitment uitzenden`);
  await lifecycle('round-submit', [roundId]);
  await until('commitment', async () => (await lifecycle('round-open', [roundId])).roundStatus === 'open');
  const round = await player.currentRound(GAME);
  expect(round?.roundId === roundId && round.availability === 'open', 'de ronde is niet speelbaar (commitment te laat bevestigd?)');
  say('commitment bevestigd, ronde open');

  // 2. Spelen, tekenen en verzegelen, zoals een speler met Verus Mobile.
  await player.login();
  const played = await player.play(GAME, round);
  expect(played.solved, 'niet opgelost');
  const signed = await player.sign(played.attemptId);
  expect(signed.after.status === 'signed', `tekenen: ${signed.delivered.error}`);
  const publish = async (kind) => {
    const { delivered, approved } = await player.publish(played.attemptId, kind);
    expect(!delivered.error, `${kind}: ${delivered.error}`);
    say(`${kind}: uitgezonden (${approved.txid.slice(0, 8)}…), wachten op een blok`);
    const path_ = `/api/v1/attempts/${played.attemptId}/publish-request?kind=${kind}`;
    const done = await until(kind, async () => {
      // Bij elke vraag leest de server de chain terug; "published" is zijn oordeel, niet dat van de wallet.
      const { publication } = await player.api(path_);
      expect(publication.status !== 'mismatch', `${kind}: op de chain staat iets anders`);
      return publication.status === 'published' ? publication : null;
    });
    say(`${kind}: teruggelezen van de chain (blok ${done.publishedHeight ?? '?'})`);
  };
  say(`opgelost in ${played.moves.length}, getekend`);
  await publish('bundle');

  // 3. De ronde afsluiten met de gewone cyclus, in testmodus.
  const closes = Number(round.closesAt);
  if (Date.now() < closes) { say(`wachten tot de ronde sluit (${new Date(closes).toTimeString().slice(0, 8)})`); await sleep(closes - Date.now() + 2_000); }
  await until('cyclus', async () => {
    if (fs.existsSync(lock)) return false; // de echte cyclus is bezig en gaat voor
    const cycle = await run('operator/daily-cycle.mjs', ['--max-wait', '900'], 'RUN_VRSCTEST_DAILY_CYCLE');
    expect(cycle.code !== 1, `cyclus geblokkeerd: ${JSON.stringify(cycle.json?.steps?.at(-1) ?? cycle.error)}`);
    return cycle.code === 0;
  });
  say('resultaten, attestatie en reveal bevestigd');
  await publish('result');
  await publish('attestation');

  // 4. Alles nagaan zoals een buitenstaander: alleen de publieke node.
  const checks = {
    ronde: await run('agent/round-check.mjs', [roundId]),
    bundel: await run('agent/bundle-check.mjs', [TEST_OPERATOR.iAddress, roundId]),
    naspelen: await run('agent/round-replay-check.mjs', [roundId, '--server', ORIGIN]),
  };
  for (const [name, check] of Object.entries(checks)) say(`${check.code === 0 ? 'ok  ' : 'FOUT'} onafhankelijk: ${name}`);
  expect(Object.values(checks).every((check) => check.code === 0), 'de onafhankelijke controle klopt niet');
  const after = await funds();
  say(`Alles in orde: ${roundId}, ${Math.round((Date.now() - started) / 60_000)} minuten, kosten ${(before - after).toFixed(4)} VRSCTEST`);
} catch (error) {
  say(`NIET IN ORDE${roundId ? ` (${roundId})` : ''}: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  services.close();
}
process.exit();
