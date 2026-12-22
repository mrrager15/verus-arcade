#!/usr/bin/env node
/**
 * DeFi-leescontrole: staat DeFi (omwisselen, nieuwe munten, baskets) open op VRSCTEST en op VRSC?
 *
 *   node scripts/agent/defi-check.mjs [--chain vrsctest|vrsc|beide] [--json]
 *                                     [--testnet-url https://…] [--mainnet-url https://…]
 *                                     [--basket <naam>]…
 *
 * Alleen lezen, via de publieke RPC (geen .env, geen eigen daemon, nooit iets schrijven).
 * Mainnet wordt alleen gelezen: het project doet daar niets.
 *
 * Twee metingen per keten:
 *  1. De schakelaar. De node leest de "upgradedata" uit de hele geschiedenis van de oracle-ID
 *     (`VRSCTEST@` vanaf blok 0, `VRSC@` vanaf blok 3.210.000), zonder de waarden die de oracle
 *     later wiste, en houdt per upgrade de laatste geldige waarde. DeFi is gepauzeerd zolang er
 *     een geldige `disabledefi`-waarde in die optelsom staat: de hoogte in de waarde telt daar
 *     niet voor. Zo doen we het hier ook. `getidentity` alleen volstaat niet: die toont alleen
 *     de laatste update. Broncode v1.3.0-3: pbaas.cpp CheckOracleUpgrades (L7686–7762),
 *     `activeUpgradesByKey.count(DisableDeFiKey())` (o.a. pbaas.cpp L492, L1558, L5826),
 *     identity.cpp GetAggregatedIdentityMultimap (wissen), pbaas.h CUpgradeDescriptor,
 *     crosschainrpc.cpp L56 (PBAAS_LASTKNOWNCLEARORACLE_HEIGHT).
 *  2. De praktijk. Veranderde de voorraad of reserve van een bekende basket de laatste dag?
 *     Beweging bewijst dat omwisselen lukt; geen beweging bewijst niets.
 *
 * Uitkomst per keten: `open`, `dicht` of `onzeker` (schakelaar en baskets spreken elkaar
 * tegen, of lezen lukte niet). Exitcode 0 als elke keten `open` of `dicht` is, anders 1.
 */
import { pathToFileURL } from 'node:url';

/** @typedef {'vrsctest'|'vrsc'} ChainKey */
/**
 * @typedef {{ label: string, url: string, oracle: string, upgradeKey: string, startHeight: number,
 *   chainId: string, baskets: string[] }} ChainConfig
 */

/** @type {Record<ChainKey, ChainConfig>} */
export const CHAINS = {
  vrsctest: {
    label: 'VRSCTEST',
    url: 'https://api.verustest.net',
    oracle: 'VRSCTEST@',
    // UpgradeDataKey(chain-ID): "vrsc::system.upgradedata" gecombineerd met de chain-ID (gemeten 22 dec 2026).
    upgradeKey: 'iH51dFy7vF3LTRuVQvCTVu6QSbYfhTjek8',
    startHeight: 0,
    chainId: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq',
    baskets: ['vlotto'],
  },
  vrsc: {
    label: 'VRSC (mainnet)',
    url: 'https://api.verus.services',
    oracle: 'VRSC@',
    upgradeKey: 'iSJ38vYX7qoCtotc9wBHb1vZdR3oTgoHCX',
    startHeight: 3_210_000,
    chainId: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV',
    baskets: ['Pure', 'Switch', 'Kaiju', 'Bridge.vETH'],
  },
};

/** Daemonversie waarvoor de regels hierboven nagelezen zijn. */
export const CHECKED_DAEMON_VERSION = '1.3.0-3';

/** Namen van de upgrades in de oracle (pbaas.h). Hun ID is op beide ketens gelijk. */
export const UPGRADE_NAMES = [
  'disabledefi',
  'disablepbaascrosschain',
  'disablegatewaycrosschain',
  'magicnumberfix',
  'enableoptimizedethproof',
  'resetnotarizationmodulo',
  'forceidentityupgrade',
  'forceidentityunlock',
  'preconvertreservetransferprecheck',
  'importpreconvertreservetransferprecheck',
  'disableearnednotarizations',
  'bridgecleanupwindowclosed',
  'pbaasupgrade',
  'optionalpbaasupgrade',
  'pbaascrosschainproofupgrade',
];

/** Blokken terug voor de basket-meting (±1 dag bij 1 blok per minuut). */
export const BASKET_WINDOW = 1440;

// ---------------------------------------------------------------------------
// Ontleden (zuiver, zonder netwerk)
// ---------------------------------------------------------------------------

/** @param {string} hex */
function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) throw new Error('geen hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** @param {Uint8Array} bytes */
const bytesToHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * VARINT zoals in de daemon (serialize.h, ReadVarInt): 7 bits per byte, hoogste bit = "er volgt
 * meer", en bij elke voortzetting +1.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ value: number, next: number }}
 */
export function readVarInt(bytes, offset) {
  let value = 0;
  for (let i = offset; i < bytes.length; i++) {
    const b = bytes[i];
    value = value * 128 + (b & 0x7f);
    if (!Number.isSafeInteger(value) || value > 0xffffffff) throw new Error('VARINT te groot');
    if (b & 0x80) value += 1;
    else return { value, next: i + 1 };
  }
  throw new Error('VARINT afgebroken');
}

/**
 * Versie zoals de daemon ze inpakt (ParseVersion/VersionString): één byte per deel.
 * @param {number} version
 */
export function versionString(version) {
  const parts = [version >>> 24, (version >>> 16) & 0xff, (version >>> 8) & 0xff];
  const build = version & 0xff;
  return `v${parts.join('.')}${build ? `-${build}` : ''}`;
}

/**
 * @typedef {{ hex: string, version: number, minDaemonVersion: number, upgradeId: string,
 *   blockHeight: number, targetTime: number, valid: boolean }} UpgradeDescriptor
 */

/**
 * Eén waarde uit de oracle ontleden (CUpgradeDescriptor). `upgradeId` staat in de volgorde
 * van `getvdxfid … hash160result` (de bytes in de waarde zijn omgekeerd).
 * @param {string} hex
 * @returns {UpgradeDescriptor | null} null als het geen descriptor is
 */
export function parseUpgradeDescriptor(hex) {
  try {
    const bytes = hexToBytes(hex);
    let p = 0;
    const version = readVarInt(bytes, p); p = version.next;
    const minDaemon = readVarInt(bytes, p); p = minDaemon.next;
    if (p + 20 > bytes.length) return null;
    const upgradeId = bytesToHex(bytes.slice(p, p + 20).reverse()); p += 20;
    const height = readVarInt(bytes, p); p = height.next;
    const time = readVarInt(bytes, p); p = time.next;
    const valid = version.value === 1 && !/^0+$/.test(upgradeId) && (height.value > 0 || time.value > 0);
    return {
      hex, version: version.value, minDaemonVersion: minDaemon.value, upgradeId,
      blockHeight: height.value, targetTime: time.value, valid,
    };
  } catch {
    return null;
  }
}

/**
 * Zoals de node: in volgorde van de chain, per upgrade de laatste geldige waarde.
 * Ongeldige waarden (bijvoorbeeld hoogte 0 én tijd 0) slaat de node over: ze wissen niets.
 * @param {string[]} hexValues
 * @returns {Map<string, UpgradeDescriptor>}
 */
export function aggregateUpgrades(hexValues) {
  /** @type {Map<string, UpgradeDescriptor>} */
  const active = new Map();
  for (const hex of hexValues) {
    const d = parseUpgradeDescriptor(hex);
    if (d?.valid) active.set(d.upgradeId, d);
  }
  return active;
}

/**
 * IsUpgradeActive: actief vanaf de hoogte, of vanaf de doeltijd.
 * @param {UpgradeDescriptor} d
 * @param {number} height
 * @param {number} timeSeconds
 */
export function isUpgradeActive(d, height, timeSeconds) {
  return (d.blockHeight > 0 && height >= d.blockHeight) || (d.targetTime > 0 && timeSeconds >= d.targetTime);
}

/**
 * Wat zegt de schakelaar? De node kijkt alleen of er een geldige `disabledefi`-waarde in de
 * optelsom staat (`activeUpgradesByKey.count`), niet naar de hoogte erin: die hoogte gebruikt
 * hij alleen om een te oude daemon te laten stoppen. Weer open gaat dus alleen als de oracle
 * de waarde wist, of met een nieuwe daemon die de oracle anders leest.
 * @param {Map<string, UpgradeDescriptor>} upgrades
 * @param {string} disableDeFiId hash160result van "vrsc::system.upgradedata.disabledefi"
 * @returns {{ state: 'open'|'dicht', descriptor: UpgradeDescriptor | null }}
 */
export function switchVerdict(upgrades, disableDeFiId) {
  const d = upgrades.get(disableDeFiId) ?? null;
  return { state: d ? 'dicht' : 'open', descriptor: d };
}

/**
 * Bewoog de basket? Vergelijkt voorraad en reserves tussen de gemeten staten.
 * @param {Array<{ height: number, currencystate?: { supply?: number,
 *   reservecurrencies?: Array<{ currencyid: string, reserves: number }> } }>} states
 */
export function basketMoved(states) {
  const keys = states
    .filter((s) => s.currencystate)
    .map((s) => JSON.stringify([
      s.currencystate?.supply,
      (s.currencystate?.reservecurrencies ?? []).map((r) => [r.currencyid, r.reserves]),
    ]));
  return new Set(keys).size > 1;
}

/**
 * Schakelaar en praktijk samen.
 * @param {'open'|'dicht'} switchState
 * @param {boolean | null} anyBasketMoved null als geen enkele basket te lezen was
 * @returns {{ verdict: 'open'|'dicht'|'onzeker', reason: string }}
 */
export function combine(switchState, anyBasketMoved) {
  if (switchState === 'dicht' && anyBasketMoved) {
    return { verdict: 'onzeker', reason: 'de schakelaar staat op dicht, maar een basket bewoog: misschien leest een nieuwere daemon de oracle anders' };
  }
  if (switchState === 'dicht') return { verdict: 'dicht', reason: 'disabledefi staat in de oracle' };
  if (anyBasketMoved) return { verdict: 'open', reason: 'geen disabledefi in de oracle, en een basket bewoog' };
  return { verdict: 'open', reason: 'geen disabledefi in de oracle; nog geen omwisseling gezien in de gemeten baskets' };
}

// ---------------------------------------------------------------------------
// Lezen (netwerk)
// ---------------------------------------------------------------------------

/**
 * @param {string} url
 * @param {string} method
 * @param {unknown[]} params
 * @returns {Promise<any>}
 */
async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'defi-check', method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => null);
  if (!body || body.error) throw new Error(`${method}: ${body?.error?.message ?? `HTTP ${res.status}`}`);
  return body.result;
}

/**
 * @param {ChainConfig} chain
 * @param {string[]} baskets
 */
export async function checkChain(chain, baskets) {
  const url = chain.url;
  const info = await rpc(url, 'getinfo', []);
  if (info.chainid !== chain.chainId) throw new Error(`verkeerde keten: ${info.name} op ${url}`);
  const tip = Number(info.blocks);
  const nowSeconds = Math.floor(Date.now() / 1000);

  // ID's van de upgrades (op beide ketens gelijk: namespace VRSC).
  const ids = await Promise.all(UPGRADE_NAMES.map(async (name) => {
    const r = await rpc(url, 'getvdxfid', [`vrsc::system.upgradedata.${name}`]);
    return { hash: String(r.hash160result), vdxfid: String(r.vdxfid), name };
  }));
  const nameById = new Map(ids.map((x) => [x.hash, x.name]));
  const disableDeFiId = ids.find((x) => x.name === 'disabledefi')?.hash;
  if (!disableDeFiId) throw new Error('ID van disabledefi niet gevonden');
  const optional = ids.find((x) => x.name === 'optionalpbaasupgrade');
  const optionalKeys = optional ? [optional.vdxfid, optional.hash, optional.hash.match(/../g)?.reverse().join('')] : [];

  /** @param {number} heightEnd 0 = tot de tip, -1 = met de mempool */
  const readOracle = async (heightEnd) => {
    const r = await rpc(url, 'getidentitycontent', [chain.oracle, chain.startHeight, heightEnd, false, 0, chain.upgradeKey]);
    const values = r?.identity?.contentmultimap?.[chain.upgradeKey] ?? [];
    const list = values.filter((/** @type {unknown} */ v) => typeof v === 'string');
    // De node voegt daarna de waarde onder "optionalpbaasupgrade" uit de huidige contentmap toe.
    const contentmap = r?.identity?.contentmap ?? {};
    for (const [key, value] of Object.entries(contentmap)) {
      if (optionalKeys.includes(key) && typeof value === 'string') list.push(value);
    }
    return { list, lastUpdate: Number(r?.blockheight) || null };
  };
  const confirmed = await readOracle(0);
  const withMempool = await readOracle(-1);

  const upgrades = aggregateUpgrades(confirmed.list);
  const sw = switchVerdict(upgrades, disableDeFiId);
  const swMempool = switchVerdict(aggregateUpgrades(withMempool.list), disableDeFiId);

  // Datum van de aangekondigde hoogte in de waarde (alleen als die al voorbij is).
  let activatedAt = null;
  if (sw.descriptor && sw.descriptor.blockHeight > 0 && sw.descriptor.blockHeight <= tip) {
    try {
      const hash = await rpc(url, 'getblockhash', [sw.descriptor.blockHeight]);
      const header = await rpc(url, 'getblockheader', [hash]);
      activatedAt = new Date(Number(header.time) * 1000).toISOString();
    } catch { /* datum is bijzaak */ }
  }

  const from = Math.max(0, tip - BASKET_WINDOW);
  const basketResults = await Promise.all(baskets.map(async (name) => {
    try {
      const states = await rpc(url, 'getcurrencystate', [name, `${from},${tip},${BASKET_WINDOW / 2}`]);
      const last = states.at(-1)?.currencystate;
      return { name, moved: basketMoved(states), supply: last?.supply ?? null, error: null };
    } catch (e) {
      return { name, moved: null, supply: null, error: e instanceof Error ? e.message : String(e) };
    }
  }));
  const readable = basketResults.filter((b) => b.moved !== null);
  const anyMoved = readable.length ? readable.some((b) => b.moved) : null;
  const { verdict, reason } = combine(sw.state, anyMoved);

  return {
    chain: chain.label,
    url,
    daemon: String(info.VRSCversion ?? ''),
    tip,
    verdict,
    reason,
    switch: {
      state: sw.state,
      announcedHeight: sw.descriptor?.blockHeight || null,
      announcedDate: activatedAt,
      descriptor: sw.descriptor?.hex ?? null,
      minDaemonVersion: sw.descriptor ? versionString(sw.descriptor.minDaemonVersion) : null,
      oracleLastUpdate: confirmed.lastUpdate,
      mempoolChangesIt: swMempool.state !== sw.state,
    },
    upgrades: [...upgrades.values()].map((d) => ({
      name: nameById.get(d.upgradeId) ?? d.upgradeId,
      height: d.blockHeight || null,
      targetTime: d.targetTime || null,
      active: isUpgradeActive(d, tip + 1, nowSeconds),
    })),
    baskets: { window: [from, tip], results: basketResults },
    warnings: info.VRSCversion && info.VRSCversion !== CHECKED_DAEMON_VERSION
      ? [`deze node draait ${info.VRSCversion}; de regels zijn nagelezen voor ${CHECKED_DAEMON_VERSION} (het startblok van de oracle kan veranderd zijn)`]
      : [],
  };
}

// ---------------------------------------------------------------------------
// Opdrachtregel
// ---------------------------------------------------------------------------

/** @param {number} n */
const fmt = (n) => n.toLocaleString('nl-BE');

/** @param {Awaited<ReturnType<typeof checkChain>>} r */
function printHuman(r) {
  console.log(`${r.chain}: ${r.verdict.toUpperCase()} (${r.reason})`);
  const s = r.switch;
  if (s.state === 'dicht') {
    const when = s.announcedHeight ? `, aangekondigd voor blok ${fmt(s.announcedHeight)}${s.announcedDate ? ` (${s.announcedDate.slice(0, 10)})` : ''}` : '';
    console.log(`  schakelaar: disabledefi staat in de oracle${when}; tip ${fmt(r.tip)}`);
  } else {
    console.log(`  schakelaar: geen disabledefi; tip ${fmt(r.tip)}`);
  }
  if (s.oracleLastUpdate) console.log(`  laatste update van de oracle in deze reeks: blok ${fmt(s.oracleLastUpdate)}`);
  if (s.mempoolChangesIt) console.log('  LET OP: een transactie in de mempool verandert de schakelaar');
  const others = r.upgrades.filter((u) => u.name !== 'disabledefi').map((u) => `${u.name}${u.height ? ` @${fmt(u.height)}` : ''}`);
  if (others.length) console.log(`  andere schakelaars: ${others.join(', ')}`);
  const [a, b] = r.baskets.window;
  for (const bk of r.baskets.results) {
    const what = bk.error ? `niet te lezen (${bk.error})` : bk.moved ? 'BEWOOG' : 'ongewijzigd';
    console.log(`  basket ${bk.name}: ${what} tussen blok ${fmt(a)} en ${fmt(b)}`);
  }
  console.log(`  node: ${r.url}, v${r.daemon}`);
  for (const w of r.warnings) console.log(`  waarschuwing: ${w}`);
}

async function main() {
  const args = process.argv.slice(2);
  /** @param {string} flag */
  const valueOf = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const json = args.includes('--json');
  const which = (valueOf('--chain') ?? 'beide').toLowerCase();
  /** @type {ChainKey[]} */
  const keys = which === 'vrsctest' ? ['vrsctest'] : which === 'vrsc' ? ['vrsc'] : ['vrsctest', 'vrsc'];
  if (!['vrsctest', 'vrsc', 'beide'].includes(which)) {
    console.error('Gebruik: --chain vrsctest|vrsc|beide');
    process.exitCode = 2;
    return;
  }
  const extraBaskets = args.flatMap((a, i) => (a === '--basket' && args[i + 1] ? [args[i + 1]] : []));
  const urls = { vrsctest: valueOf('--testnet-url'), vrsc: valueOf('--mainnet-url') };

  const results = [];
  for (const key of keys) {
    const chain = { ...CHAINS[key], url: urls[key] ?? CHAINS[key].url };
    const baskets = extraBaskets.length ? extraBaskets : chain.baskets;
    try {
      results.push(await checkChain(chain, baskets));
    } catch (e) {
      results.push({ chain: chain.label, url: chain.url, verdict: 'onzeker', reason: `lezen lukte niet: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  const stamp = new Date();
  if (json) {
    console.log(JSON.stringify({ checkedAt: stamp.toISOString(), results }, null, 2));
  } else {
    console.log(`DeFi-leescontrole, ${stamp.toLocaleString('nl-BE')} (alleen lezen)\n`);
    for (const r of results) {
      if ('switch' in r) printHuman(/** @type {Awaited<ReturnType<typeof checkChain>>} */ (r));
      else console.log(`${r.chain}: ONZEKER (${r.reason})`);
      console.log('');
    }
  }
  process.exitCode = results.every((r) => r.verdict === 'open' || r.verdict === 'dicht') ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
