# dream/ — opslag-ID per speler (V1, Verus Mobile App Authorization)

Bouwstenen voor V1: een speler koppelt één keer een opslag-ID (S) via een App Authorization
Request in Verus Mobile; daarna schrijft de serversleutel (D) zijn records zonder scan in S.
Afgeleid van de proef in `scripts/dream-proef/` (live bewezen op VRSCTEST, 22 dec 2026). Die
proefscripts blijven ongewijzigd als naslag.

Deze map heeft **eigen SDK-versies** (`package.json`, `package-lock.json`): dezelfde commits als
Verus Mobile v1.1.1-1 (primitives `a89f59a`, verusid-ts-client `249b42d`), als tarball. De app
zelf houdt haar eigen versies. Installeren: `npm ci --prefix dream` (CI doet dat ook).

| Bestand | Wat |
| --- | --- |
| `config.mjs` | Vaste gegevens (VRSCTEST, `Arcade@`, grenzen); D wordt altijd meegegeven |
| `channel-crypto.mjs` | Antwoord-adres + leessleutel uit een geheim; versleutelen naar een adres |
| `pairing-request.mjs` | Het koppelverzoek bouwen, laten tekenen door D en nakijken |
| `pairing-response.mjs` | Het antwoord van Mobile ontsleutelen en nakijken; opslag-ID's en kanaal |
| `writer.mjs` | Eén transactie voor meerdere opslag-ID's, meerdere records per ID; vormcontrole vóór uitzenden |
| `reader.mjs` | Opslag-ID's van een speler vinden en hun records lezen (openbaar, of privé met de kanaalsleutel) |
| `mobile-sim.mjs`, `test-fixtures.mjs` | Nagebootste Verus Mobile voor de tests |

Alleen VRSCTEST. Niets in deze map zendt zelf iets uit; uitzenden doet een operator-script met ACK.
