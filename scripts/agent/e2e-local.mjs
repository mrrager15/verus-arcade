/**
 * Volledige proef van login tot attestatie, zonder telefoon en zonder iets uit te zenden.
 *
 *   node scripts/agent/e2e-local.mjs [--port 8110] [--json]
 *
 * Start een eigen server (alleen 127.0.0.1) op een tijdelijke database, maakt een
 * testronde per game en laat de automatische testspeler (`arcade-storage-poc@`) alles
 * doen wat een speler met Verus Mobile doet: inloggen, spelen, tekenen, zijn zetten
 * verzegelen, en na de ronde resultaat en attestatie in zijn ID zetten. Daarna vraagt een
 * nieuwe speler (wegwerpsleutel) een naam aan zoals Verus Mobile ("kies je naam"); er
 * wordt niets geregistreerd.
 *
 * Echt: de app-code, de handtekeningen (daemon en service-sleutel), het bouwen en
 * versleutelen van de transacties, en alle controles door de server.
 * Nagebootst: de chain. Commitment, resultaten, reveal en de updates van de speler
 * worden "op papier" bevestigd; er gaat geen transactie het netwerk op en het kost niets.
 * Niet getest: Verus Mobile zelf, de fee en het teruglezen van de chain.
 *
 * Nodig: de VRSCTEST-daemon met de sleutel van de test-ID, en `.env` met de
 * service-sleutel (dit script laadt dat bestand zoals de server, en toont er niets van).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const portFlag = args.indexOf('--port');
const PORT = portFlag === -1 ? 8110 : Number(args[portFlag + 1]);
if (!Number.isSafeInteger(PORT) || PORT < 1024 || PORT > 65_535 || PORT === 8100) throw new Error('--port: kies een vrije poort (niet 8100)');
const asJson = args.includes('--json');
const ORIGIN = `http://127.0.0.1:${PORT}`;
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcade-e2e-'));

// Vóór .env en vóór de server-modules: eigen database, eigen toestand, eigen adres.
Object.assign(process.env, {
  ARCADE_NETWORK: 'vrsctest', ARCADE_ORIGIN: ORIGIN, ARCADE_AUTH_PORT: String(PORT), WALLET_RESPONSE_MODE: 'redirect',
  ARCADE_DATABASE_PATH: path.join(workdir, 'e2e.sqlite'), ARCADE_STATE_PATH: path.join(workdir, 'state.json'),
});
delete process.env.ARCADE_TEST_ROUNDS;
if (fs.existsSync('.env')) process.loadEnvFile('.env');

const { makeArcadeApp, config } = await import('../../server/app.mjs');
const { createRuntimeServices } = await import('../../server/runtime-services.mjs');
const { createRoundAttestations } = await import('../../server/attestation-service.mjs');
const { createDailyHiddenDefinition, testRoundSchedule, withEncryptionAddressFor } = await import('../../server/daily-round-schedule.mjs');
const { dailyGames } = await import('../../server/games/generators.mjs');
const { ResultCoordinator } = await import('../../server/result-coordinator.mjs');
const { RevealCoordinator } = await import('../../server/reveal-coordinator.mjs');
const { RoundCoordinator } = await import('../../server/round-coordinator.mjs');
const { rpc } = await import('../../server/rpc.mjs');
const { REAL_OPERATOR, TEST_OPERATOR } = await import('../../server/test-rounds.mjs');
const { parseActionBundle } = await import('../../shared/action-bundle.mjs');
const { roundKeyFromSalt } = await import('../../shared/round-key.mjs');
const { readMobileRecord } = await import('../../shared/verus-decrypt.mjs');
const { TestPlayer } = await import('./test-player.mjs');
const { TestWallet } = await import('./test-wallet.mjs');
const { checkReplyLikeMobile, readProvisioningQr, submitNameLikeMobile, throwawayKey } = await import('./test-provisioning.mjs');
const { P, TESTNET_SYSTEM_ID, nativeHeight } = await import('../../server/verus/requests.mjs');

const steps = [];
let failed = false;
function report(name, ok, detail = '') {
  steps.push({ name, ok, ...(detail ? { detail } : {}) });
  if (!ok) failed = true;
  if (!asJson) console.log(`${ok ? '  ok  ' : ' FOUT '} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function step(name, run) {
  try {
    const detail = await run();
    report(name, true, typeof detail === 'string' ? detail : '');
  } catch (error) {
    report(name, false, error instanceof Error ? error.message : String(error));
  }
}
function expect(ok, message) { if (!ok) throw new Error(message); }
const codeOf = (promise) => promise.then(() => null, (error) => error.code ?? error.message);

/** Operator-updates op papier: elke stap slaagt meteen, met een verzonnen txid. */
const paperTxids = new Map();
const paperGateway = {
  async prepareIdentityUpdate({ operationKey }) { paperTxids.set(operationKey, randomBytes(32).toString('hex')); return { created: true, entry: { state: 'signed', txid: paperTxids.get(operationKey) } }; },
  async submit({ operationKey }) { return { submitted: true, entry: { state: 'submitted', txid: paperTxids.get(operationKey) } }; },
  async reconcile({ operationKey }) { return { confirmed: true, entry: { state: 'confirmed', txid: paperTxids.get(operationKey) } }; },
};
const KEYS = { commitment: 'i5m7tdxizT2PWqLakjjdwsnMAoUqFQXEj7', results: 'iEuNeBozij6ZkEYeDaz7w5BCYAU5r714cA', reveal: 'iCbAUhPCoibgTsmRe8WbJGJTDFmk7mQQuj' };

const services = createRuntimeServices({ runtime: config.runtime });
if (!services.attemptSignatureService) throw new Error('De service-sleutel ontbreekt in .env (ARCADE_SERVICE_ID en ARCADE_SERVICE_WIF)');
const { repository } = services;
const server = makeArcadeApp(services).listen(PORT, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });

const wallet = new TestWallet({ rpc, identityId: TEST_OPERATOR.iAddress, serviceId: REAL_OPERATOR.iAddress });
const player = new TestPlayer({ origin: ORIGIN, wallet });
const started = Date.now();

/** De inhoud die de wallet in de ID zou zetten, uit de getekende (niet uitgezonden) transactie gelezen. */
async function recordInTransaction(transaction, ivk) {
  const multimap = transaction.vout.map((o) => o.scriptPubKey?.identityprimary?.contentmultimap).find(Boolean) ?? {};
  const values = Object.values(multimap).flat();
  expect(values.length === 1, `expected one value in the identity, found ${values.length}`);
  const record = await readMobileRecord({ value: values[0], updateTxid: transaction.txid, getTransaction: async () => transaction, ...(ivk ? { ivk } : {}) });
  return { text: Buffer.from(record.bytes).toString('utf8'), ivkPublished: record.ivkPublished };
}
const confirmOnPaper = (attemptId, kind, txid) => repository.markPlayerPublicationPublished({ attemptId, kind, publishedTxid: txid, publishedHeight: 1, now: Date.now() });

try {
  const rounds = [];
  await step('testrondes klaarzetten (op papier)', async () => {
    for (const game of dailyGames()) {
      const schedule = testRoundSchedule({ minutes: 30, game });
      const coordinator = new RoundCoordinator({ repository, gateway: paperGateway, commitmentVdxfKey: KEYS.commitment });
      const hiddenDefinition = createDailyHiddenDefinition({ schedule, game });
      const prepared = await coordinator.prepare({ hiddenDefinition, withEncryptionAddress: withEncryptionAddressFor({ game, testMode: false }) });
      await coordinator.reconcile({ recordId: prepared.recordId, operationKey: prepared.operationKey });
      rounds.push({ gameId: game.gameId, recordId: prepared.recordId, definition: hiddenDefinition, closesAtMs: schedule.closesAtMs });
    }
    return rounds.map((r) => r.recordId).join(', ');
  });

  await step('inloggen met de nagebootste wallet', async () => {
    const { principal, otherBrowser } = await player.login();
    expect(principal?.iAddress === TEST_OPERATOR.iAddress, 'logged in as another identity');
    expect(otherBrowser === 'LOGIN_OTHER_BROWSER', 'another browser could fetch the session');
    return principal.friendlyName;
  });

  await step('bewaar automatisch (V1): zonder privé-adres op de ID geen koppel-QR', async () => {
    // De testspeler heeft geen z-adres; de dienst leest dat op de echte daemon en weigert vóór er iets getekend wordt.
    expect(await codeOf(player.api('/api/v1/storage/pairings', { method: 'POST', body: { visibility: 'private' } })) === 'NO_PRIVATE_ADDRESS', 'expected NO_PRIVATE_ADDRESS');
    expect((await player.api('/api/v1/storage/current')).pairing === null, 'the test player is linked');
    return 'NO_PRIVATE_ADDRESS';
  });

  for (const round of rounds) {
    const { gameId } = round;
    await step(`${gameId}: ronde uitspelen`, async () => {
      const current = await player.currentRound(gameId);
      expect(current.roundId === round.recordId, 'the app shows another round');
      Object.assign(round, await player.play(gameId, current));
      expect(round.solved, 'not solved');
      return `opgelost in ${round.moves.length}`;
    });
    await step(`${gameId}: handtekening met een andere ID wordt geweigerd`, async () => {
      const { delivered, after } = await player.sign(round.attemptId, { signAs: REAL_OPERATOR.iAddress });
      expect(delivered.error === 'SIGNER_MISMATCH' && after.status === 'pending', `${delivered.error} / ${after.status}`);
    });
    await step(`${gameId}: poging tekenen`, async () => {
      const { delivered, after, approved } = await player.sign(round.attemptId);
      expect(!delivered.error && after.status === 'signed', `${delivered.error} / ${after.status}`);
      const again = await wallet.deliver(approved);
      expect(!again.error, 'the same response twice should be harmless');
    });
  }

  // Van achter naar voren, zodat de eerste ronde hieronder nog een onbevestigde update heeft.
  const [sealedRound] = rounds;
  for (const round of [...rounds].reverse()) await step(`${round.gameId}: zetten verzegelen`, async () => {
    const { delivered, after, approved } = await player.publish(round.attemptId, 'bundle');
    expect(!delivered.error && after.status === 'receipt', `${delivered.error} / ${after.status}`);
    expect(after.receiptTxid === approved.txid, 'the server stored another transaction');
    const { ivk } = roundKeyFromSalt(round.definition.salt);
    const record = await recordInTransaction(approved.transaction, ivk);
    expect(!record.ivkPublished, 'the viewing key is in the identity');
    expect(JSON.stringify(parseActionBundle(record.text).actions) === JSON.stringify(round.moves), 'the sealed moves differ');
    expect(await codeOf(recordInTransaction(approved.transaction, roundKeyFromSalt('00'.repeat(32)).ivk)) !== null, 'another key opens the bundle');
    const raw = JSON.stringify(approved.transaction);
    expect(!raw.includes(Buffer.from(record.text).toString('hex')) && !round.moves.some((move) => raw.includes(move)), 'the moves are readable in the transaction');
    if (round !== sealedRound) confirmOnPaper(round.attemptId, 'bundle', approved.txid);
    return 'alleen leesbaar met de sleutel van de ronde';
  });
  await step('tweede update vóór bevestiging wordt tegengehouden', async () => {
    for (const round of rounds) {
      repository.finalizeRoundResults({ roundRecordId: round.recordId, now: round.closesAtMs });
      const results = new ResultCoordinator({ repository, gateway: paperGateway, resultsVdxfKey: KEYS.results });
      const { operationKey } = await results.prepare({ roundRecordId: round.recordId });
      await results.reconcile({ roundRecordId: round.recordId, operationKey });
    }
    expect(await codeOf(player.publish(sealedRound.attemptId, 'result')) === 'PREVIOUS_UPDATE_UNCONFIRMED', 'expected PREVIOUS_UPDATE_UNCONFIRMED');
    confirmOnPaper(sealedRound.attemptId, 'bundle', repository.getPlayerPublication(sealedRound.attemptId, 'bundle').receiptTxid);
  });

  for (const round of rounds) {
    await step(`${round.gameId}: attestatie door Arcade@`, async () => {
      const made = await createRoundAttestations({ repository, signer: services.playerPublicationService.verus, roundRecordId: round.recordId, now: round.closesAtMs });
      expect(made.created.length === 1 && made.created[0].streak === 1, JSON.stringify(made));
      const { link } = await player.api(`/api/v1/attestations/${encodeURIComponent(round.recordId)}/disclosure?fields=streak`);
      const checked = await player.api('/api/v1/attestations/verify', { method: 'POST', body: { link } });
      expect(checked.signature?.valid ?? checked.valid, 'the shared link does not verify');
    });
    for (const kind of ['result', 'attestation']) {
      await step(`${round.gameId}: ${kind === 'result' ? 'resultaat' : 'attestatie'} in de ID van de speler`, async () => {
        const { delivered, after, approved } = await player.publish(round.attemptId, kind);
        expect(!delivered.error && after.status === 'receipt', `${delivered.error} / ${after.status}`);
        const record = await recordInTransaction(approved.transaction);
        expect(record.ivkPublished, 'this record should be publicly readable');
        expect(record.text === repository.getPlayerPublication(round.attemptId, kind).recordJson, 'the transaction holds another record');
        confirmOnPaper(round.attemptId, kind, approved.txid);
        return `${Buffer.byteLength(record.text)} bytes`;
      });
    }
    await step(`${round.gameId}: onthullen; daarna kan verzegelen niet meer`, async () => {
      const reveal = new RevealCoordinator({ repository, gateway: paperGateway, revealVdxfKey: KEYS.reveal, clock: () => round.closesAtMs });
      const { operationKey } = await reveal.prepare({ roundRecordId: round.recordId });
      await reveal.reconcile({ roundRecordId: round.recordId, operationKey });
      const listed = await player.api(`/api/v1/rounds/${encodeURIComponent(round.recordId)}/results`);
      expect(JSON.stringify(listed).includes(TEST_OPERATOR.iAddress), 'the player is missing from the results');
      const late = await codeOf(player.publish(round.attemptId, 'bundle'));
      expect(late === 'ROUND_ALREADY_REVEALED', `late seal: ${late}`);
    });
  }

  // Fase 9-B: een nieuwe speler zonder ID vraagt een naam aan. Er wordt niets geregistreerd.
  const verus = services.provisioningService.verus;
  // Wie nog geen ID heeft, kan niet inloggen: de site vraagt dit zonder sessie.
  const anonymous = async (path, init) => {
    const response = await fetch(`${ORIGIN}${path}`, init ? { ...init, headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) } : undefined);
    const json = await response.json();
    expect(response.ok, `${path}: HTTP ${response.status} ${JSON.stringify(json)}`);
    return json;
  };
  const newPlayer = { name: `e2e-${randomBytes(4).toString('hex')}`, key: throwawayKey() };
  await step('kies je naam: QR zoals Verus Mobile hem leest', async () => {
    const made = await anonymous('/api/v1/provisioning/requests', { method: 'POST', body: { recovery: 'arcade' } });
    const qr = readProvisioningQr(made.walletUri);
    expect(qr.signerId === REAL_OPERATOR.iAddress && qr.challengeId === made.requestId, 'the QR is not from Arcade@ or has another ID');
    expect(qr.webhookUrl === `${ORIGIN}/api/v1/provisioning/webhook`, `webhook ${qr.webhookUrl}`);
    expect(qr.systemId === TESTNET_SYSTEM_ID && qr.parentId === TESTNET_SYSTEM_ID, 'not for native VRSCTEST names');
    expect(qr.noLogin, 'the QR should not ask for a login answer');
    const height = nativeHeight(qr.request.signature.signatureAsVch);
    const { historical } = await verus.loadIdentity({ identityId: qr.signerId, signingHeight: height });
    expect(await verus.client.verifyGenericRequest(qr.request, historical, TESTNET_SYSTEM_ID, await verus.blockTime(height)), 'the QR signature does not verify');
    Object.assign(newPlayer, { qr, requestId: made.requestId });
    return `${made.walletUri.length} tekens`;
  });
  await step('kies je naam: aanvraag aangenomen, antwoord getekend door Arcade@', async () => {
    const sent = await submitNameLikeMobile({ qr: newPlayer.qr, name: newPlayer.name, key: newPlayer.key });
    expect(sent.status === 200, `HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
    const reply = await checkReplyLikeMobile({ client: verus.client, qr: newPlayer.qr, name: newPlayer.name, json: sent.json });
    expect(reply.state === 'pending' && reply.identityAddress === P.toIAddress(`${newPlayer.name}.VRSCTEST@`), JSON.stringify(reply));
    const view = await anonymous(`/api/v1/provisioning/requests/${newPlayer.requestId}`);
    expect(view.status === 'requested' && view.recovery === 'arcade' && view.primaryAddress === newPlayer.key.address, JSON.stringify(view));
    expect(view.fullyQualifiedName === `${newPlayer.name}.VRSCTEST@` && view.walletUri === null, 'the site shows something else');
    Object.assign(newPlayer, { infoUri: reply.infoUri });
    return view.fullyQualifiedName;
  });
  await step('kies je naam: zelfde aanvraag nog eens en de info-URI geven dezelfde stand', async () => {
    const again = await submitNameLikeMobile({ qr: newPlayer.qr, name: newPlayer.name, key: newPlayer.key });
    expect((await checkReplyLikeMobile({ client: verus.client, qr: newPlayer.qr, name: newPlayer.name, json: again.json })).state === 'pending', 'second answer differs');
    const info = await (await fetch(newPlayer.infoUri)).json();
    expect((await checkReplyLikeMobile({ client: verus.client, qr: newPlayer.qr, name: newPlayer.name, json: info })).state === 'pending', 'info URI differs');
    const otherName = await submitNameLikeMobile({ qr: newPlayer.qr, name: `${newPlayer.name}x`, key: newPlayer.key });
    const refused = await checkReplyLikeMobile({ client: verus.client, qr: newPlayer.qr, name: `${newPlayer.name}x`, json: otherName.json });
    expect(refused.state === 'failed' && /already used/.test(refused.errorDesc), JSON.stringify(refused));
  });
  await step('kies je naam: bezette of foute naam geweigerd met de reden; QR blijft bruikbaar', async () => {
    const made = await anonymous('/api/v1/provisioning/requests', { method: 'POST', body: { recovery: 'self' } });
    const qr = readProvisioningQr(made.walletUri);
    const key = throwawayKey();
    for (const [name, reason] of [['mrrager', /already taken/], ['Hoofdletter', /lowercase/], [newPlayer.name, /already asked for this name/]]) {
      const sent = await submitNameLikeMobile({ qr, name, key });
      const reply = await checkReplyLikeMobile({ client: verus.client, qr, name, json: sent.json });
      expect(reply.state === 'failed' && reason.test(reply.errorDesc ?? ''), `${name}: ${JSON.stringify(reply)}`);
    }
    const sameWallet = await submitNameLikeMobile({ qr, name: `${newPlayer.name}y`, key: newPlayer.key });
    expect(/already asked for a name/.test((await checkReplyLikeMobile({ client: verus.client, qr, name: `${newPlayer.name}y`, json: sameWallet.json })).errorDesc ?? ''), 'one wallet got two names');
    const tampered = await fetch(qr.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...(await submitNameLikeMobile({ qr, name: 'goed', key, fetchImpl: async () => ({ status: 0, json: async () => ({}) }) })).submitted, signing_address: throwawayKey().address }) });
    expect(tampered.status === 400, `forged signature got HTTP ${tampered.status}`);
    const view = await anonymous(`/api/v1/provisioning/requests/${made.requestId}`);
    expect(view.status === 'open' && view.recovery === 'self', JSON.stringify(view));
  });
} finally {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  services.close();
  fs.rmSync(workdir, { recursive: true, force: true });
}
const summary = { operation: 'e2e-local', ok: !failed, steps: steps.length, failed: steps.filter((s) => !s.ok).length, seconds: Math.round((Date.now() - started) / 100) / 10 };
console.log(asJson ? JSON.stringify({ ...summary, details: steps }, null, 2) : `\n${failed ? 'NIET IN ORDE' : 'Alles in orde'}: ${summary.steps - summary.failed} van ${summary.steps} stappen, ${summary.seconds} s. Niets uitgezonden.`);
process.exit(failed ? 1 : 0);
