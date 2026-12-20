/**
 * Automatische testspeler: speelt via dezelfde API als de app en "scant" elk verzoek
 * met de nagebootste wallet (test-wallet.mjs). Gebruikt alleen wat een gewone speler
 * ook ziet: het openbare deel van de puzzel en de feedback op zijn zetten.
 *
 * Alleen bouwstenen; de volledige proef staat in e2e-local.mjs.
 */
import { randomUUID } from 'node:crypto';

import { ANSWERS } from '../../shared/games/word-grid/1.0.0/answers.mjs';
import { evaluateGuess } from '../../shared/games/word-grid/1.0.0/rules.mjs';

/**
 * Een berekening die het doel haalt, met zo weinig mogelijk getallen; null als het niet kan.
 * @param {{ numbers: number[], target: number }} puzzle
 */
export function solveNumberTarget({ numbers, target }) {
  let best = null;
  const seen = new Set();
  const search = (items) => {
    for (const item of items) if (item.value === target && item.used > 0 && (!best || item.used < best.used)) best = item;
    if (best?.used === 2 || items.length < 2) return;
    const key = items.map((i) => `${i.value}:${i.used}`).sort().join(',');
    if (seen.has(key)) return;
    seen.add(key);
    for (let i = 0; i < items.length; i++) {
      for (let j = 0; j < items.length; j++) {
        if (i === j) continue;
        const [a, b] = [items[i], items[j]];
        const rest = items.filter((_, k) => k !== i && k !== j);
        const add = (value, op) => search([...rest, { value, used: a.used + b.used, expr: `(${a.expr}${op}${b.expr})` }]);
        if (i < j) { add(a.value + b.value, '+'); if (a.value !== 1 && b.value !== 1) add(a.value * b.value, '*'); }
        if (a.value > b.value) add(a.value - b.value, '-');
        if (b.value !== 1 && a.value % b.value === 0) add(a.value / b.value, '/');
      }
    }
  };
  // Van weinig naar veel getallen: de kortste oplossing eerst, en zo blijft het zoeken kort.
  for (let size = 1; size <= numbers.length && !best; size++) {
    for (const subset of subsets(numbers, size)) {
      seen.clear();
      search(subset.map((value) => ({ value, used: 1, expr: String(value) })));
      if (best) break;
    }
  }
  return best ? best.expr.replace(/^\((.*)\)$/, (whole, inner) => (balanced(inner) ? inner : whole)) : null;
}

function* subsets(list, size, start = 0, picked = []) {
  if (picked.length === size) { yield picked; return; }
  for (let i = start; i < list.length; i++) yield* subsets(list, size, i + 1, [...picked, list[i]]);
}

function balanced(text) {
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth++;
    if (char === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

/** Het eerstvolgende woord dat past bij alle feedback tot nu toe. */
export function nextWord(history, answers = ANSWERS) {
  return answers.find((word) => history.every(({ guess, pattern }) => evaluateGuess(guess, word).join('') === pattern.join(''))) ?? null;
}

export class ArcadeApiError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(`${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

export class TestPlayer {
  #token = null;

  /** @param {{ origin: string, wallet: import('./test-wallet.mjs').TestWallet, fetchImpl?: typeof fetch }} options */
  constructor({ origin, wallet, fetchImpl = fetch }) {
    this.origin = origin.replace(/\/$/, '');
    this.wallet = wallet;
    this.fetch = fetchImpl;
  }

  async api(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await this.fetch(`${this.origin}${path}`, {
      method,
      headers: {
        ...(this.#token ? { authorization: `Bearer ${this.#token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = json.error;
      throw new ArcadeApiError(response.status, json.code ?? error?.code ?? 'ERROR', error?.message ?? String(error ?? response.statusText));
    }
    return json;
  }

  /** Inloggen zoals de app: QR tonen, scannen, het resultaat ophalen met het geheim van deze browser. */
  async login() {
    const challenge = await this.api('/verus/login', { method: 'POST', body: { chain: 'vrsctest' } });
    const approved = await this.wallet.approve(challenge.deepLinkRedirect ?? challenge.deepLinkPost);
    const delivered = await this.wallet.deliver(approved, this.fetch);
    if (delivered.error) throw new ArcadeApiError(delivered.status, delivered.error, 'The login response was not accepted');
    const path = `/verus/result/${challenge.challengeId}`;
    const otherBrowser = await this.api(path).then(() => null, (error) => error);
    const result = await this.api(path, { headers: { 'x-login-secret': challenge.loginSecret } });
    this.#token = result.data?.sessionToken ?? null;
    const { principal } = await this.api('/api/v1/me');
    return { principal, otherBrowser: otherBrowser?.code ?? null };
  }

  currentRound(gameId) {
    return this.api(`/api/v1/games/${gameId}/rounds/current`).then(({ round }) => round);
  }

  /** Reserveert een poging en speelt ze uit. */
  async play(gameId, round) {
    const { attempt } = await this.api(`/api/v1/rounds/${encodeURIComponent(round.roundId)}/attempts`, { method: 'POST', body: {} });
    const history = [];
    let result = null;
    for (let sequence = 1; !result?.terminal; sequence++) {
      const value = gameId === 'number-target' ? solveNumberTarget(round.puzzle) : nextWord(history);
      if (!value) throw new Error(`The test player found no move for ${gameId}`);
      ({ result } = await this.api(`/api/v1/attempts/${attempt.id}/actions`, {
        method: 'POST',
        body: {
          type: gameId === 'word-grid' ? 'guess' : 'action', actionId: randomUUID(), sequence,
          gameVersion: round.gameVersion, payload: gameId === 'word-grid' ? { word: value } : { value },
        },
      }));
      history.push({ guess: value, pattern: result.pattern ?? [] });
    }
    return { attemptId: attempt.id, solved: result.solved, moves: history.map((h) => h.guess) };
  }

  /** Eén wallet-verzoek doorlopen: aanvragen, scannen, terugsturen, status lezen. */
  async #walletStep(path, read, options) {
    const requested = read(await this.api(path, { method: 'POST', body: {} }));
    const approved = await this.wallet.approve(requested.walletUri, options);
    const delivered = await this.wallet.deliver(approved, this.fetch);
    return { requested, approved, delivered, after: read(await this.api(path)) };
  }

  sign(attemptId, options) {
    return this.#walletStep(`/api/v1/attempts/${attemptId}/sign-request`, (body) => body.signature, options);
  }

  publish(attemptId, kind, options) {
    return this.#walletStep(`/api/v1/attempts/${attemptId}/publish-request?kind=${kind}`, (body) => body.publication, options);
  }
}
