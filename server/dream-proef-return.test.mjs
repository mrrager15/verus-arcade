import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { after, test } from 'node:test';

import express from 'express';

import {
  DREAM_PROEF_DONE_PATH,
  DREAM_PROEF_RETURN_PATH,
  INBOX_FILE_PATTERN,
  MAX_INBOX_FILES,
  createDreamProefRouter,
  dreamProefReturnPage,
  storeDreamProefResponse,
} from './dream-proef-return.mjs';
import { GENERIC_RESPONSE_QUERY_KEY } from './verus/requests.mjs';

const NOW = Date.parse('2026-12-22T14:00:00Z');
const BYTES = Buffer.from('versleuteld antwoord van de wallet');
const ENCODED = BYTES.toString('base64url');

const made = [];
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

function tempDir({ expiresAt = '2026-12-23T14:00:00.000Z' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-proef-return-'));
  made.push(dir);
  if (expiresAt !== null) fs.writeFileSync(path.join(dir, 'pairing-request.json'), JSON.stringify({ requestId: 'iX', expiresAt }));
  return dir;
}
const inbox = (dir) => (fs.existsSync(path.join(dir, 'inbox')) ? fs.readdirSync(path.join(dir, 'inbox')) : []);
// Zoals Mobile het aflevert: de query van de QR blijft staan, het antwoord komt erbij.
const query = (encoded = ENCODED) => new URLSearchParams([['kind', 'proef'], [GENERIC_RESPONSE_QUERY_KEY, encoded]]);

test('dream-proef: bewaart het antwoord ongelezen, één keer per antwoord', () => {
  const dir = tempDir();
  const first = storeDreamProefResponse({ dataDir: dir, query: query(), nowMs: NOW });
  assert.equal(first.stored, true);
  assert.match(first.file, INBOX_FILE_PATTERN);
  assert.match(first.file, /^20261222T140000Z-/);
  assert.equal(fs.readFileSync(path.join(dir, 'inbox', first.file), 'utf8'), `${ENCODED}\n`);
  const again = storeDreamProefResponse({ dataDir: dir, query: query(), nowMs: NOW + 1000 });
  assert.deepEqual(again, { file: first.file, stored: false });
  const other = storeDreamProefResponse({ dataDir: dir, query: query(Buffer.from('ander antwoord').toString('base64url')), nowMs: NOW + 2000 });
  assert.equal(other.stored, true);
  assert.equal(inbox(dir).length, 2);
});

test('dream-proef: weigert zonder open koppelverzoek, na het verlopen en bij een fout antwoord', () => {
  const none = tempDir({ expiresAt: null });
  assert.throws(() => storeDreamProefResponse({ dataDir: none, query: query(), nowMs: NOW }), { code: 'NO_PAIRING_OPEN' });
  const noExpiry = tempDir();
  fs.writeFileSync(path.join(noExpiry, 'pairing-request.json'), JSON.stringify({ requestId: 'iX' }));
  assert.throws(() => storeDreamProefResponse({ dataDir: noExpiry, query: query(), nowMs: NOW }), { code: 'NO_PAIRING_OPEN' });
  const expired = tempDir({ expiresAt: '2026-12-22T13:59:59.000Z' });
  assert.throws(() => storeDreamProefResponse({ dataDir: expired, query: query(), nowMs: NOW }), { code: 'PAIRING_EXPIRED' });
  const open = tempDir();
  assert.throws(() => storeDreamProefResponse({ dataDir: open, query: new URLSearchParams('kind=proef'), nowMs: NOW }), { code: 'INVALID_CALLBACK' });
  assert.throws(() => storeDreamProefResponse({ dataDir: open, query: query('a+b'), nowMs: NOW }), { code: 'INVALID_CALLBACK' });
  assert.throws(() => storeDreamProefResponse({ dataDir: open, query: query('AR'), nowMs: NOW }), { code: 'INVALID_CALLBACK' });
  const twice = new URLSearchParams([[GENERIC_RESPONSE_QUERY_KEY, ENCODED], [GENERIC_RESPONSE_QUERY_KEY, ENCODED]]);
  assert.throws(() => storeDreamProefResponse({ dataDir: open, query: twice, nowMs: NOW }), { code: 'INVALID_CALLBACK' });
  const big = Buffer.alloc(64 * 1024 + 1, 7).toString('base64url');
  assert.throws(() => storeDreamProefResponse({ dataDir: open, query: query(big), nowMs: NOW }), { code: 'INVALID_CALLBACK' });
  for (const dir of [none, noExpiry, expired, open]) assert.deepEqual(inbox(dir), []);
});

test('dream-proef: hooguit MAX_INBOX_FILES antwoorden', () => {
  const dir = tempDir();
  for (let i = 0; i < MAX_INBOX_FILES; i += 1) {
    storeDreamProefResponse({ dataDir: dir, query: query(Buffer.from(`antwoord ${i}`).toString('base64url')), nowMs: NOW + i });
  }
  assert.throws(() => storeDreamProefResponse({ dataDir: dir, query: query(), nowMs: NOW }), { code: 'INBOX_FULL' });
  assert.equal(inbox(dir).length, MAX_INBOX_FILES);
});

test('dream-proef: route bewaart en landt op de pagina; fouten geven alleen een code', async () => {
  const dir = tempDir();
  const app = express();
  app.use(createDreamProefRouter({ dataDir: dir, now: () => NOW }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await fetch(`${base}${DREAM_PROEF_RETURN_PATH}?kind=proef&${GENERIC_RESPONSE_QUERY_KEY}=${ENCODED}`, { redirect: 'manual' });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), `${DREAM_PROEF_DONE_PATH}?ok=1`);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(inbox(dir).length, 1);

    const bad = await fetch(`${base}${DREAM_PROEF_RETURN_PATH}?kind=proef`, { redirect: 'manual' });
    assert.equal(bad.headers.get('location'), `${DREAM_PROEF_DONE_PATH}?returnError=INVALID_CALLBACK`);
    assert.equal(inbox(dir).length, 1);

    const page = await fetch(`${base}${DREAM_PROEF_DONE_PATH}?ok=1`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Koppeling ontvangen/);
    const failed = await (await fetch(`${base}${DREAM_PROEF_DONE_PATH}?returnError=%3Cscript%3E`)).text();
    assert.match(failed, /niet bewaard \(code &lt;script&gt;\)/);
    assert.doesNotMatch(failed, /<script>/);
  } finally {
    server.close();
  }
});

test('dream-proef: landingspagina toont geen details', () => {
  assert.match(dreamProefReturnPage({ ok: true }), /✓/);
  assert.match(dreamProefReturnPage({ ok: false, error: 'PAIRING_EXPIRED' }), /code PAIRING_EXPIRED/);
});
