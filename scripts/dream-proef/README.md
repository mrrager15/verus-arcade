# Proef opslag-ID (DREAM, Verus Mobile v1.1.1-1)

Losse proef, alleen op VRSCTEST. Ze test of een speler één keer een opslag-ID kan koppelen
(App Authorization Request in Verus Mobile v1.1.1-1), waarna een serversleutel (D) zonder scan
in die opslag-ID schrijft. De draaiende app en de nachtcyclus gebruiken deze map niet.

## Eigen SDK-versies

Deze map heeft een eigen `package.json` met de SDK-commits van Verus Mobile `v1.1.1-1`
(`verus-typescript-primitives` `a89f59a`, `verusid-ts-client` `249b42d`, `verusd-rpc-ts-client`
`9bb5481`, `@bitgo/utxo-lib` `344d6ce`). De app zelf houdt haar eigen pins in de `package.json`
van de repo. Als tarball van dezelfde commits, zoals de app: met `github:` wil npm de
git-afhankelijkheden voorbereiden en faalt een devafhankelijkheid van BitGoJS.

```bash
npm ci --prefix scripts/dream-proef
```

## Bestanden

| Bestand | Stap | Wat |
| --- | --- | --- |
| `channel-crypto.mjs` | 2 | antwoord-adres + ivk uit een geheim; versleutelen naar een adres (JS, zoals de daemon) |
| `pairing-request.mjs` | 3 | koppel-QR: inloggen + machtiging ("requires shared storage") + kanaal, getekend door D |
| `pairing-response.mjs` | 4 | antwoord van Mobile ontsleutelen en nakijken; opslag-ID's en kanaal |
| `record.mjs`, `writer.mjs` | 5 | proefrecord; één transactie voor S1 (privé) en S2 (openbaar), met vormcontrole |
| `registration.mjs` | 6 | U, S1 en S2 als sub-ID onder dudecoin, met vormcontrole (nagekeken op een echte registratie) |
| `reader.mjs` | 7 | via alleen de publieke node: opslag vinden, S2 lezen, S1 zonder en met sleutel |
| `proef.mjs` | | operator-commando's (zie de kop van het bestand) |
| `dry-run.mjs` | 8 | bouwt en tekent alles met stand-ins, zendt niets uit |
| `../../server/dream-proef-return.mjs` | 4 | terugkeeradres in de server: bewaart het antwoord van Mobile ongelezen |

## Commando's

```bash
node scripts/dream-proef/dry-run.mjs                     # droge run, zendt niets uit
node scripts/dream-proef/proef.mjs reply-key             # antwoord-adres tonen
node scripts/dream-proef/proef.mjs pairing-qr --png <bestand> [--user <id>]
node scripts/dream-proef/proef.mjs read-response [<redirect-URL | @bestand>]   # zonder argument: het nieuwste uit inbox/
node scripts/dream-proef/proef.mjs register-check <naam> --self <R-adres>    # de speler U (eerst)
node scripts/dream-proef/proef.mjs register-check <naam> --player <U>        # S1, S2
node scripts/dream-proef/proef.mjs write --day <JJJJ-MM-DD>          # bouwen en nakijken, niet uitzenden
node scripts/dream-proef/proef.mjs read --day <JJJJ-MM-DD> [--user <id>]
```

Uitzenden kan alleen met `VERUS_OPERATOR_ACK`: `REGISTER_VRSCTEST_DREAM_STORAGE` (`register-commit`,
`register --send`) en `WRITE_VRSCTEST_DREAM_STORAGE` (`write --send`), en alleen na akkoord van de eigenaar.

Het antwoord van Mobile komt terug via het terugkeeradres in de QR,
`/verus/dream-proef/return` op de draaiende server (alleen op VRSCTEST). Zonder HTTPS opent Mobile daarvoor de
browser van de telefoon, met het antwoord in de URL. De server bewaart die tekst alleen, ongelezen, in
`server/data/dream-proef/inbox/`: alleen zolang er een koppelverzoek open is (`expiresAt` in
`pairing-request.json`), hetzelfde antwoord één keer, hooguit 20. Het antwoord is getekend door de speler en
versleuteld naar het antwoord-adres; `read-response` ontsleutelt en kijkt het na met de SDK-versie van deze map.

Handtekeningen van D en van de speler kijkt de SDK na op de eigen daemon: `api.verustest.net` weigert
`getblock <hoogte> 1`, dat de SDK daarvoor vraagt, en `v2api.verustest.net` (die van Mobile) vraagt een
app-sleutel. Lezen (stap 7) gaat wel via de publieke node.

## Rollen

| Rol | Wie |
| --- | --- |
| App (A) | `Arcade@` (alleen de naam in het verzoek; krijgt nooit een update van de proef) |
| Serversleutel (D) | `testspeler-2.VRSCTEST@` (sleutel in de testnet-wallet van de daemon) |
| Speler (U) | een sub-ID onder `dudecoin` (voorstel `arcspeler`): primair het R-adres van de Mobile-wallet, intrekken en herstellen bij zichzelf |
| Opslag-ID's | S1 (privé) en S2 (openbaar), sub-ID's onder `dudecoin`; primair hetzelfde R-adres als U, intrekken en herstellen bij U |

## Veiligheid

- Geheimen (antwoord-sleutel, leessleutel van het kanaal) staan alleen in `server/data/dream-proef/`
  (gitignored) en worden nooit getoond.
- Alles wat iets uitzendt, vraagt een ACK-variabele en kijkt de transactie eerst na.
- Niets aan de daemon tussen 01:00 en 02:30, en niet zolang `server/data/daily-cycle.lock` bestaat.
