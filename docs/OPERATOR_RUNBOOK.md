# Verus Arcade Round Operator Runbook

This runbook describes the guarded operator workflow for publishing a completed
daily round on VRSCTEST. Transaction preparation, submission, and confirmation
are deliberately separate so every signed payload can be inspected before
broadcast.

For a short-lived round that can be exercised in one session, first follow
[`VRSCTEST_E2E.md`](./VRSCTEST_E2E.md).

## Safety rules

- Run this workflow on `VRSCTEST` only.
- Never expose a hidden round definition before its reveal is confirmed.
- Inspect the round before every state-changing command.
- Do not finalize a round before `closesAt`.
- Confirm the result transaction before preparing the reveal.
- Run one command at a time; do not automate consecutive submissions. The only
  exception is `daily-cycle.mjs` (section 7), which waits for each confirmation
  before the next identity update.
- Back up the SQLite database before operating on production-like test data.
- Keep databases, RPC credentials, and transaction journals out of Git.

## Configuration

The CLI uses the server environment:

```powershell
# Optional. Defaults to server/data/arcade.sqlite, the same database the game
# server uses, so a round created here is immediately visible to players.
$env:ARCADE_DATABASE_PATH = (Resolve-Path 'server/data/arcade.sqlite').Path
# Optional. Defaults to Arcade@ (i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp) on VRSCTEST.
$env:VERUS_OPERATOR_IDENTITY_NAME = 'Arcade@'
$env:VERUS_OPERATOR_IDENTITY_I_ADDRESS = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp'
```

RPC credentials must point to a synchronized VRSCTEST daemon that controls the
operator identity.

```text
node scripts/operator/round-lifecycle.mjs <action> <round-record-id>
```

Actions are `list`, `inspect`, `round-create`, `round-submit`, `round-open`,
`finalize`, `results-prepare`, `results-submit`, `results-reconcile`,
`reveal-prepare`, `reveal-submit`, and `reveal-reconcile`. `list` and
`round-create` take no round id.

## 0. Create a new round (rotation)

A Daily round is identified by its UTC date: `word-grid:1.0.0:YYYY-MM-DD`.
It opens at 00:00 UTC and closes at 00:00 UTC the next day unless you pass
`--opens-at` / `--closes-at` (ISO 8601). Creating a round is three guarded
steps, like every other identity update in this project.

List what exists (read-only):

```powershell
node scripts/operator/round-lifecycle.mjs list
```

Step 1 — create the round and sign the commitment. This picks a random answer,
stores the hidden definition locally, and journals a signed `updateidentity`
transaction for `Arcade@` that is **not** broadcast yet. The CLI prints the
commitment (metadata plus the sha256 of the hidden definition), never the
answer.

```powershell
$env:VERUS_OPERATOR_ACK = 'CREATE_VRSCTEST_ROUND'
node scripts/operator/round-lifecycle.mjs round-create            # today (UTC)
node scripts/operator/round-lifecycle.mjs round-create --date 2026-11-09
Remove-Item Env:VERUS_OPERATOR_ACK
```

Running `round-create` again for the same date changes nothing and tells you
which step comes next. A past date, or a `--closes-at` in the past, is refused.

Step 2 — broadcast the signed commitment:

```powershell
$env:VERUS_OPERATOR_ACK = 'SUBMIT_VRSCTEST_ROUND'
node scripts/operator/round-lifecycle.mjs round-submit word-grid:1.0.0:2026-11-09
Remove-Item Env:VERUS_OPERATOR_ACK
```

Step 3 — wait for one confirmation (about a minute on VRSCTEST) and open the
round. Repeat until `roundStatus` is `open`; the server only accepts play for
rounds that are `open` with a confirmed `commitmentTxid`.

```powershell
$env:VERUS_OPERATOR_ACK = 'OPEN_VRSCTEST_ROUND'
node scripts/operator/round-lifecycle.mjs round-open word-grid:1.0.0:2026-11-09
Remove-Item Env:VERUS_OPERATOR_ACK
```

Only one Daily round should be open at a time. The server serves the earliest
round that has not closed yet, so create tomorrow's round at most one day
ahead. The commitment overwrites the previous value under the commitment VDXF
key on `Arcade@`; the history remains on chain.

If `round-create` fails after the round was inserted (for example the daemon
refused to sign), the round is stuck with a failed journal. Use another date or
remove the round from the database; the CLI will not silently re-sign.

## 1. Inspect

Inspection is read-only and requires no acknowledgement:

```powershell
node scripts/operator/round-lifecycle.mjs inspect word-grid:1.0.0:2026-07-27
```

Check `roundStatus`, `closesAt`, the confirmed commitment, the result and
reveal states, and that `hiddenDefinitionPresent` remains `true`. The CLI never
prints the hidden definition.

## 2. Finalize

After the close time:

```powershell
$env:VERUS_OPERATOR_ACK = 'FINALIZE_VRSCTEST_ROUND'
node scripts/operator/round-lifecycle.mjs finalize word-grid:1.0.0:2026-07-27
Remove-Item Env:VERUS_OPERATOR_ACK
```

Finalization freezes eligible scores and creates the deterministic result
Merkle root. It does not broadcast a transaction. Inspect again and verify the
result root.

## 3. Publish results

Prepare the signed, non-broadcast transaction:

```powershell
$env:VERUS_OPERATOR_ACK = 'PREPARE_VRSCTEST_RESULTS_RETURNTX'
node scripts/operator/round-lifecycle.mjs results-prepare word-grid:1.0.0:2026-07-27
Remove-Item Env:VERUS_OPERATOR_ACK
```

Review the journal, then submit explicitly:

```powershell
$env:VERUS_OPERATOR_ACK = 'SUBMIT_VRSCTEST_RESULTS'
node scripts/operator/round-lifecycle.mjs results-submit word-grid:1.0.0:2026-07-27
Remove-Item Env:VERUS_OPERATOR_ACK
```

Reconcile until confirmed:

```powershell
$env:VERUS_OPERATOR_ACK = 'RECONCILE_VRSCTEST_RESULTS'
node scripts/operator/round-lifecycle.mjs results-reconcile word-grid:1.0.0:2026-07-27
Remove-Item Env:VERUS_OPERATOR_ACK
```

Do not continue while the result journal is signed, submitted, missing, or
failed. Reveal preparation requires a confirmed `resultsTxid`.

## 4. Publish the reveal

Only after result confirmation:

```powershell
$env:VERUS_OPERATOR_ACK = 'PREPARE_VRSCTEST_REVEAL_RETURNTX'
node scripts/operator/round-lifecycle.mjs reveal-prepare word-grid:1.0.0:2026-07-27
Remove-Item Env:VERUS_OPERATOR_ACK
```

Verify locally that the definition hashes to the original commitment, then
submit:

```powershell
$env:VERUS_OPERATOR_ACK = 'SUBMIT_VRSCTEST_REVEAL'
node scripts/operator/round-lifecycle.mjs reveal-submit word-grid:1.0.0:2026-07-27
Remove-Item Env:VERUS_OPERATOR_ACK
```

Reconcile until confirmed:

```powershell
$env:VERUS_OPERATOR_ACK = 'RECONCILE_VRSCTEST_REVEAL'
node scripts/operator/round-lifecycle.mjs reveal-reconcile word-grid:1.0.0:2026-07-27
Remove-Item Env:VERUS_OPERATOR_ACK
```

## 5. Verify public evidence

After confirmation:

1. Record both publication transaction IDs.
2. Fetch the public proof and leaderboard APIs.
3. Verify a result Merkle proof in an independent browser session.
4. Verify the reveal hash against the original commitment.
5. Confirm that the leaderboard displays `chain-verified`.
6. Record evidence without credentials, signed payloads, or pre-reveal secrets.

## 6. Player publications (phase 2)

After step 3 (the round's result root is confirmed), a player can store their
own result and Merkle proof in their own VerusID, under the key
`Arcade.VRSCTEST.::arcade.player.result.<round-id>`. The player approves an
identity update in Verus Mobile and pays the fee; Arcade only signs the request.
Normally this runs through the game UI ("Put in my VerusID"). The scripts below
do the same through the same service, without the web server, e.g. for a test
while the player is away from the LAN.

All of them load `.env` themselves (service ID and WIF stay in that process).

```powershell
# Create (or reuse) the publish request for an attempt; prints the wallet link.
# The request is valid for REQUEST_TTL_BLOCKS (default 60, about an hour). When
# the player will scan hours later, pass a longer lifetime (max 10000 blocks):
$env:VERUS_OPERATOR_ACK = 'CREATE_VRSCTEST_PUBLISH_REQUEST'
node scripts/operator/publish-request.mjs create <attempt-id>
node scripts/operator/publish-request.mjs create <attempt-id> --ttl-blocks 1000

# After approval the phone opens <ARCADE_ORIGIN>/api/v1/publish-jobs/<id>/response?...
# If that page cannot load (player not on the LAN), paste the full URL here:
$env:VERUS_OPERATOR_ACK = 'ACCEPT_VRSCTEST_PUBLISH_RESPONSE'
node scripts/operator/publish-request.mjs accept "<full callback url>"

# Read-only status.
node scripts/operator/publish-request.mjs status <attempt-id>

# Read the chain back; only an exact sha256 match becomes `published`.
node scripts/operator/publications-reconcile.mjs --list
$env:VERUS_OPERATOR_ACK = 'RECONCILE_VRSCTEST_PUBLICATIONS'
node scripts/operator/publications-reconcile.mjs

# What any verifier sees (read-only, chain only).
node scripts/operator/player-profile.mjs <player-i-address>
Remove-Item Env:VERUS_OPERATOR_ACK
```

Statuses: `pending` (request issued) → `receipt` (wallet returned a txid; not
yet proof) → `published` (record read back from the chain with the same hash).
`expired` and `mismatch` allow a new request; nothing is overwritten silently.

How Verus Mobile stores the record: the data goes into the update transaction
as encrypted evidence, and the identity's content holds an encrypted
DataDescriptor (flags 13) that carries its own viewing key and points to that
evidence. Reading therefore needs `decryptdata` with `retrieve: true` and the
txid of the update; the reconcile and profile do this automatically.

Known wallet limitation (Nov 2026): Verus Mobile rejects identity updates for
testnet sub-identities of a namespace (e.g. `name.Verus Arcade@`) with
"Unable to parse response identityaddress". The request endpoint refuses those
up front with `WALLET_UNSUPPORTED_IDENTITY`. Top-level testnet identities
(`name.VRSCTEST@`) work.

### Sealed action bundles (phase 5)

A third kind of publication, `bundle`: the player's moves, encrypted to the
round's address, with a receipt signed by `Arcade@`. Unlike a result or an
attestation it may be requested as soon as the attempt is complete, while the
round is still open, and no longer after the reveal. It is only available in a
round whose commitment carries `roundEncryptionAddress` (commitment schema 2).
`round-create` chooses the schema of a new round with `withEncryptionAddressFor`
(`server/daily-round-schedule.mjs`): test rounds always get schema 2; a real Daily
only for the games listed in `SEALED_DAILY_GAMES` (Number Target from the
round of 17 Nov 2026, Word Grid from the round of 22 Dec 2026). Existing rounds never change
schema. Adding a game to the list is a code change; do it only after a real round
of a listed game was revealed and checked `verified`.

Normally the player uses the button "Seal my moves" under a finished attempt.
The same through the scripts:

```powershell
$env:VERUS_OPERATOR_ACK = 'CREATE_VRSCTEST_PUBLISH_REQUEST'
node scripts/operator/publish-request.mjs create <attempt-id> --kind bundle --qr <file.png>
node scripts/operator/publish-request.mjs status <attempt-id> --kind bundle
Remove-Item Env:VERUS_OPERATOR_ACK
```

Reading back uses the key derived from the round's salt; only a sealed value (no
viewing key in the identity) with exactly the requested record becomes
`published`. If the wallet's response never reaches the server, the bundle is
still found: the status endpoint (at most every 15 s per publication), a new
request for an expired one, and `publications-reconcile.mjs` read the player's
identity and accept the transaction on chain as the receipt. After a receipt no
new request is issued (a request can be approved more than once).

`scripts/operator/bundle-smoketest.mjs` (`create`, `check`, `accept`) tests only
the wallet path: it asks Verus Mobile to store a tiny record encrypted to an
address derived from a fixed test salt.

To test the wallet path without a finished round, use the smoke test, which
writes a tiny record under `Arcade.VRSCTEST.::arcade.test.ping`:

```powershell
$env:VERUS_OPERATOR_ACK = 'CREATE_VRSCTEST_SMOKETEST'
node scripts/operator/publish-smoketest.mjs create <top-level-testnet-i-address>
$env:VERUS_OPERATOR_ACK = 'ACCEPT_VRSCTEST_SMOKETEST'
node scripts/operator/publish-smoketest.mjs accept "<full callback url>"
node scripts/operator/publish-smoketest.mjs check
Remove-Item Env:VERUS_OPERATOR_ACK
```

## 7. Nightly cycle in one command

`scripts/operator/daily-cycle.mjs` runs sections 2–4 plus attestations and the
rotation of section 0 for every round that needs it, oldest first. It calls the
same operator commands with their own ACKs and always waits for a confirmation
before the next identity update on the operator ID.

```powershell
$env:VERUS_OPERATOR_ACK = 'RUN_VRSCTEST_DAILY_CYCLE'
node scripts/operator/daily-cycle.mjs --max-wait 900
Remove-Item Env:VERUS_OPERATOR_ACK
```

Per round it does, depending on `inspect`: finalize (only after `closesAt`) →
results prepare/submit/reconcile → `attestations.mjs create` → reveal
prepare/submit/reconcile. Rounds that are still open are skipped. Afterwards it
makes sure the Daily for today and tomorrow (UTC) exist and are open
(create → submit → open). With `ARCADE_TEST_ROUNDS=1` it only closes test
rounds and never creates rounds. `--no-create` skips the rotation.

| Exit code | Outcome | Meaning |
| --- | --- | --- |
| 0 | `done` | Nothing left to do. |
| 3 | `pending` | `--max-wait` (default 480 s, 10–3600) reached while waiting for a confirmation; run it again. |
| 1 | `blocked` | A step failed or another cycle holds the lock; read the JSON output. |

Every run appends one JSON line to `server/data/daily-cycle.log`. The lock file
`server/data/daily-cycle.lock` prevents two cycles at once (Task Scheduler and
an operator, say); a lock older than 30 minutes is treated as stale.

A transaction that expires before it is mined (see [Recovery](#recovery)) is signed
and submitted again by the cycle itself; the step is logged with `expired`.

For Windows Task Scheduler use `scripts/operator/daily-cycle.cmd`, which sets
the ACK, runs the cycle with `--max-wait 900`, and runs it once more on exit
code 3. A daily trigger at 01:10 local time with a one-hour repetition for three
hours covers both winter time (close at 01:00) and summer time (close at 02:00).

## 8. Game manifests (phase 8)

See [`SDK.md`](./SDK.md#4-the-manifest). Publishing a manifest is one identity update on the
operator ID; never run it while the nightly cycle is busy (the cycle holds `server/data/daily-cycle.lock`).

## 9. Independent check after a round (phase 4)

After the nightly cycle, check the published round the way any outsider would:
from the chain only, through the public RPC, without the server or `.env`.

```bash
node scripts/agent/round-check.mjs word-grid:1.0.0:2026-11-13 number-target:1.0.0:2026-11-13
node scripts/agent/profile-check.mjs <player i-address>
# Phase 5: replay every player of a round (the result list comes from the server and is
# checked against the root on chain), and one player's sealed bundle.
node scripts/agent/round-replay-check.mjs number-target:1.0.0:2026-11-13 --server http://127.0.0.1:8100
node scripts/agent/bundle-check.mjs <player i-address> <round-id>
```

A test round (round ID with a time slot) is read from the test operator identity
automatically.

Expected for a closed round: `verified` (commitment, results and reveal confirmed,
reveal matches the commitment). `incomplete` is normal until the reveal is
confirmed; `unavailable` means the RPC could not be read and proves nothing. See
[`INDEPENDENT_VERIFIER.md`](./INDEPENDENT_VERIFIER.md).

## 10. Free names: provisioning (phase 9-B)

A player without a VerusID opens `/name`, chooses who may recover the new identity (only
themselves, or `Arcade@`), and scans the QR code with Verus Mobile ("Request VerusID"). The
wallet sends the chosen name and its own R-address, signed, to the server's webhook. The
server checks the signature, the QR code, the name rules and whether the name is still free,
keeps one open request per name and per wallet address, and answers on behalf of `Arcade@`
("pending", or "failed" with a reason that Mobile shows). **The server never registers.**
Registering is an operator step, one name at a time, after explicit approval of that name.

Only native testnet names (`name.VRSCTEST@`): VRSCTEST has disabled currencies
(`disabledefi`), so `name.Arcade@` has to wait. Names use lowercase letters, digits and single
dashes, 3 to 24 characters, start with a letter, and never contain `arcade`.

Recovery choice: "only me" gives the identity itself as revocation and recovery authority.
"Arcade@ may help me" sets both to `Arcade@`; the daemon only recovers a revoked identity, so
recovery alone would not help someone who lost their keys.

### Funds address

The VRSCTEST wallet may be shared with other projects. Registrations are paid **only** from
one dedicated funds address in that wallet, never with a wildcard (`*`, `R*`, `i*`) and never
from the operator identity (its coins pay the nightly cycle).

```bash
node scripts/operator/provision.mjs funds   # address and balance (read-only)
VERUS_OPERATOR_ACK=CREATE_VRSCTEST_PROVISIONING_FUNDS node scripts/operator/provision.mjs funds-create
```

`funds-create` makes a new address in the wallet and stores it in
`server/data/provisioning-funds.json` (or set `ARCADE_PROVISIONING_FUNDS`). A human sends
coins there. A name costs 80 VRSCTEST with `Arcade@` as referrer; 20 of it goes to `Arcade@`
(and 20 to each referrer above it, at most three levels). The address needs at least 80.02.

### Approve and register

```bash
node scripts/operator/provision.mjs list            # requests waiting for approval
node scripts/operator/provision.mjs show <request>
VERUS_OPERATOR_ACK=REGISTER_VRSCTEST_IDENTITY node scripts/operator/provision.mjs approve <request>
VERUS_OPERATOR_ACK=REGISTER_VRSCTEST_IDENTITY node scripts/operator/provision.mjs reconcile [<request>]
VERUS_OPERATOR_ACK=REJECT_VRSCTEST_IDENTITY_REQUEST node scripts/operator/provision.mjs reject <request> <reason...>
```

`approve` (and `reconcile` afterwards):

1. **Name commitment**: `registernamecommitment` with the funds address as control address
   and source, and `Arcade@` as referrer. The daemon broadcasts it itself (about 0.0001).
   The salt is stored but never printed.
2. After one confirmation, **`registeridentity` with `returntx`**: the daemon builds and
   signs the registration without sending it.
3. **Check before broadcasting.** Only what a normal registration contains passes:
   - one identity output: the requested name, parent VRSCTEST, the player's address as the only
     primary address, one signature, recovery as chosen, no content;
   - one reservation output with `Arcade@` as referrer;
   - 20 VRSCTEST to `Arcade@` (plus at most two referrers above it);
   - change only to the funds address;
   - inputs: the commitment output exactly once, everything else from the funds address
     (the commitment's own change is usually spent as well);
   - at most 80.01 VRSCTEST in total.

   Any difference: nothing is broadcast and the request stays `committed`.
4. Broadcast, then wait until the registration itself is in a block (`getidentity` can show
   a pending identity from the mempool). Then `complete`; Verus Mobile notices within a minute
   ("Link VerusID … is ready") and the player logs in with the new name.

Exit code 0 = done, 3 = still waiting for a block (run `reconcile` later), 1 = blocked.
Not while the nightly cycle runs (`server/data/daily-cycle.lock`).

- `FUNDS_INSUFFICIENT` / `NO_FUNDS_ADDRESS`: nothing was sent; fund or configure the address.
- `REGISTRATION_CHECK_FAILED`: nothing was broadcast. Build the registration with `returntx`
  and compare it with the rules above before changing anything.
- An expired commitment or registration (not mined within about 20 blocks) is detected by
  `reconcile`; the same commitment is reused.
- A name that someone else registered in the meantime ends as `failed` (name taken); the
  player sees the reason.
- `reject` only works before anything was broadcast.

Testing: `scripts/agent/e2e-local.mjs` requests a name the way Verus Mobile does, against a
local server (nothing is registered). `scripts/agent/provision-live.mjs request <name>` does
the same against the running server, with a new key placed straight into the daemon wallet;
registering it afterwards costs 80 VRSCTEST and needs approval like any other name.
`provision-live.mjs check <request>` shows what Mobile and the chain see.

## Network fee (Verus 1.3)

Since Verus 1.3 every node rejects an identity update without a fee
(`66: insufficient fee`). The gateway pays it from the coins on the operator identity's
own i-address, never from other addresses in the wallet; change goes back to that
address. The fee is 0.0001 VRSCTEST per started 128 bytes of identity content plus a
margin of 0.0002 (about 0.003 for `Arcade@`), with a hard limit of 0.01 per update.

- `FEE_FUNDS_INSUFFICIENT`: the operator identity holds too little. Nothing was signed;
  send VRSCTEST to its i-address and repeat the step.
- `FEE_LIMIT_EXCEEDED`: the identity content became too large for the limit. Nothing was
  signed.
- `UNEXPECTED_TRANSACTION`: the signed transaction would do something other than update
  the identity and pay exactly this fee. It is not stored and cannot be submitted.

The test operator `arcade-storage-poc@` needs its own coins for test rounds.

## Recovery

- Preparation is journaled and can be inspected before submission.
- Submission retries reuse the signed journal instead of creating a transaction.
- Reconciliation is safe to repeat while waiting for confirmations.
- On failure, preserve the database and journal, then diagnose the recorded error.
- The daemon gives every signed transaction an expiry height, about 20 blocks ahead.
  If no miner includes it in time, it can never confirm. `results-submit`,
  `results-reconcile`, `reveal-submit`, `reveal-reconcile`, `round-submit` and
  `round-open` detect this and report `expiredTransaction`. They only do so when the
  daemon does not know the transaction, its expiry height is at least 3 blocks behind
  the tip, and the operator identity still sits on the output the transaction wanted to
  spend. The journal row is kept as `failed` / `TX_EXPIRED` under
  `<operation key>:expired:<txid>`; then repeat the prepare step (`results-prepare`,
  `reveal-prepare`, or `round-recommit` for a commitment, with
  `VERUS_OPERATOR_ACK=RECOMMIT_VRSCTEST_ROUND`). `round-recommit` signs exactly the same
  commitment again.
- `EXPIRED_TRANSACTION_CONFLICT` means the identity was updated by something else in the
  meantime. Nothing is changed; find out which update that was first.
- A player's update can expire too. The server reads the identity back; if the record is
  not there 40 blocks after the request expired, the publication becomes `expired` and the
  player can ask for a new QR code. The old transaction ID stays in the database.
- Never prepare a reveal to work around unconfirmed results. Both transactions
  update the same identity and must remain sequential.
