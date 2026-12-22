# Verus Arcade — instructies voor Claude Code

Open-source platform voor kleine dagelijkse games op [Verus](https://verus.io), en tegelijk een showcase van Verus-features. Spelers loggen in met hun VerusID (Verus Mobile). De server bewaakt het spel (scores worden nagerekend, niet overgenomen). Elke ronde krijgt een commitment, resultaten en een reveal op een operator-VerusID, met Merkle-bewijzen en een publieke verifier. Spelers tekenen hun poging en zetten resultaat en attestaties in hun eigen VerusID. Games: **Word Grid** en **Number Target**. Nieuwe games sluiten aan via een contract (`docs/SDK.md`).

**Alleen VRSCTEST.** Mainnet is uitgeschakeld voor ontwikkeling.

Stack: SvelteKit (adapter-node) + Express + SQLite (`node:sqlite`) + verusd JSON-RPC, `verus-typescript-primitives`, `verusid-ts-client`, `verus-connect` (gevendord). Node ≥ 22.13 (CI: Node 22).

## Mappen

| Pad | Inhoud |
| --- | --- |
| `src/` | SvelteKit-UI; bord per game in `src/lib/games/`; routes `profile`, `verify`, `attestations`, `name` (gratis naam aanvragen, zonder login) |
| `src/lib/verifier/` | Onafhankelijke verifier (ronde, profiel, deellink): componenten voor de app én de losse verifier (`StandaloneApp.svelte`) |
| `verifier/` | Ingang van de losse verifier (`index.html`, `main.ts`); build → `build-verifier/index.html` (gitignored), gepubliceerd op GitHub Pages |
| `server/` | Express-app, API, Daily-service, bewijzen, attestaties, manifesten, nachtcyclus-plan, "kies je naam" (`provisioning-*.mjs`) |
| `server/db/` | SQLite-repository en migraties |
| `server/verus/` | Gateway, RPC-client, wallet-verzoeken, spelersrecords, profiel |
| `server/games/` | Puzzelgeneratoren per game |
| `shared/` | Code voor browser én server, zonder Node-imports: spelregels, Verus-MMR, rondebewijs, resultaatsets, spelersrecords, chain-lezer, handtekeningen, ontsleutelen, onafhankelijke controles (zie `docs/INDEPENDENT_VERIFIER.md`) |
| `shared/games/<game>/<versie>/` | `rules.mjs`, `generator.mjs`, `answers.mjs`, `vectors.json`; register in `shared/games/index.mjs` |
| `scripts/operator/` | Operator-commando's (rondes, nachtcyclus, attestaties, manifesten, publicaties, namen registreren: `provision.mjs`), elk met een ACK |
| `scripts/integration/` | Tests tegen een echte VRSCTEST-daemon |
| `scripts/agent/` | Hulpscripts voor Claude: RPC-relay (+ `relay-policy.mjs`), `http-check`, `net-check`, `replay-check`; onafhankelijke controles via de publieke RPC: `round-check`, `profile-check`, `bundle-check`, `round-replay-check`; automatische testspeler: `test-player`, `test-wallet`, `e2e-local`, `e2e-live`; naam aanvragen zoals Verus Mobile: `test-provisioning`, `provision-live`; staat DeFi open: `defi-check` |
| `scripts/storage-poc/` | Experimenten met Verus-opslag |
| `vendor/verus-connect/` | Gevendorde login-bibliotheek. **Niet wijzigen**; uitbreiden met een router ervoor |
| `docs/` | `OPERATOR_RUNBOOK.md`, `SDK.md`, `INDEPENDENT_VERIFIER.md`, `TECHNICAL_FOUNDATION.md`, ADR's in `docs/adr/` |
| `server/data/` | Runtime: SQLite-database, journals, `daily-cycle.log`, `daily-cycle.lock` (gitignored) |
| `werkmap/` | Privé projectnotities (gitignored; ontbreekt in een verse clone) |

## Commando's

```bash
npm install
npm test                  # unit-tests (node --test, globs in package.json)
npm run check             # svelte-check; controleert ook .mjs (checkJs)
npm run build             # productiebuild in build/; de server serveert die op poort 8100
npm run server:watch      # dev-server, herstart bij gewijzigde servercode of nieuwe build
npm run server:watch -- --test   # idem, met korte testrondes
npm run dev               # Vite op 5173 (alleen localhost)
npm run build:verifier    # losse verifier: build-verifier/index.html (één zelfstandig bestand)
npm run preview:verifier  # die bekijken op http://localhost:4174 (herstarten na een nieuwe build)
node scripts/agent/e2e-local.mjs   # login tot attestatie met een nagebootste wallet (daemon nodig, zendt niets uit)
node scripts/agent/round-check.mjs <ronde-id>       # ronde nagaan via de publieke RPC (geen server, geen .env)
node scripts/agent/profile-check.mjs <i-adres>      # profiel idem (ook verzegelde bundels)
node scripts/agent/bundle-check.mjs <i-adres> <ronde-id>   # één verzegelde bundel idem
node scripts/agent/round-replay-check.mjs <ronde-id>       # hele ronde naspelen (lijst van de server, tegen de wortel op de chain)
node scripts/agent/defi-check.mjs   # staat DeFi (omwisselen, nieuwe munten) open op VRSCTEST en VRSC? Alleen lezen, publieke RPC
```

Operator-voorbeelden staan in `docs/OPERATOR_RUNBOOK.md` (rondes: sectie 0–5, publicaties: 6, nachtcyclus: 7, manifesten: 8, onafhankelijke controle: 9, namen: 10).

Code in `shared/` draait ook in de browser: geen `Buffer`, geen `node:`-imports, geen SDK; hashes en crypto via `@noble/*`. Een nieuwe gedeelde module die nog geen pagina importeert, apart nakijken met `npx tsc --ignoreConfig --noEmit --allowJs --checkJs --strict --skipLibCheck --module esnext --target es2022 --moduleResolution bundler --lib es2022,dom <bestand>`.

## VRSCTEST-regels (hard)

- **Alleen VRSCTEST.** Nooit mainnet, nooit `ARCADE_NETWORK=vrsc`, nooit een `*MAINNET_ACK` zetten. Nooit geld versturen.
- **`.env` nooit lezen, tonen of committen**: daarin staat de service-WIF. Geen sleutels, seeds of RPC-wachtwoorden in git, logs of notities.
- **Identity-updates één voor één, met bevestiging ertussen.** Twee onbevestigde updates van dezelfde ID geven `bad-txns-inputs-spent`. Alleen `scripts/operator/daily-cycle.mjs` mag er meerdere doen: dat script wacht zelf op elke bevestiging.
- **Niet tijdens de nachtcyclus**: bestaat `server/data/daily-cycle.lock`, dan geen operator-commando's starten.
- Operator-scripts vragen een ACK-variabele (`VERUS_OPERATOR_ACK`, …): nooit omzeilen. Inspecteer een ronde vóór elke stap die iets verandert.
- Testrondes alleen op een aparte test-operator-ID, nooit op de echte operator-ID (`Arcade@`).
- **Een naam registreren kost 80 VRSCTEST: alleen na uitdrukkelijk akkoord van de eigenaar voor die ene naam.** Betalen alleen van het eigen betaaladres (`provision.mjs funds`), nooit met een joker (`*`, `R*`, `i*`) of zonder bron: de testnet-wallet kan gedeeld zijn met andere projecten. De webserver registreert nooit.
- Een verborgen ronde-definitie nooit tonen vóór de reveal bevestigd is.
- De chain is de bron van waarheid: een txid uit de wallet is een ontvangstbewijs (`receipt`); pas na teruglezen met gelijke hash is iets `published`.

## Code-regels

- **Oude rondes blijven verifieerbaar.** Bestaande schema's en regels niet wijzigen; een nieuwe versie toevoegen. Een regelwijziging is een nieuwe gameversie (nieuwe map, nieuw manifest).
- `rules.mjs` heeft geen imports, geen toeval en geen tijd; de hash gaat over de LF-tekst.
- Gedrag bewaren bij een verhuizing of refactor: testvectoren maken met de oude code (`git show master:<pad>`).
- De lokale checkout is ook de draaiende dev-server en de nachtcyclus: **elke commit moet een werkende toestand zijn**. Een nieuw pad eerst voor iets nieuws gebruiken, het bestaande pas omzetten als het nieuwe live bewezen is.
- Frontend draait ook op `http://<LAN-IP>` (geen secure context): gebruik `src/lib/browser-safe.ts`, niet rechtstreeks `crypto.randomUUID` of `navigator.clipboard`.
- Verus Mobile aanvaardt deeplinks tot 2045 tekens: records in wallet-verzoeken compact houden.
- Codecommentaar en commit-boodschappen in het Nederlands.

## Testen

- Na elke wijziging `npm test` en `npm run check`; na een frontendwijziging ook `npm run build`.
- Tests staan naast de code (`*.test.mjs`) en moeten onder een glob van het `test`-script vallen.
- `scripts/integration/` en operator-commando's alleen bewust draaien, op VRSCTEST, met hun ACK.
- Raakt een wijziging login, tekenen, publiceren, attestaties of de API: draai ook `node scripts/agent/e2e-local.mjs`
  (±2 s; eigen server op poort 8110, tijdelijke database, testspeler `arcade-storage-poc@`, niets uitgezonden; ook een
  naamaanvraag zoals Verus Mobile, zonder registratie).
- Raakt ze het publiceren of teruglezen op de chain: `scripts/agent/e2e-live.mjs` (ACK `RUN_VRSCTEST_LIVE_REHEARSAL`), een
  echte testronde op de test-ID, met onafhankelijke controle. Kost ±0,02 VRSCTEST van de test-ID en ±20–40 minuten.
- Wallet-tests met Verus Mobile zelf doet een mens, en alleen als de proef hierboven het niet kan bewijzen:
  een nieuwe Mobile-versie, de QR op het scherm, de weg telefoon → pc. Beschrijf precies wat die moet doen.

## Branches

- `master` is gemerged en werkend. Werk op één branch per fase (`feat/…`, `chore/…`).
- Eén commit per afgeronde stap, met een duidelijke boodschap. Pushen: `git push origin <branch>`; een nieuwe branch meteen met upstream.
- Mergen naar `master` alleen na uitdrukkelijk akkoord van de eigenaar.

## Relay

`scripts/agent/rpc-relay.mjs` geeft geautomatiseerde taken zonder eigen daemon-toegang (zoals de nachtcyclus) beperkte toegang tot de VRSCTEST-daemon: alleen VRSCTEST, whitelist in `relay-policy.mjs`, geen `updateidentity`/`sendcurrency`/`sendrawtransaction`. Relay-map: `werkmap/.relay` (of `ARCADE_RELAY_DIR`). Status: `node scripts/agent/relay-client.mjs status`.
