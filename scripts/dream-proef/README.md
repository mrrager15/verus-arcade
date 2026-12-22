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

## Rollen

| Rol | Wie |
| --- | --- |
| App (A) | `Arcade@` (alleen de naam in het verzoek; krijgt nooit een update van de proef) |
| Serversleutel (D) | `testspeler-2.VRSCTEST@` (sleutel in de testnet-wallet van de daemon) |
| Speler (U) | een nieuwe naam via "kies je naam" |
| Opslag-ID's | S1 (privé) en S2 (openbaar), sub-ID's onder `dudecoin` |

## Veiligheid

- Geheimen (antwoord-sleutel, leessleutel van het kanaal) staan alleen in `server/data/dream-proef/`
  (gitignored) en worden nooit getoond.
- Alles wat iets uitzendt, vraagt een ACK-variabele en kijkt de transactie eerst na.
- Niets aan de daemon tussen 01:00 en 02:30, en niet zolang `server/data/daily-cycle.lock` bestaat.
