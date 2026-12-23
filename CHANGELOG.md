# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed — a mistyped derivation path is refused instead of deriving another key (#812)

`import()`, `create()` and `deriveKeyAtPath()` did not validate derivation paths. A segment such as
`garbage` derived from `NaN`, and `1.5` silently derived index 1, so `import()` with a typo succeeded
with an identity at a path the caller did not ask for, after `overwrite: true` had already erased the
previous wallet.

- `import()` (`derivationPath`, `basePath`), `create()` and a creating `init()` (`derivationPath`)
  now reject a malformed or empty path with `INVALID_CONFIG`, before storage is written or cleared.
- `deriveKeyAtPath()`, and so `deriveAddressAtPath()`, throws `VALIDATION_ERROR` on a segment that
  is not a child number.
- A wallet already stored with such a path now fails to load with `VALIDATION_ERROR` instead of
  deriving from the malformed segment. Its storage is left as it is.

## [0.19.2] - 2026-10-20

### Fixed — a send's in-process converge reuses what its attempt settled (#844)

What was wrong. When a send attempt certified some legs and another leg lost its source to a
conflict, the facade converged the attempt in-process by resuming it as if from the server. Only a
direct leg whose deposit was still journaled was taken from the journal; every other op went to
the gateway, one op at a time, so these were resubmitted and their inclusion proofs awaited again:
each direct leg the attempt had just certified and delivered, the split (which always re-runs), and
each leg the attempt had just proved conflicted. Then every certified leg was deposited again, the
journaled ones included, so a deposit the attempt had been told to defer (429) was retried at once,
and a failed one counted twice toward its poison budget.

Consequence. Gateway round trips on the send's critical path for legs that were already settled. A
gateway blip during one of those resubmissions turned a send that had finished in memory into a
possibly-committed rejection (`CERTIFICATION_UNCONFIRMED` or `SEND_SYNC_PENDING`) that converged
in the background, so a request stayed `settling` and the pending UI showed for a payment that was
already settled. The money outcome was correct.

What changed:

- The machine keeps, in memory and per attempt, what `run()` settled: each certified and journaled
  leg (its recipient blob, and for the split its change blob), each leg proved conflicted (a
  `TRANSACTION_HASH_MISMATCH` is permanent), and whether its deposits are still owed. Nothing new
  is persisted; a restart resumes from the server intent exactly as before.
- The in-process converge (`TransferMachine.convergeRun`) reuses those outcomes and submits only the
  ops the attempt never reached (those in a later `CERTIFY_WIDTH` wave), in the same waves and with
  the same `transfer:updated` progress events as the attempt. A conflict in one of those waves does
  not stop the next wave, so every op is judged before the partial settles and the shortfall is the
  sum of every conflicted leg.
- The converge deposits only the legs it certified itself. A leg whose deposit the attempt could not
  make stays journaled, its attempt count and deferral intact, and is retried by the journal replay
  that every convergence pass runs (and by the resume of open intents, while the converge leaves the
  intent open). Behaviour change for integrators: in that case the send now resolves
  `'confirmed'` with `deliveryPending: true` where the in-process retry could have returned
  `'delivered'`; both are documented success states. Before reporting the deposit still owed, the
  converge reads the journal once more, because the replay may land it meanwhile.
- A converge always ends partial or failed, so the facade no longer has a converge success branch:
  a facade success comes only from the attempt itself. Every converge failure is still
  possibly-committed.

How it was verified: machine-level tests in `tests/unit/payments-v2/machine-converge.test.ts` (no
chain op or deposit for a settled leg, a certified split reused, only the unreached wave
certified, in one wave and with progress, a fresh leg unconfirmed, a 500 and a 429 deposit left to
the replay, a split in an unreached wave, a reused plus a fresh conflict, a deposit the replay
landed meanwhile while a fresh leg's deposit failed, an unreadable journal, a non-conflict failure
that stops the next wave, a batch-deposit port, and two defensive cases the facade cannot reach),
facade-level tests in `tests/unit/payments-v2/facade-converge.test.ts` (one submit and one deposit
per leg, a gateway that blips on every resubmission, more than one wave, both conflicted sources
demoted by the converge itself, with the facade's own spent-status probe down), the existing #835
cases re-pointed to the background pass, and mutation probes for each reuse rule. A case for the
live staging wallet-api (`-t '#844'` in `tests/e2e/payments-v2-vertical.staging.e2e.test.ts`), in
which a second instance of the wallet spends a source out from under the first instance's
selection, is added for the release's staging run.

### Fixed (money) — a send that lost its race on resume is reported cancelled only once the cancel is confirmed (#846)

What was wrong. When a resumed send found every leg's source already spent by someone else and
nothing certified (a pure lost race), the resume aborted the intent with a plain `abort`, handed
any held shortfall rows back, removed the backstop entry, and reported the send `conflicted`,
even when the abort had failed: the cleanup sat in a `try` with an empty `catch`. It also never
read the aborted listing, so an abort of a row another device had already completed (a no-op
`204`, because completion wins) still read as a cancel. And no tombstone was written before the
abort, so an abort that succeeded followed by a removal that failed left an ordinary `'open'`
entry behind.

Consequence. A `conflicted` verdict makes a linked payment request payable again and owes a held
remainder again. With a failed abort, that happened while the intent was still open on the server,
where another device of the wallet could still send it. With a row completed elsewhere, the request
became payable for a payment that had been made, so paying it again paid twice. The leftover
`'open'` entry was re-PUT by the next epoch re-seed, and a byte-equal PUT re-opens the aborted row.

What changed:

- The pure-conflict branch of resume now cancels the way the send-time fence and the tombstone
  paths do. It writes the `abortPending` tombstone first. If that write fails, nothing is aborted,
  the intent is reported `failed`, and the next pass judges it again.
- The abort counts only once it is confirmed (`abortAndConfirm`: a `204` the aborted listing then
  shows, or a typed `404 NOT_FOUND`). Then the held rows are owed again, the entry is removed and
  the send is reported `conflicted`; after a `404` no listing will ever show the row, so the
  tombstone, without its rows, is kept until the pass's reconcile has applied the verdict. A `204` for a row in neither listing settles the entry as paid,
  so a linked request resolves paid. An unconfirmed abort, or a confirmed one whose cleanup throws,
  is reported `failed`: the request stays `'settling'`, and a later pass confirms the kept
  tombstone like any other. A `Retry-After` on that abort or its listing reaches the heartbeat.
- An intent with no local entry (another device of the wallet wrote it) gets the same confirmed
  abort: `conflicted` once confirmed, nothing when the row completed elsewhere, `failed` otherwise.

How it was verified: `tests/unit/payments-v2/resume-conflict-cancel.test.ts` (a failed abort that
leaves the link settling until a later pass confirms it, a row completed on another device that
resolves the request paid and settles its held rows, a tombstone write that fails and aborts
nothing, a removal that fails after a confirmed abort and is never re-PUT by an epoch re-seed, an
abort answered `429` with `Retry-After`, an abort answered `404 NOT_FOUND`, and the same verdicts
for an intent with no local entry), the updated cleanup-failure case in
`tests/unit/payments-v2/machine-resume.test.ts`, and new mutation probes. A live staging case, a
pure conflict on resume while the abort answers 500, passes against the staging wallet-api
(`tests/e2e/payments-v2-vertical.staging.e2e.test.ts`, `-t '#846'`).

### Fixed (money) — one malformed or foreign open intent no longer stops every resume (#840)

What was wrong. Resume checked a durable intent's split amounts by type only and planned every
intent's legs in one step outside any per-intent failure boundary. A split amount `BigInt` cannot
parse (`'abc'`, `'1e3'`) made the whole convergence pass throw. A string `BigInt` does parse but no
client writes (`''`, `'0'`, `'-5'`, `'0x258'`, `'0600'`, a value of 2^256 or more), or a split
under a coin id that is not lowercase hex, passed the check: the direct legs beside the split were
spent, and the split then failed or ran under `BigInt`'s reading of a grammar its writer may not
have meant. A coin id that is not lowercase hex also passed on a send with no split. A direct leg
that conflicted on resume was then costed by an exact match on that id, so it read as 0: the send
completed as fully paid, nothing was owed for that leg, and a linked payment request resolved
paid. A well-formed coin id that the intent's sources do not carry was costed 0 the same way, and
a split of such a source failed only after the direct legs beside it were spent. A coin intent naming no leg at all (no direct leg and no split) passed too: it ran zero
legs and was completed and reported resumed, so a linked request resolved paid with nothing moved.
The batched source read had the same coupling one layer down: wallet-api refuses the
whole `blob-urls` batch over one malformed or unowned token id, and one failed blob download
rejects the read, so every send in the pass that needed a source failed closed, and the refusal's
`Retry-After` was dropped. A pass that threw also dropped everything it had already decided. A
cancel the server answered `404 NOT_FOUND` (it never stored the row) had its tombstone removed
inside the pass, while its `conflicted` verdict existed only in that pass's report.

Consequence. Any client of the wallet that wrote such an intent stopped every device from resuming
and reconciling, on every pass: possibly-committed sends never converged, their sources stayed
reserved, and payment requests linked to them stayed `settling`. No listing ever shows a row the
server never stored, so when the payment-request reconcile did not run after that removal (the
pass threw, the process stopped, the post-pass backstop read failed, or the reconcile itself
failed), the verdict was gone: the next pass found the link unaccounted and resolved the request
paid with nothing moved.

What changed:

- Split amounts must be canonical positive decimal strings below 2^256, and a coin intent's coin
  id must be lowercase even-length hex, with or without a split. A coin intent must name at least
  one leg (a direct leg or a split); no writer emits one with none. `amount` stays type-checked only, since the send path writes
  it verbatim and accepts leading zeros.
- Every source a coin intent still has to spend must carry its coin, read from the source's blob
  before any leg runs (the check a whole intent's source already had). An intent with one that
  does not is reported `failed` and left open, with none of its legs run.
- Each intent is planned inside its own failure boundary. One that cannot be planned is reported
  `failed` and left open: never executed, aborted or completed, and its sources are not touched.
  It is logged once per facade.
- When the batched source read is refused over one id (a 4xx other than 408/425/429, or one blob's
  download failed), each intent's sources are read again on their own, so only the intent that
  named the bad id fails closed. The refusal's `Retry-After` reaches the heartbeat. A refusal that
  carries one is not re-read per intent, and the per-intent re-reads stop at the first answer that
  carries one, so a server that asked to back off gets no further blob-url reads that pass. An
  outage (a network error, a 408/425/429 or a wallet-api 5xx) is not re-read per intent either, and
  the re-reads stop at the first such answer, so a pass sends no more than one extra request into
  it; the intents left unread fail closed until the next pass. The rest of
  the pass still runs, so intents that need no source read, the reconcile and the journal replays
  still send their requests.
- A pass that throws after reading the backstop keeps its verdicts and reports every intent it
  had not judged as `failed`, so the payment-request reconcile still runs and treats them as open.
- A cancel answered `404 NOT_FOUND` keeps its tombstone until the reconcile has applied its
  `conflicted` verdict: the converger removes it only after the reconcile resolves and no settling
  link names its transferId, in memory or in a fresh read of the journal. A reconcile can resolve
  without applying the verdict (a settling journal that failed open to empty, or a cleared link
  whose write failed), so resolving alone is not enough. A pass that does not get that far leaves
  the tombstone, and the next pass aborts it again, gets the same `404` and reports it
  `conflicted` again. Only the first of those reports counts as progress, also when a pass between
  them could not abort it (a network error or a 5xx), so the heartbeat backs off to its cap
  instead of retrying such a tombstone every 5 s. The settling journal now drops a link from memory only after its removal
  is on disk, so a failed write is retried by the next reconcile instead of waiting for a
  restart. The kept tombstone drops the shortfall rows it handed
  back, so `pendingTransfers()` lists them and a remainder already paid is never owed again.
- The journal check refuses to answer while a settling-link write (a new or updated link) is queued
  or running, so a
  link to the tombstone that `pay()` queued behind a stalled write keeps the tombstone for that
  pass. It also refuses while any `pay()` is in flight: one whose send already failed may not have
  queued its link yet. Without either, the tombstone could go first, and the next pass resolved
  that link paid. A `pay()` links only its own send's transferId, so one that starts after the
  answer cannot name the tombstone.
- A payment request the server already resolved (paid on another device, declined or expired)
  stays so when a `conflicted` or aborted verdict finds its link. Before, the link could still be
  in memory (its removal not yet written, or failed), and the request went back to `pending`, so
  `pay()` could pay it a second time. A clean `send()` failure no longer re-opens a request the
  server resolved while the send ran.
- A device still on 0.19.0 or older keeps stopping on such an intent; the fix reaches each device
  only when it upgrades.

How it was verified: `tests/unit/payments-v2/resume-unplannable.test.ts` (every refused form,
the domain boundaries, server-faithful `blob-urls` refusals, the reconcile and the partial-report
cases, and a never-stored cancel across a skipped reconcile, a failed post-pass backstop read and
a failed reconcile, and a real settling journal whose read failed open or whose cleared link
failed to write, each followed by a restart that must not resolve the request paid, and the
heartbeat backing off while such a tombstone is kept, its abort failing on every other pass
included, a link to it queued behind a stalled journal write or not yet queued by a `pay()` still
in flight, and a failed strip of the rows it handed back; a batched source read the network, a
wallet-api 5xx, a hop's 502 or a 408 failed, read once and not per intent), `tests/unit/payments-v2/never-stored-cancel.facade.test.ts` (the same never-stored
cancel through the composed facade, whose own settling links keep the tombstone),
`tests/unit/payments-v2/requests.test.ts` (`linkedTransferIds`, a link write queued behind a
stalled one, and a server-resolved request that a reconcile or a clean send failure must leave
unpayable),
`tests/unit/payments-v2/resume-isolation.test.ts` (a planning failure that
validation does not name), and new mutation probes. The live staging case with a crafted foreign
intent beside a keep-open send is `tests/e2e/payments-v2-vertical.staging.e2e.test.ts`
(`-t '#840'`).

### Fixed (money) — a failure after the inclusion proof matched is never a clean failure (#839)

What was wrong. Once a transfer, burn or split burn had a proof that match-verified, the steps that
realize it (building the certified transaction, applying it to the token, wrapping the result, and
for a split encoding the burn checkpoint) could still throw a raw error. For a send (a direct
transfer leg or a split), the payments machine read that as an ordinary failure with nothing
certified, aborted the intent and, once the abort was confirmed, reported the send clean.
`payments.burn()` does not run through that machine: its journal already kept every non-conflict
failure live and replayed it under the same burnId, so a burn was never aborted or stranded.

Consequence, for sends. The spend was on chain, but no recipient blob and no checkpoint existed, and the
aborted intent never resumed, so the value was stranded. The send reported
`transfer:updated{status:'failed'}`, its source went back to selection, and a linked payment request
became payable again. Next to a leg that conflicted, the attempt was reported as a clean
`TRANSFER_CONFLICT`, and the full amount was re-planned under a new transferId on top of the
certified leg. Across devices, another device could resume the still-open row before this device's
abort was confirmed and deliver the leg while this one re-sent: a double pay. Reaching this needs
the token's own verification to disagree with the proof wait's, and it is not known to have happened.

What changed:

- `engine.transfer()`, `engine.burn()` and `engine.split()` now reject a failure after a matching
  proof with `ProofUnconfirmedError` (`CERTIFICATION_UNCONFIRMED`, the original error as `cause`),
  and a split checkpoint that cannot be encoded with `CheckpointPersistFailedError`
  (`CHECKPOINT_PERSIST_FAILED`), the same error a checkpoint that could not be stored already gets.
  Both are keep-open: the intent stays open with its sources reserved, `send()` rejects
  possibly-committed with its `transferId`, and the convergence pass realizes the same spend under
  the same transferId. For `payments.burn()` the visible change is the reported `errorCode`
  (`'CERTIFICATION_UNCONFIRMED'` where it was `'UNKNOWN'`) and `error`, which now reads
  `Burn certification failed: certified on chain but not realized; resume under the same id` where
  it was the raw error's message.
- After a split checkpoint is stored, rebuilding the burnt token re-encodes the burn transaction and
  the burnt token. A failure there is now `SplitCheckpointLostError` (`SPLIT_CHECKPOINT_LOST`,
  keep-open, the original error as `cause`), like the other steps of that rebuild, where it was a
  raw error the machine aborted. That code therefore also covers a transient re-encode failure:
  the checkpoint is intact, no mint was submitted, and resume completes the split.
- The engine contract is written down in the `ITokenEngine` doc (`token-engine/engine.ts`, shipped
  in the `./token-engine` type declarations): `transfer`/`burn`/`split`
  reject with an untyped error only when the call submitted nothing, or for a proven-clean submit
  reject. `mint` and `mintDataToken` are unchanged and may still reject untyped after
  certification, so their callers journal first and replay under the same id.
- No type, signature or error code was added. Both codes were already in
  `isPossiblyCommittedSendOutcome()`'s set.

How it was verified:

- `tests/unit/token-engine/post-proof-keep-open.test.ts`: the real engine with each realization
  step failing once after the proof (transfer, including the wrap of the realized token, burn,
  split with and without a checkpoint store,
  checkpoint encode, re-encoding the burn transaction or the burnt token after the checkpoint is
  stored); each asserts the typed error and that the source is spent, then re-calls under the same
  transferId and checks the realized token or split outputs;
- `tests/unit/payments-v2/machine-post-proof.test.ts`: `TransferMachine` over the real engine for a
  direct leg, a direct leg beside a conflicting one, and a split; none is aborted or reported clean.
  For the direct leg and the split, resume then delivers and closes (the split also applies the
  change);
- `tests/aggregator`: a direct `engine.transfer()` whose `Token.transfer` fails once after a real
  aggregator-go certified it; the burn and split paths run only against `TestAggregatorClient`;
- mutation probes that unwrap each `realizeCertified` call, hoist the transfer's or the split burn's
  `toCertifiedTransaction` or the transfer's `wrapToken` out of it, move the checkpoint encode out
  of the persist gate, unguard
  either re-encode in the checkpoint rebuild, or rethrow the raw error from either wrapper.

### Fixed (money) — SENT history is posted beside the apply, never gated on the close (#842)

What was wrong. A non-partial send posted its SENT history record only after
`POST /v1/intents/:id/complete` succeeded, on `send()`'s close tail and on the resume path. The
inventory apply that runs before `complete` already completes an unflagged intent on the server,
so after it no convergence pass lists the row again: the next pass removes its local entry and
records nothing. A `complete` that failed after a good apply lost the SENT row for good, and so
did an apply that committed on the server but whose answer never arrived (a lost response, or an
app that stopped while waiting).

Consequence. `history()` and `pendingTransfers()` were both empty for a payment that had left the
wallet. A caller following the documented re-pay check (look in both before paying a request again
after a restart) could pay twice.

What changed:

- Once the legs have settled (every leg certified, or for a partial the certified legs beside the
  conflicted ones), the SENT record is built locally from the certified blobs, kept in a local SENT
  outbox, and its POST is issued BEFORE the inventory apply, so it is already on its way when the
  apply commits. Neither
  the apply's answer nor the close waits for the POST or gates it, on `send()` or on the resume
  path (so also in a `send()` that converges a conflicted leg in-process): the outbox below
  re-posts a record that does not land, so a history endpoint that never answers holds back no
  apply, `complete`, `send()` or convergence pass, and a resumed apply or close that fails is
  reported at once, with its `Retry-After`. The recorded amount is still what settled, never the
  plan.
- The SENT outbox (`STORE_KEYS.sentOutbox`, `sent-outbox` in the per-address scoped KV) is new
  durable client state. A record leaves it once its POST is recorded, or refused for good (a 422 in
  wallet-api's typed envelope, or a 413 from any hop); a 401, 403 or 404 keeps it, since a later
  session or route may accept it, and so does a transient failure or a POST the process never
  finished. Every convergence pass re-posts what it keeps. The re-post runs beside the pass, and a
  record has one POST under way at a time, whether the send, a resume or a re-post issued it, so a
  history endpoint that never answers holds no convergence and a resumed send is posted once. A
  record kept by a send wakes an idle heartbeat, and every attempt, a later resume's included,
  carries the time the record was FIRST kept, so a send recovered hours later still lands in history
  at its own time. A stopped facade makes no outbox write: a POST answered after `stop()` leaves its
  record for the next facade on that address to re-post, and `stop()` never waits on the history
  endpoint. A kept record is not a pending transfer: `pendingTransfers()`, source reservations and
  payment-request links ignore it. An older client ignores the key, so after a downgrade a kept
  record is not re-posted.
- A failed resume close still reports the intent failed and carries its `Retry-After`. A history
  failure, a history hook that throws, or a recipient blob the history read cannot decode still
  never fails a send or a resume.
- Behaviour changes for integrators:
  - a SENT row can now be in `history()` while the same transfer is still listed in
    `pendingTransfers()` (a send that rejected `SEND_SYNC_PENDING` after its legs certified). Do not
    read a SENT row as "settled";
  - `history:updated` for a send can now fire before `send()` resolves and before
    `inventory:updated`;
  - an intent whose apply keeps failing re-posts its SENT record on every convergence pass. The
    server deduplicates the record by `transferId`, but each post emits `history:updated` with a
    freshly generated entry `id` that `history()` never serves;
  - a SENT row is still best-effort, but a failed POST no longer loses it: the outbox re-posts it
    until the server records it. A row can still be missing (the outbox could not be written, or
    the sending device never runs again), so a missing row does not prove that nothing was sent. The row records what certified on chain, whether or not the mailbox deposit has
    landed yet (a send resolving `'confirmed'` with `deliveryPending: true` is posted too); a
    partial send's row records only the certified part, and the remainder is recorded under its
    own transferId when it is paid.

How it was verified: machine-level tests in `tests/unit/payments-v2/sent-history.test.ts` (a
failed close, a lost apply answer, and a process that dies the moment the apply is issued, over
one leg and two, on `send()` and on resume; a settled partial; a deposit still owed; a hung, a
rejecting and a synchronously throwing history hook; a failed resumed apply reported at once while its POST
hangs; nothing posted while a leg is unsettled; an undecodable blob; no record for a clean
failure; a resumed close that fails while the POST never answers; and the SENT outbox: a process
that dies at the apply taking the in-flight POST with it,
on `send()` and on resume, a failed POST beside a successful apply and close, a re-post that
throws, one that never answers, an unreadable payload, a transfer still in process, the
heartbeat predicate, a pass that leaves alone a record its own attempt kept, the kept time on a
re-post and on a later resume, the heartbeat a kept record arms, a stopped owner's late answer,
and an unwritable outbox; and, in `heartbeat.test.ts`, an idle wallet whose send's POST failed
posting the row in-session at the send time, and a POST answered after `stop()`), facade-level cases in `tests/unit/payments-v2/send-intent-unknown.test.ts` against the
real history store, including a whole-token send and a held send whose resume is the only writer
of its row, mutation probes for each ordering on both paths, and two cases run against the live
staging wallet-api (`-t '#842'` in `tests/e2e/payments-v2-vertical.staging.e2e.test.ts`): a
`complete` that answers 503 once after a good apply, and an apply whose answer is lost after the
server committed it, each leaving exactly one SENT row in the real `history()`, and a re-POST of
that record under a fresh entry id that the server deduplicates.

### Changed (breaking) — DIRECT:// is no longer a payment recipient; unused DIRECT helpers removed (#847)

What was wrong. A `DIRECT://` string is the wallet's Sphere Quests account id, yet `send()` and
`requests.create()` still accepted one as a recipient. It was resolved through a relay-supplied
identity binding, so the binding the relay returned decided who was paid. The docs presented it as
"the primary address", while money always locks to the recipient's chain pubkey.

What changed:

- `payments.send()`, `sendWholeToken()` and `sendCoinless()` reject a `DIRECT://` recipient with
  `INVALID_RECIPIENT` and the message "DIRECT:// addresses are no longer accepted as payment
  recipients; use the recipient's @nametag or chain pubkey". Matching ignores case, leading
  whitespace and a leading `@` (`@DIRECT://…`). The refusal comes before any lookup, reservation,
  blob read or intent PUT; it carries no `transferId`, `isPossiblyCommittedSendOutcome()` is
  `false`, and `transfer:updated{status:'failed'}` fires as for an unresolvable recipient.
  `prewarmSend()` for such a recipient reads nothing.
- `payments.requests.create()` resolves `{ success: false, error }` with the same message, without
  a lookup or a server call.
- ConnectHost refuses a `DIRECT://` `to` on the `send`, `payment_request` and `send_nft` intents with
  `INVALID_PARAMS` (-32602) and the same message, before `onIntent` and before any auto-approve
  handler. The `dm` intent is unchanged.
- New exports (package root and `./payments-v2`): `isDirectAddressRecipient(identifier)` and
  `DIRECT_RECIPIENT_REFUSED_MESSAGE`, so a UI can refuse the input before it calls the SDK.
- Removed, with no caller in the SDK or its consumers: `parseAddress`, `isValidAddress`,
  `isValidDirectAddress`, `normalizeAddress`, `addressesMatch` and the `AddressType` /
  `ParsedAddress` types (the whole `core/address.ts`, including its unexported `DIRECT_PREFIX`);
  `getAddressStorageKey`; and `ITokenEngine.deriveIdentityAddress`, which hashed the raw chain pubkey
  and so returned a different string from `sphere.identity.directAddress`. A class that implements
  `ITokenEngine` and keeps the method still compiles; an object literal typed `ITokenEngine` must
  drop the property (TS2353, excess property), and a caller of it no longer compiles.

Kept, byte-stable, for Quests sign-in: the derivation (`deriveDirectAddress` on `./token-engine`,
fed `getPublicKey(SHA256(privateKey))`), `sphere.identity.directAddress`,
`TrackedAddress.directAddress`, the `identity:changed` payload, Connect
`PublicIdentity.directAddress`, the identity binding's `direct_address` field,
`sphere.resolve(<66-hex chain pubkey>)` returning `PeerInfo.directAddress`, `signMessage` /
`verifySignedMessage` / `recoverPubkeyFromSignature` and the Connect `sign_message` intent, and
`addressId` / `getAddressId`. `sphere.resolve('DIRECT://…')` and DMs to a `DIRECT://` peer keep
working and are deprecated; a later phase of #847 refuses them.

**Migration.** Pay a `@nametag` or the recipient's 66-hex chain pubkey. A UI that offered a
`DIRECT://` recipient field stops offering it; a dApp that sent `to: 'DIRECT://…'` gets -32602. On
`payment_request` such a dApp needs the payer's `@nametag` for now: the Sphere wallet prefixes a
66-hex `to` with `@`, which turns it into a Unicity ID lookup that fails.

Verified by `tests/unit/payments-v2/direct-recipient.test.ts`, `tests/unit/connect/direct-recipient.test.ts`,
`tests/unit/transport/identity-binding-quests.test.ts` (the real nostr-js-sdk builders still write
`direct_address` and `public_key`, and `resolve(<chain pubkey>)` reads it back), mutation probes
`direct-recipient-*`, and a staging case in `sphere-paymentsv2-wiring.staging.e2e.test.ts`.

### Fixed — a named spend or burn refused while spending is paused is a clean failure (#838)

What was wrong. Until the SDK has confirmed which tokens the transfers still converging hold (before
payments start, after an address switch, and for as long as an open transfer's record cannot be
read), every spend is refused. `send()` refused with `SEND_INSUFFICIENT_BALANCE`, but
`sendWholeToken()` and `sendCoinless()` refused with `SEND_SYNC_PENDING` and no `transferId`
(message `Cannot spend yet: …`), and `burn()` returned `errorCode: 'SEND_SYNC_PENDING'`.

Consequence. Nothing had been reserved, recorded or sent, yet `isPossiblyCommittedSendOutcome()`
returned true for the refusal, so `transfer:updated{status:'failed'}` was not emitted. A wallet that
follows the possibly-committed contract showed a token that never moved as still going out, and
told the user not to send it again. Since #835, `SEND_SYNC_PENDING` also means "held, sent
automatically", which made the refusal more misleading.

What changed:

- `sendWholeToken()` and `sendCoinless()` refuse with `SEND_INSUFFICIENT_BALANCE`, the same code
  and message `send()` gives in that state. The `Cannot spend yet: ` prefix is gone.
  `isPossiblyCommittedSendOutcome()` is false for it, the error carries no `transferId`, and
  `transfer:updated{status:'failed'}` now fires for it (and `transfer:failed` through the Connect
  compatibility adapter), as it already did for `send()`.
- `burn()` refused in that state returns `errorCode: 'SEND_INSUFFICIENT_BALANCE'`, with nothing
  journaled.
- Every `SEND_SYNC_PENDING` the SDK raises now carries `err.transferId`.

How it was verified: facade tests in `tests/unit/payments-v2/pinned-balance.test.ts` (a restart over
an open transfer whose record does not decode, where both whole-token verbs refuse cleanly and
leave no PUT, backstop entry, pending row or reservation behind; the same code and message as
`send()`; a refusal before start, then the same send succeeding once started), a burn test in
`burn.test.ts`, and mutation probes on both refusal paths.

## [0.19.1] - 2026-10-16

### Fixed — `@nametag` and `DIRECT://` resolution never chooses between competing claims (nostr-js-sdk 0.6.1)

What was wrong. Resolution in nostr-js-sdk 0.6.0 counted every binding event the relay returned for
the queried hash, including bindings for a different identifier, and among unmarked bindings fell
back to the earliest `created_at`, which the publisher chooses. Either could resolve a nametag or
address to a key other than its owner's.

What changed. nostr-js-sdk is bumped to 0.6.1. A nametag lookup counts only bindings whose `d` tag
is the name hash; an address lookup counts only events that carry the address tag and ignores the
UNIP-01 marker. An identifier claimed by more than one author resolves to `null`, so a send to it
fails with `INVALID_RECIPIENT` as for an unknown one; a single legacy (unmarked) binding still
resolves. `registerNametag()` refuses a name that another author claims, including a contested one.

Known gap. `isNametagAvailable()` returns `true` for a contested name, because it resolves to
`null`; `registerNametag()` then refuses it.

## [0.19.0] - 2026-10-14

### Fixed (money) — a send that may have moved money is never reported as a clean failure (#835)

What was wrong. When `PUT /v1/intents` failed with anything other than a 422, the payments facade
still converged the attempt in-process. It certified and delivered the legs although the wallet
service held no intent row, then rejected with the resulting `404 unknown intent`, or with the
split leg's `GET /progress` 404. Three other cases surfaced their raw error the same way:

- a multi-leg send whose later leg failed with an ordinary error after an earlier leg was
  delivered;
- an in-process convergence that failed after delivering (a 5xx on complete, a failed shortfall
  write, a gateway error while re-certifying a leg);
- a conflict that masked a delivered leg's unconfirmed re-certification.

Consequence. `isPossiblyCommittedSendOutcome()` returned false, `transfer:updated{status:'failed'}`
fired, and `requests.pay()` made the request payable again. A caller following the documented
contract paid the recipient twice.

What changed:

- No chain operation runs before the intent PUT answers wallet-api's bodyless `204`; any other
  2xx (a gateway's fixed response or a misroute may answer without forwarding) proves nothing, and
  the same holds for confirming a cancel. A failed PUT is re-sent with the same stored bytes. A send
  the service provably refused fails clean whenever no ambiguous answer came before it: a 413 from
  any hop (whoever receives the body answers it while receiving it), a 422 only in wallet-api's
  error envelope (an untyped one may come from a hop that forwarded the request first) — either
  judges the bytes themselves, and the same bytes are all that is ever re-sent; any other 4xx only
  when it came twice in wallet-api's typed error envelope with nothing ambiguous before it. Any
  other untyped 4xx (a proxy's page, a 422 included) proves nothing. A send whose PUT stays unconfirmed rejects `SEND_SYNC_PENDING` with its
  `transferId` and is sent automatically, under the same transferId, once the service confirms the
  intent; every resume pass re-persists the hold when only memory had it. A 413/422 on a held send's
  re-PUT ends the hold only when its row completed on another device (as paid): the PUT that went
  unconfirmed may still land, so a missing or aborted row keeps it held, its request `settling`.
- Every failure after a leg certified is possibly-committed with its `transferId`. A shortfall is
  durable before any inventory apply. A clean report now also requires that nothing on this device
  can later execute the intent (no ambiguous PUT answer, no epoch re-seed that started during the
  attempt or is still re-PUTting when it fails) and, when it was cancelled, that the service
  confirmed the cancel: an abort's `204` counts only once the aborted listing shows the row,
  because an abort of a row another device already completed is a no-op `204` too. A failed attempt
  that cannot meet that is reported `SEND_SYNC_PENDING` with its transferId, and one completed
  elsewhere (in neither the aborted nor the open listing) is later resolved paid, never made
  payable again. The convergence heartbeat honors a `Retry-After` that any single intent's answer
  carried during a pass (a held send's re-PUT included), not only one that failed the whole pass. A
  partial send applied but not closed now also arms the convergence heartbeat, so
  an idle wallet closes it without a `resumeNow()`.
- A convergence pass treats a send in process at any moment of the pass, including one started
  after the pass listed the open intents, as running for the whole pass, so the pass never sweeps or
  resumes it. It reconciles payment links against the local intent store as it is after the pass,
  so a link whose send is held or being cancelled is never resolved paid; when that read fails, only
  the reconcile is skipped. A listener that throws (an `emit` that rethrows) is logged and
  can no longer turn a delivered send into a rejection.
- A later attempt that owns a partial send's remainder (`remainingAmount: '0'`) holds the send's
  earlier shortfall rows on its intent entry, one being cancelled included. Once it is proven not to
  run (a conflict on resume, or a cancel the service confirms), the rows come back and the remainder
  is owed again. A cancel the service confirms
  with `404 NOT_FOUND` (its row gone, as after a database restore) is reported conflicted, so a
  linked payment request becomes payable again, never resolved paid. So is a local intent whose row
  was aborted, by a cleanup whose removal failed or by another device: its held rows are owed again,
  where it used to be swept as completed and its remainder erased.
- Behaviour changes for integrators:
  - `SEND_SYNC_PENDING` also means "held, not sent yet": the send goes out automatically, possibly
    much later, and cannot be cancelled;
  - `SEND_SYNC_PENDING` also means "being cancelled": an attempt failed with nothing certified and
    the service has not confirmed its cancel. This device never sends it and `pendingTransfers()`
    does not list it; a payment request paid with it stays `settling` until the cancel is
    confirmed, then becomes payable again. Never send it again: until the cancel is confirmed,
    another device of the wallet could still complete it;
  - `PartialSendConflictError.remainingAmount` is `'0'` when a possibly-committed later attempt owns
    the remainder, one being cancelled included: until the service confirms that cancel, another
    device of the same wallet could still complete it, so nothing is owed yet. Once the cancel is
    confirmed, the remainder shows up in `pendingTransfers()` as a shortfall to re-plan; if the
    attempt completed elsewhere, it was paid. Residual (wallet-api#172): a device that certified a
    leg before the cancel landed may still deliver it;
  - the `sync:pending` attention code is no longer emitted.
- The backstop store gains two optional fields. An older client reads an entry flagged `intentPut`
  as an ordinary open entry and ignores `owes`, so a downgrade can lose a held remainder: an
  under-payment, never a double pay.

How it was verified:

- the new contract suite `tests/unit/payments-v2/send-intent-unknown.test.ts` (every observable
  outcome, including retries by a contract-following caller, the epoch restore and
  `requests.pay()`);
- machine, resume, restore, heartbeat and facade unit tests;
- the full mutation run;
- the live staging money e2e with injected intent-PUT failures.

## [0.18.1] - 2026-10-07

### Added — the token registry claims a coin for its issuing token type (#833)

Until now only a loaded plugin could claim a coin, so a wallet without the plugin trusted every
token carrying the coin id. Once the registry names such a coin, every client without the plugin
(sphere-cli, agents, other SDK consumers) would have shown a self-minted token carrying it under the
registry's name and icon, priced and spendable, since minting is permissionless.

A fungible registry entry may now carry `issuance: { tokenType }`, the only token type that may
issue its coin, and every wallet treats that coin as claimed whether or not it loads the plugin. A
token of another type carrying the coin is `refused`. A token of the issuing type is `pending` unless
a loaded plugin itself claims the coin for that type: with no policy for the type `verify` passes a
token minted with no reason at all, and a plugin's policy for the type judges only the coins that
plugin lists. Neither receive, the background check, `mintCustom()` nor a split's change trusts such
a token. Pending and refused holdings stay out of `assets()`, `tokens()`, prices, spending and
history, and are listed by `unverifiedAssets()` and `unverifiedTokens()`. An arrival is announced in
`IncomingTransfer.unverifiedTokens`, marked `'pending'` or `'refused'`. A wallet whose plugin claims
the coin behaves as before. When the registry names another type than a loaded plugin, the plugin's
claim is kept and the conflict is logged once. `mint()` refuses a claimed coin and `mintCustom()`
refuses one under a type other than its issuer, both before journaling, since such a token would be
refused for good. `issuance.tokenType` is read case-insensitively with an optional `0x`; one that is
still malformed, or that names a network's own coin (`NETWORKS[network].nativeCoinIds`, UCT on
testnet2), is dropped with one warning, so no registry edit can freeze UCT.

Registry claims are read live. The facade's `start()` waits up to 3 s for the registry's persistent
cache before anything is read, spent or received, and logs and goes on without the claims if the
read does not settle; a stale cache now still supplies its claims (not its definitions). Before a device's first registry load the coin is unclaimed, as before. Each verdict
records the issuer of every coin its token carries and stops counting when one of them moves, so a
claim change re-checks only the tokens of that coin and emits `inventory:updated`; the remembered
verified set keeps those issuers, so a restart keeps every verdict whose coins did not move. Sets
written by 0.18.0 carry no issuers and are checked once more after upgrade, a one-time cost of a
blob fetch and a `verify` per held token of a plugin-claimed coin; the set is still written with the
`tokenIds` 0.18.0 reads, so a rolled-back or older client on the same storage keeps working. A
remembered entry that is malformed is skipped with a warning, and a token whose blob cannot be
decoded is checked again with backoff rather than refused for good. `TokenDefinition` gains
`issuance`, and `TokenRegistry` gains `getIssuingTokenType()`, `getIssuanceClaims()`, `cacheRead()`
and `onDefinitionsChanged()`.

The registry no longer throws halfway through a file with a malformed entry, which had left the
lookup maps partly rebuilt and the new claims unapplied: the maps are built aside and swapped in
together, a malformed display field (a non-string `symbol`, an icon without a string `url`) is
dropped with one warning and the rest of the entry kept (`null` reads as absent), and an entry with
no `name` gets no definition while its claim still applies. The first entry to use
`issuance` is USDC.e on testnet2 (unicitynetwork/unicity-ids#10).

## [0.18.0] - 2026-10-02

### Added — mandatory issuance policies for plugin token types (#825)

A `TokenPlugin` can register `tokenIssuancePolicies`: the state-transition SDK's per-type issuance
check plus the coins that type alone may issue. A token of a policed type minted without its reason
now fails verification, where it used to pass because a missing mint reason skips every verifier.
A claimed coin counts, prices and spends only inside a verified token of its issuing type; other
holdings of it are left out of `assets()`, `tokens()` and history, and are read with the new
`unverifiedAssets()` and `unverifiedTokens()`, marked `unverified: 'pending'` or `'refused'`; a
refused arrival is announced in `IncomingTransfer.unverifiedTokens`, never in `tokens`. Tokens received, kept as change,
or custom-minted under the registered verifiers are trusted at once; other held tokens of a claimed
coin are verified in the background, and a change to the registered policies checks them again.

## [0.17.7] - 2026-10-01

### Added — Connect: a wallet can offer a network switch instead of a bare refusal

`ConnectHostConfig.onNetworkMismatch(dapp, ctx)` is asked when a handshake fails the network check,
before the dApp is answered, and the host waits for it (up to `handshakeDeadlineMs`, default 120 s).
The wallet answers `{ action: 'refuse' }` or, once the user has agreed, `{ action: 'switch', to }`
with `to.id` equal to the id of the network the dApp declared (the id is all the host compares).
`ctx` carries the wallet's network, the dApp's declared network, the wallet's own `origin`, the
client protocol and SDK version, and the deadline.

**The protocol is unchanged.** `SPHERE_CONNECT_VERSION` is still `'2.3'`, no error code was added,
and the dApp receives the same `INCOMPATIBLE_NETWORK` (4008) frame whether the user refused or the
wallet is about to switch. The only difference is that an accepted switch skips
`onConnectionRejected`, so the wallet does not paint an error beside the decision the user just
took. No dApp code has to change, but the timing does: once a wallet implements the hook, a dApp on
the wrong network no longer always gets an instant typed 4008, because the host waits up to 120 s
for the user while `ConnectClient`'s own handshake timeout is 30 s, so a user who takes longer than
30 s to answer leaves the dApp rejecting first with an uncoded `Error('Connection timeout')`, which
a dApp that branches only on `ConnectError.code` drops into its generic branch. Nothing retries a
4008: the dApp, or the user, handshakes again once the wallet has switched.

The hook is asked for the network check only: never for a protocol or SDK-floor refusal, for a dApp
that declared no network (or an `id` that is not a non-negative integer no larger than
`Number.MAX_SAFE_INTEGER`), when the wallet does not
know its own network, or for a silent or locked handshake. A throw, a rejection, a timeout, a wallet
that is locked when its answer is read, and an answer whose `to.id` is not the dApp's network id are
all refusals. The hook gets no abort signal, only `ctx.expiresAt`: a late answer is ignored by the
host but the wallet's own side effects still run, so a wallet checks `expiresAt` before acting.

If the wallet's own network id changes while the prompt is open (`updateSphere` to a Sphere on
another network, `setUnavailable()`, `destroy()`), the host sends the errorless empty refusal
instead of the 4008 and skips `onConnectionRejected`, whatever the hook answers: the comparison it
made no longer holds. `ConnectClient` does not retry on that frame. It rejects with a bare
`Error('Connection rejected by wallet')`, so the wallet must post `HOST_READY` afterwards or the
dApp must retry by itself.

`ctx.clientNetwork` is built from checked parts: `{ id }`, plus a `name` only when the dApp sent a
string of at most 64 characters. It is still text the dApp typed, so a wallet takes the network's
identity from `id` and labels it itself.

- `resolveSphereNetwork(id)` (new) looks a network up by its canonical id and returns the
  `SPHERE_NETWORKS` entry as a copy (typed `SphereNetworkEntry`), or `undefined`. Its `name` is typed as a key of both
  `SPHERE_NETWORKS` and `NETWORKS`, so it can be handed to a network switcher without a cast.
  `NETWORKS` cannot be inverted safely for this: `testnet` and `testnet2` collide on network id 4.
  It is exported from the package root and from `/connect`.
- The package root now also exports `SPHERE_NETWORKS` and the `NetworkInfo`, `SphereNetworkName` and
  `SphereNetworkEntry` types. `/connect` now exports the `SphereNetworkName`, `SphereNetworkEntry`,
  `NetworkMismatchContext` and `NetworkMismatchDecision` types.

### Fixed — `onConnectionRejected` reported the client's `silent` claim, not the effective one

`ConnectHost` forces a handshake silent while the wallet is locked and passes that to
`onConnectionRequest`, but it handed `onConnectionRejected` the raw `silent` flag from the message.
A warm lock keeps the snapshot identity, so a locked wallet gets past the cold-start check, reaches
the compatibility gate, and was told `silent: false`. A wallet that renders anything from that
callback rendered it while locked, which the forced-silent rule exists to prevent. `silent` is now
computed before the compatibility gate, and a refusal that waited on an `onNetworkMismatch` prompt
reads the wallet's state again when it is reported. So `silent` is `true` whenever the wallet is
locked when the refusal is reported, for a protocol, SDK-floor or network refusal alike (a lock that
lifted again before the prompt resolved reports `false`). The `onConnectionRejected` documentation
said `silent` meant an auto-connect attempt; it now says it is also true while the wallet is locked.

## [0.17.6] - 2026-09-22

### Fixed (wallet safety) — the Node file storage no longer writes an empty store over the wallet file (#811)

`FileStorageProvider` holds the whole store as an in-memory snapshot that only `connect()`
fills, and `save()` rewrites the entire file from it. Used before connect, it wrote that
empty snapshot over an existing `wallet.json`: one `set()` left a single-key file and a
bare `disconnect()` left `{}`, taking the seed and every `pv2g2:*` payment journal with
it. Reads were wrong the other way — `get('mnemonic')` answered `null` for a wallet that
was on disk, the same "storage looks empty" signal `Sphere.init` was hardened against in
0.17.4.

`get`, `set`, `remove`, `has`, `keys` and `clear` now read the file first if it has not
been read yet (one shared load, so parallel first calls do not race), and `disconnect()`
saves only what it loaded. Calling `connect()` explicitly stays the normal path and
behaves exactly as before; nothing about the connected provider changes.

This does not cover two `FileStorageProvider` objects over one `dataDir`, where each
still rewrites the file from its own snapshot (#771).

## [0.17.5] - 2026-09-21

### Fixed — `listWallets()` could hide a wallet and list a backup (#813)

Not in 0.17.4: it merged while that release was already building. The extension test was
case-sensitive, so a wallet file named with an upper-case extension (`Wallet.JSON`) was left out
although `createNodeProviders()` opens it; and the only backup guard was `type: 'sphere-wallet'`,
so the legacy flat export `importFromLegacyFile()` also reads was listed as an openable wallet.

## [0.17.4] - 2026-09-21

### Fixed (BREAKING, wallet safety) — an import never erases a wallet as a side effect (#801, #808)

`Sphere.import()` cleared the wallet already on its storage **before** it checked its own input, so
an import that was then rejected left the storage empty, or holding a master key the loader cannot
read back. Every input check now runs before anything on the storage is touched: `network` must be
a known network (with `walletApi: 'none'` it was not checked before the clear) and `password` must
be non-empty or omitted (both `INVALID_CONFIG`); a mnemonic must be valid BIP39, and the
`masterKey` an import without a mnemonic uses, with its `chainCode` when one is given, must be 64
hex characters (`INVALID_IDENTITY`). A wrong password
that CryptoJS decrypts to garbage now makes `importFromJSON()` report
`Failed to decrypt mnemonic - wrong password?` instead of `Invalid mnemonic`.

**Replacing a wallet is now explicit.** Over a storage that already holds a wallet, or a storage
object a live Sphere is using, `Sphere.import()`, `importFromJSON()` and `importFromLegacyFile()`
refuse with `ALREADY_INITIALIZED`, the code `Sphere.create()` uses for the same case, and leave the
wallet as it was. `importFromJSON()`, and `importFromLegacyFile()` for an `exportToJSON()` file,
return the refusal as `{ success: false, error }`; the other `importFromLegacyFile()` paths reject.
An import into a storage with no wallet needs no flag.

`SphereImportOptions.overwrite: true` replaces the wallet as before: the whole backing store is
cleared (on IndexedDB that is the database, wallets under other `prefix` values included) and the
live Spheres on it are destroyed. The clear still comes before the new wallet is brought up, so a
failure after the input checks (a storage reconnect, provider start-up, a taken `nametag`) does not
bring the old wallet back.

**A storage that cannot be opened is no longer taken for an empty one.** `Sphere.init()`,
`create()` and `import()` asked `Sphere.exists()` whether a wallet was stored, and `exists()`
answers `false` on any storage error. When the store failed to open for that check but opened for
the write (an IndexedDB open that times out once, then succeeds), `init({ autoGenerate: true })`,
`create()` and `import()` wrote a new seed over the stored one. They now reject with the storage
error. `Sphere.exists()` itself is unchanged. A custom `StorageProvider` whose `get()` throws for a
missing key, instead of resolving `null` as the interface requires, now makes these calls reject.

**Migration.** A flow that replaces a wallet on purpose, after the user has confirmed it, passes
`overwrite: true`. Any other caller now gets an error where it used to lose a wallet: import into
separate storage instead (another `walletFileName` or `dataDir` on Node, another `dbName` in the
browser).

### Added — `listWallets(dataDir)` for Node wallets kept side by side (#801, #808)

`@unicitylabs/sphere-sdk/impl/nodejs` exports `listWallets(dataDir)`: the wallet stores in one data
directory, one per `walletFileName` of `createNodeProviders()`, as `NodeWalletFile[]`
(`{ fileName, filePath, passwordProtected }`) sorted by `fileName`. It lists the `.json` and `.txt`
files that hold a stored seed (the keys `Sphere.exists()` reads), skips `exportToJSON()` backups,
and returns `[]` for a directory that does not exist. `passwordProtected` is `true` when
`Sphere.load()` needs the wallet's `password` to read the seed.

### Fixed — the Connect ESM entry points share one `ConnectClient` and `ConnectError` (#789, #790)

`@unicitylabs/sphere-sdk/connect`, `/connect/browser` and `/connect/nodejs` were three separate
bundles, and `/connect/browser` carried its own copy of `ConnectClient`, `ConnectError`, the
protocol constants and dead `ConnectHost` helpers. A dApp importing both `autoConnect` and
`ConnectError` got two classes: `err instanceof ConnectError` was false for every `autoConnect()`
error, and `const c: ConnectClient = (await autoConnect(...)).client` failed with TS2322. The three
entries are now built as one code-split ESM graph: shared modules live once in
`dist/connect/chunks/`, the entry files keep their paths, and `/connect/browser` no longer carries
any wallet-host code. The browser and Node transports import `connect/protocol` and `connect/types`
directly instead of the `connect` barrel.

`package.json` gains a `sideEffects` list naming every non-Connect bundle and the TypeScript
sources (so the SDK's own build output is unchanged — all 46 non-Connect dist files are
byte-identical); the Connect outputs are the only files left side-effect-free. The wallet host is
emitted as its own chunk, so esbuild, and any bundler that honours `sideEffects`, drops it from a
dApp that imports only client-side values (`ConnectError`, `ERROR_CODES`) from `/connect`; Rollup
and Vite already did. An `autoConnect`-only dApp goes from 18613 to 16049 bytes minified under
esbuild (6279 → 5340 gzipped); a dApp that also imports `ConnectClient` from `/connect` goes from
31529 to 15949 (7154 → 5312).

**New build warning, esbuild only, harmless.** A dApp bundled directly with esbuild now gets
`Ignoring this import because ".../dist/connect/chunks/chunk-XXXXXXXX.js" was marked as having no
side effects [ignored-bare-import]` — one warning per side-effect-only chunk import in the entries
it pulls in (two, for a dApp that imports both `./connect` and `./connect/browser`). It appears
because of the two halves of this change working together: code splitting makes esbuild emit bare
`import "./chunks/...";` statements in the entry files to preserve module evaluation order, and the
scoped `sideEffects` list above — which deliberately leaves the Connect outputs out — then tells the
consumer's bundler those statements can be dropped. That is exactly what the list is for, and
nothing is lost: the chunks named in the warnings hold declarations only (the `SphereError` class,
the permission-scope constants), and every module that actually needs their exports imports them by
name. The build still succeeds, the emitted bundle is correct, and Rollup/Vite print nothing.

**The `.cjs` outputs are deliberately unchanged in shape**: still one unsplit bundle per entry, so
a `require()`-based consumer still gets one `ConnectClient` per entry and `instanceof` across
entries stays false there. tsup can only code-split CJS by rewriting every chunk with sucrase,
which renames the exported classes to `_class`, changes class-field semantics and degrades the
`.cjs.map` files. No consumer loads the CJS Connect files today. The `.cjs` entries did shrink,
because the transports no longer pull the host in through the barrel.

Public API, `exports` map and every declaration file path are unchanged.

Intended behaviour changes: `err instanceof ConnectError` is now true across the ESM entries, and
the `autoConnect()` client shares `ConnectClient.prototype` with `/connect`, so patching or spying
on that prototype now affects it too. Code that relied on the two separate type declarations can
see new type errors (an `instanceof ConnectClient` else-branch narrows to `never`; a module
augmentation adding a required member now also applies to `autoConnect`'s types).

Still true: a process that loads Connect through both `import` and `require()` has two copies, and
so does a dApp whose dependencies bundle their own SDK — keep discriminating errors on `.code`.

### Documentation — the Connect guide matches the code again (#791)

`docs/CONNECT.md`, `README.md`, `docs/INTEGRATION.md`, `CLAUDE.md` and the Connect JSDoc. No code
behaviour changes. Corrected: samples that did not compile (`PostMessageTransport.forHost()` takes
a target and options; `WebSocketTransport` has `createServer`/`createClient` plus `start()`/
`connect()`, not `forHost`/`forClient`; `query`/`intent` return `unknown` and event handlers
receive `unknown`, so the documented destructures need explicit types); every client sample now
passes `network`, which is required at runtime; `ExtensionTransport` is marked legacy everywhere —
the browser extension is discontinued and no supported wallet answers it; the protocol version
in the README is 2.3, the client SDK floor is 0.14.1; both mainnet and testnet2 are live, with no
in-session switch; the intents table lists `send_nft`; the error table gains -32601/-32602/-32603
and marks 4005/4100/4101 reserved; a removed or unknown method answers `PERMISSION_DENIED` (4002),
or `WALLET_LOCKED` (4009) first when locked; the host intent deadline is 180000 ms and fires
`INTENT_OUTCOME_UNKNOWN` (4201); the compat adapter never re-emitted `invoice:*` / `swap:*`.

Two things the guide now says that it did not say before, both about the boundary of what this
repo can promise:

- **Running against the hosted wallet.** A dApp is loaded as a custom agent
  (`/agents/custom?url=…`), and its URL must be `https` **and publicly reachable**. Two separate
  gates: the CDN in front of `sphere.unicity.network` answers 403 to any request whose query string
  contains `localhost` or `127.0.0.1`, on every route, `https://localhost` included; and the wallet
  frames a custom tab only for an `https:` URL. Testing a local build against the hosted wallet
  therefore means an https tunnel. A wallet you run yourself has no CDN in front of it, so the
  first gate does not apply there, but the second is the wallet's own code: it still frames a
  custom-agent URL only when it is `https`.
- **Which claims are the wallet's, not the protocol's.** Rows like "reserved" (4005/4100/4101),
  -32602's meaning and `send_nft` answering -32601 describe the Sphere wallet as it stands today,
  and say so, with a pointer to the wallet source. Codes the SDK host itself sends are marked as
  the protocol facts they are.

Added an "Install & entry points" section: which subpath exports what — including the full
`./connect/nodejs` surface — the TypeScript setup dApps should use (`moduleResolution:
bundler`/`node16`, never tsconfig `paths` into `dist/`), and an exact statement of external
dependencies: `./connect` and `./connect/browser` have none, while `./connect/nodejs` loads `ws`
through a dynamic import in `WebSocketServerTransport.start()` and keeps it an optional peer
dependency.

### Documentation — every guide checked against the code (#773)

`README.md`, the quickstarts, `docs/API.md`, `docs/INTEGRATION.md`, `docs/CONNECT.md`, the feature
docs and `CLAUDE.md` were checked line by line against the code, and so was the JSDoc that ships in
the `.d.ts` files as IDE hover text. No runtime code changes. What the documentation now says:

- **Every entry point needs `walletApi` and `network`.** `Sphere.init`, `create`, `load`, `import`,
  `importFromJSON` and `importFromLegacyFile` compare `network` with `walletApi.network` as plain
  strings and fail with `INVALID_CONFIG` when it is missing or different (`importFromJSON`, and
  `importFromLegacyFile` for a sphere-wallet JSON backup, return that error's message as
  `{ success: false, error }` instead of throwing). The samples use one literal, `'testnet2'`, for
  the base providers, the `walletApi` config and `Sphere.init`; `'testnet'` has the same gateway,
  relays and token registry but is a different string, and the testnet2 wallet-api signs in only as
  `'testnet2'`. `walletApi: 'none'` still needs `network`. The shipped JSDoc no longer calls
  `network` "informational only" or lists the removed `dev` network.
- **`coinId` is the 64-hex coin id.** The samples passed the symbol `'UCT'`, which is not a coin
  id; they now look the id up with `getCoinIdBySymbol()` after `TokenRegistry.waitForReady()`.
- **What `send()` resolves and throws.** A resolved `send()` is sent: `status` is `'delivered'`, or
  `'confirmed'` with `deliveryPending: true`; it never resolves `'completed'` or `'failed'`.
  `isPossiblyCommittedSendOutcome(err)` is `true` for the six codes that must never be re-sent
  (`SEND_SYNC_PENDING`, `CERTIFICATION_UNCONFIRMED`, `CHECKPOINT_PERSIST_FAILED`,
  `SPLIT_CHECKPOINT_LOST`, `CHECKPOINT_TRUSTBASE_MISMATCH`, `SEND_PARTIALLY_COMPLETED`); the retry verb
  is `payments.resumeNow()`, and `payments.pendingTransfers()` lists what is still converging.
  `INSUFFICIENT_BALANCE` is never thrown. Errors thrown by the `./impl/*` bundles are a different
  `SphereError` class copy, so the samples read `code` structurally.
- **Payment requests.** `requests.create()` never throws and resolves `{ success, requestId?, error? }`;
  `pay()` and `decline()` are the user's choice, never automatic; `payment_request:updated` covers only
  requests you received. `pay()` links the request to its transfer after the send returns or throws,
  so a process that stops during `pay()` can list the request as payable again after a restart.
- **Seed storage.** With a `password`, the stored mnemonic is encrypted with CryptoJS AES-256-CBC
  keyed by OpenSSL `EVP_BytesToKey` (MD5, one iteration), not PBKDF2; without one it is stored as
  plaintext, not under a default key. There is no call to change the password, and `importFromJSON` /
  `importFromLegacyFile` store the imported mnemonic or master key without one, so that wallet loads
  without `password`.
- **Events.** `sphere.on()` handlers receive the payload itself (no `.data`); `transport:*` events
  are emitted on the Nostr transport's own `onEvent()`, not on `sphere.on()`; the `nametag:recovered`
  of the recovery done during `Sphere.init` has already fired when init resolves.
- **Signatures and return shapes.** `Sphere.create` / `load` / `import` resolve the instance, not
  `{ sphere }`; `importFromJSON` returns `sphere` and never throws; `getNametagForAddress()` takes the
  short `addressId`, not an index; `deriveAddress()` returns key material, not an address;
  `sendMessage(groupId, content, replyToId?)` and `fetchMessages(groupId, since?, limit?)`;
  `createNodeTrustBaseLoader(path, network)` needs its fallback network; the relay-management
  methods are optional members of `TransportProvider`, and `removeRelay()` only edits the
  configuration.
- **Setup.** `./impl/browser` ships no type declarations yet, and the README shows a declaration
  shim; `ws` must be installed for `./impl/nodejs` on every Node version; a Node script calls
  `TokenRegistry.destroy()` after `sphere.destroy()` to let the process exit; the mainnet wallet-api
  is live at `https://wallet-api.mainnet.unicity.network`; the `dmSince` init option does not take
  effect with the Nostr transport in this release; the CLI lives in `unicity-sphere/sphere-cli` and
  is not published to npm, and `npm run cli` now says so instead of printing an install command
  that fails.
- **Nametags.** Ownership follows UNIP-01: the SDK's bindings carry the `["L", "unicity:nametag"]`
  marker and resolution prefers the marked binding; `created_at` first-seen-wins is only the
  forgeable fallback for legacy unmarked bindings.
- **Connect.** A `sphere_subscribe` for one of the four auto-pushed wallet events is answered with
  success without attaching anything, not refused; `ConnectClientConfig.timeout` also bounds
  `connect()`, including the time the user takes to approve. `onLockedRequest` is not called for a
  refused handshake; `ConnectHostConfig.minSdkVersion` replaces the default floor rather than adding
  to it; `resumeSessionId` cannot resume a session in popup mode.

## [0.17.3] - 2026-09-17

### Added — messaging-only composition: `walletApi: 'none'` (#793)

A wallet that never touches money — a Nostr DM or group-chat bot — can now say so, instead of
standing up a full payments vertical against a backend it never uses. `Sphere.init({ walletApi:
'none' })` composes no money at all: no wallet-api session, no device registration, no wake
socket, no mailbox drain, no token engine and no `pv2g2:` key, at boot or on an address switch.
Identity, storage, `communications`, `groupChat` and `registerNametag` are unchanged — nametag
registration is a Nostr identity binding and never needed the vertical. **`network` is still
required**: it selects the token registry and the group-chat relays, and `Sphere.init` throws
`INVALID_CONFIG` without it; only the money composition is skipped.

The opt-out shares the `walletApi` field with the transport config, so "configured" and
"deliberately absent" cannot both be said. **Omitting `walletApi` still throws `INVALID_CONFIG`
with the message it always had**: the #515 fail-closed invariant is intact, and a dropped env var
must never read as a deliberate choice. A near-miss (`'None'`, `''`) is refused by name rather
than as a missing config, which would send the reader hunting an env var instead of a typo.

- `sphere.payments` throws the new `PAYMENTS_NOT_COMPOSED` — distinct from `NOT_INITIALIZED`,
  which is transient (init in flight, mid address-switch, destroyed) and would have a caller
  wait out a state that never resolves.
- `sphere.hasPayments` (new) reports whether this Sphere composes money at all, so a
  messaging-only wallet can branch without a try/catch. It is a composition-time property, fixed
  for the instance's life, not a liveness check.
- `NO_PAYMENTS` and the `WalletApiOption` type are exported for consumers who prefer the name to
  the literal.

The opt-out composes; it does not erase. A wallet that has moved money keeps its `pv2g2:` state,
and opening it with `'none'` resumes nothing — open intents stay open, sources still reserved on
the backend, until it is next opened with a config. Nothing is lost, but a wallet with transfers
in flight should not be flipped.

The three messaging e2e suites (`dm-nip17`, `messaging-e2e`, `dm-manual`) now compose this way
instead of standing up a fake money world to satisfy the gate. That also repairs `dm-nip17` and
`messaging-e2e`, which had been failing since #728: they pass `network: 'testnet'` while the fake
world declares `'testnet2'`, and that check is a string comparison, alias or not.

## [0.17.2] - 2026-09-15

### Added — `mint_nft` Connect intent and `nft:mint` scope (Connect 2.3)

A dApp can ask the connected wallet to mint one NFT to the wallet's own active address: the
`mint_nft` intent (`INTENT_ACTIONS.MINT_NFT`), params `{ content, sign? }`, result `{ tokenId }`.
The wallet mints it with `payments.mintNft`, signing as creator unless `sign: false`, and must ask
the user every time.

The intent requires its own scope, `nft:mint` (`PERMISSION_SCOPES.NFT_MINT`). Neither
`mint:request` nor `nft:transfer` grants it: a dApp approved to top up test coins or to move NFTs
must not gain the right to put the user's creator signature on content the dApp chose. For the same
reason `ConnectHost.setIntentAutoApprove` throws for `mint_nft`, and the host hands every `mint_nft`
to `onIntent` even when an auto-approve handler is registered for it.

Connect messages are JSON, so `content` travels in wire form: `NftContent` with every inline
`NftMedia.bytes` as standard padded base64. `@unicitylabs/sphere-sdk/connect` exports
`nftContentToWire` and `nftContentFromWire`, the types `MintNftIntentParams`,
`MintNftIntentResult`, `WireNftContent`, `WireNftMedia` and `WireNftMetadata`, and the `Nft*`
content types. `nftContentFromWire` checks shape only — exactly the fields of each kind, `null`
rather than an omitted optional field, only `media` or `link` in a media slot, canonical base64 —
and throws a `VALIDATION_ERROR` naming the offending field. Field values and the 1 MiB payload cap
are still checked by `payments.mintNft`. The connect entry still does not import
`@unicitylabs/state-transition-sdk`.

`ConnectHostConfig.onIntent`, and an auto-approve handler, may now return `error.data`. The host
relays it to the dApp as `ConnectError.data` under the code the wallet chose, `INTENT_OUTCOME_UNKNOWN`
included; before, the host dropped it. The host drops `data` only when it downgrades a channel code
(`WALLET_LOCKED`, `NOT_CONNECTED`) to `INTENT_OUTCOME_UNKNOWN` itself. A wallet uses it to name the
`tokenId` of a mint that failed after it was journaled and may still complete, answered with
`INTENT_OUTCOME_UNKNOWN`.

Connect 2.2 → 2.3 is additive, and the handshake gate compares MAJOR only, so no existing dApp is
cut off. A 2.2 host answers `mint_nft` with `PERMISSION_DENIED`, because no scope maps to it there.

### Added — NFT metadata standard: mintNft, nft/nfts reads, CBOR tags 39052–39055 (#785)

A coinless token can now carry a name, media, traits and a creator signature. The format is four
CBOR tags — `NftMetadata` (39052, ERC-721 field names plus `collection_id`), `NftMedia` (39053, an
inline file), `NftLink` (39054, a hosted file pinned by its SHA-256) and `NftSigned` (39055) —
specified normatively in `docs/NFT-METADATA.md`, with cross-SDK test vectors for the signed digest.

`payments.mintNft({ content, sign? })` mints to the wallet itself under the network's NFT vessel
token type (the new `NETWORKS[network].nftTokenType`, the registry's `non-fungible` entry), signed
as creator with the wallet's chain key unless `sign: false`. It is journal-first like `mint()`, in
its own `nft-mint-journal` store, and the journal holds the planned payload, salt and token type: a
crash after certification replays exactly those bytes instead of re-signing or minting a second
token. Invalid content, or a genesis payload over `NFT_MAX_PAYLOAD_BYTES` (1 MiB, the `NftSigned`
wrapper included), returns `{ success: false, error }` before anything is journaled or minted:
wallet-api refuses an oversize blob only at upload, after the mint has certified, so a larger payload
would leave a certified token that can never be held. Link large files with `NftLink`. The mint's
history record carries `assets: []`.

`payments.nft(tokenId)` and `payments.nfts(tokenIds)` read held tokens as
`NftView { tokenId, content, creator, signature }`; the batch read fetches all cache misses in one
batched read, and readings are cached per address. Reading is display-only: an unrecognised payload
is `null` (absent from the `nfts()` map), never a throw and never a refusal. `signature` is `valid`
only for a low-s signature whose recovered key is `creator`, over a digest in the yellowpaper
genesis-commitment layout that binds the token's network, GENESIS recipient, token id and token
type — so a transfer never invalidates it, while a payload copied onto another token, minted under
another token type, or front-run to another first owner, reads `invalid`. `creator` is the key the
payload claims, authenticated only when `signature` is `valid`, and a `valid` signature is
attribution only: it does not show that the signer is recognised or that a collection authorized
the issue.

`NftMetadata.collection_id` (1–64 bytes, even-length hex in the API) is an optional stable
identifier of the collection the item claims; nothing verifies it. An `NftLink` whose media type is
`NFT_DOCUMENT_MEDIA_TYPE` (`application/vnd.unicity.nft+cbor`) points at a hosted metadata
document. It is allowed only as a token's content, never as `image` or `animation_url`, and
`parseNftDocument` reads the linked file, which must be exactly one `NftMetadata` or `NftMedia`
item.

The codec (`encodeNftContent`, `parseNftPayload`, `parseNftDocument`, `isNftDocumentLink`,
`verifyNftLinkContent`, `NFT_DOCUMENT_MEDIA_TYPE`, `NFT_METADATA_TAG`, `NFT_MEDIA_TAG`,
`NFT_LINK_TAG`, `NFT_SIGNED_TAG`), `NFT_MAX_PAYLOAD_BYTES` and the NFT types, `NftSignatureContext`
included, are exported from the package root and `./payments-v2`; `./token-engine` adds
`encodeNftSigned`, `nftSignedDigest(context, payload)`, `verifyNftSignature(signed, context)` and
`NFT_FORMAT_VERSION`.

The v1 layout changed before release. The pre-release builds `0.17.2-dev.1`, `0.17.2-dev.2` and
`0.18.0-dev.1` wrote an eight-field `NftMetadata` and signed an earlier digest. Read by this
release, such an `NftMetadata` is not recognised, and a signature they wrote over an `NftMedia` or
`NftLink` reads `invalid`. The `mint_nft` wire form in `0.17.2-dev.2` has no `collection_id`:
`nftContentFromWire` refuses a `metadata` object without one, and that build refuses one that has
it, so a dApp and its wallet move off it together.

For implementers: `ITokenEngine` gains two required members, `buildNftMint` and `readNft`, and
`PaymentsFacadeDeps` gains a required `nftTokenType`. A custom engine, or code that composes
`PaymentsFacade` directly, must supply them; `Sphere.init` fills `nftTokenType` from the network.

### Fixed — blob reads naming more ids than wallet-api accepts in one request

`WalletApiStoragePort.getBlobs` put every id in one `blob-urls` request. wallet-api refuses a
request naming more than `PAGE_LIMIT` unique ids (1000 by default) with 429 `QUOTA_EXCEEDED`, and
nothing retries it, so a read that large failed every time — `nfts()` over a large coinless holding
is the first caller to make one routinely. `getBlobs` now asks for at most 100 unique ids per request
and fetches each batch before presigning the next.

### Changed — a new group's id ends in a random part (#787)

`GroupChatModule.createGroup` built a group's id from its name alone: lowercased, everything outside
`a-z0-9` removed, cut to 20 characters. A group created with a deleted group's name reused that
group's id, two users creating groups with the same name raced for one id, and a hidden group's id
could be guessed from its name, which the relay's "that group already exists" answer then confirmed.

The id is now a slug of the name, a hyphen, and 16 hex characters from `crypto.getRandomValues`.
Accents and apostrophes are dropped, every other run of characters outside `a-z0-9` becomes one
hyphen, and the slug is cut to at most 24 characters at a hyphen (`Café Crème` →
`cafe-creme-4246b140c1a07b52`). A name with no Latin letters or digits gives `group-` and the
random part. Where `crypto.getRandomValues` is missing, `createGroup` returns `null` instead of
falling back to `Math.random`.

Existing groups keep their ids, and joining by id or invite link is unchanged.

## [0.17.1] - 2026-09-11

### Changed — the whole-token verbs are named for what they move (#783)

`sendCoinless` moved a token whole, which has nothing to do with whether that token carries coins —
the name described the caller, not the operation. The verb is now
`payments.sendWholeToken({ recipient, tokenId, memo? })`, and the durable intent it writes is
`kind: 'whole'`.

`sendCoinless` REMAINS, and is not an alias: it is the same spend with one added refusal — a valued
source. Connect's `send_nft` routes there, and its `nft:transfer` scope must not be able to move
coins. Collapsing the two verbs would have made that scope a coin-transfer permission.

Nothing published in 0.17.0 stops compiling. `SendCoinlessRequest` is kept as an alias of
`SendWholeTokenRequest`, and `IntentPayload`'s whole arm accepts `'whole' | 'coinless'`: the intent
is durable SERVER state, so a 0.17.0 client may have left one open, and this client must still
resume it. New payloads write `'whole'`; `'coinless'` is normalized on read.

### Fixed — a second, diverging copy of `isCoinlessEnvelope` (#783)

`receive/Receive.ts` carried its own copy of the envelope test instead of the one in
`token-engine/value-envelope.ts`. Two definitions of "is this token coinless" can disagree, and the
one on the receive path decides whether an arrival is announced as coinless — the classifier is now
imported, so there is one answer.

## [0.17.0] - 2026-09-11

The API names below are 0.17.1's. 0.17.0 shipped this behaviour as `sendCoinless` /
`SendCoinlessRequest` / `kind: 'coinless'`; see [0.17.1] for the rename and what still compiles.

### Added — coinless tokens (#777, #781; wallet-api#140/#141/#147)

`payments.coinless(): CoinlessToken[]` and `payments.tokenData(tokenId): Promise<Uint8Array | null>`.

A token whose genesis data carries no value envelope names no coin — an NFT. `tokens()` skipped
every such entry, so it was held, verified, claimed and tombstone-recoverable, and shown nowhere.

The two reads are **disjoint**: an active inventory entry is in exactly one, so every existing
`tokens()`/`assets()` consumer is byte-identical and a coinless token joins no balance and no
coin-selection pool. It is deliberately not a `Token` — that type requires `coinId`, `symbol`,
`decimals` and `amount`, and filling them with `''`/`'0'` would put untrue values in fields
consumers sum or format. (#781 proposed widening `tokens()`; the divergence is recorded there.)

`tokenData()` is a call rather than a field: the genesis payload is an NFT's actual content, it is
unbounded, and blobs are lazy under server custody, so a list read must never carry it.

`tokenType` names the token's **class, not the instance** — every token of one kind shares a type.
Display metadata (`name`, `iconUrl`) is resolved onto the row from the registry the Sphere OWNS
(#767), so callers never reach for one: the process-global singleton is repointed by another
Sphere's init, which would retarget a second wallet on another network. `TokenRegistry` gains
`getTypeDefinition()`/`getTypeMeta()`, reading the token-type namespace — one registry file carries
both namespaces discriminated by `assetKind`, and the flat `getDefinition()` map cannot tell a type
from a coin id. An unrecognised type is legitimate and must never cause a token to be hidden.

`transfer:incoming` now names an arriving coinless token in a disjoint `coinless` field; it
previously mapped over assets, so such an arrival announced `tokens: []` and a UI listening for
arrivals saw nothing land.

### Added — transferring a coinless token (#777)

`payments.sendWholeToken({ recipient, tokenId, memo? })` moves a coinless token whole: one named source,
one direct transfer, never a split. A separate verb rather than a widened `send()` because the
addressing differs — `send()` selects sources to cover an amount and may queue for a combination,
`sendWholeToken` reserves the token you named and never queues, since nothing can free up that helps.

It is the SAME `TransferMachine`, durable intent, checkpoints, mailbox deposit and applyDelta —
one money path, with the spends diverging in exactly one function.

Two refusals, for different reasons. **`bare_collection`** is refused for everyone: those coins are
real but this SDK cannot decode them, so the move would happen while the history row could only say
`assets: []` — value gone, nothing accounted. The decoded blob decides that, never the mirror.
**`sendCoinless`** additionally refuses any valued source, because Connect's `send_nft` routes there
and its `nft:transfer` scope does not authorise coin transfers.

The `TransferResult` lists every asset the moved token carried, the same way `send()` does — a
whole spend takes the source's coins along, so reporting `tokens: []` would tell callers and
`transfer:updated` consumers that a send which moved real coins moved nothing. A coinless token
reports none: it has no amount in flight.

A proven conflict is **terminal** for a named source: #625's bounded re-plan exists to pick a
different source after a lost race, and a named token has no alternative.

The durable intent is discriminated by a REQUIRED `kind` on a still-`v:2` envelope. An ABSENT kind
reads as `'coin'` — a migration, not a guess, since it is the only shape written before #777; an
explicit unknown one is refused rather than executed under semantics it was never written for. A
whole intent names exactly one source and can never carry a split, re-checked on resume rather than
trusted across the decrypt boundary.

**Naming**: the SDK says *coinless* throughout (`CoinlessToken`, `coinless()`, `sendCoinless`),
matching wallet-api's spec rule. The Connect wire says *nft* (`send_nft`,
`nft:transfer`) because that surface is read by a human in a consent prompt, where "coinless" would
not communicate. "Token" is never used to mean "coinless token": coins are tokens too.

Connect 2.1 → 2.2: a `send_nft` intent with its own `nft:transfer` scope. Additive, and the
handshake gate is MAJOR-only, so no existing dApp is cut off. The scope is deliberately separate —
mapping it onto `transfer:request` would silently widen every dApp already holding that. Both are
named *nft* rather than *token* because coins are tokens too: `token:transfer` next to
`transfer:request` says nothing about which one moves what.

### Fixed — a corrupt value envelope no longer reads as "no value" (#778)

`isSpherePaymentData` was `try { decodeTag(d).tag === CBOR_TAG } catch { return false }`, and both
callers read `false` as "data token, no value". Since `decodeTag` parses the tagged body and asserts
exhaustion, a **valid** `SpherePaymentData` carrying one trailing byte, a truncated one, a
non-canonically encoded tag head, and a `tag(55799)`-wrapped envelope each rendered as `value = null`
— real coins shown as zero, silently, with no error surface. A balance has no other one: showing
zero is the outcome from which a user cannot tell "no coins" from "I cannot read the coins".

Replaced by a structural classifier (`token-engine/value-envelope.ts`) ported from wallet-api's §8.2
step 6, reading the outer major type and the tag head alone. `SphereToken` gains `valueEnvelope`,
which distinguishes *why* `value` is null: `none_*` is genuinely coinless, `bare_collection` is the
bridged dialect this SDK does not decode (so zero means "cannot read", not "carries none").

Two fail-closed guards, both before any chain op: `split()` refuses a source whose value cannot be
read (it previously died inside the SDK with a bare `CborError` naming neither token nor cause), and
`mintDataToken()` refuses opaque bytes classification cannot frame — that check runs *before* the
mint, because `wrapToken` runs after certification and would otherwise strand an on-chain token.

### Fixed — history can record a coinless movement (#780; wallet-api#142/#151)

`recordSent`/`recordMint`/`recordReceived` wrapped scalars unconditionally, so the only expressible
shape was a one-element array — `[{coinId: '', amount: '0'}]` for a coinless token, which wallet-api
refuses so there is never a second wire spelling of "no coin". All three now take the asset list
directly and post `assets: []`.

`History.post` logged every failure as retry-safe. A 4xx is a permanent shape refusal that no retry
can fix, and that indiscriminate swallow is what let a refused receipt vanish with no error surface;
the two are now named apart (408/429 stay transient). It still never throws into the money path.

### Changed (BREAKING, internal ports)

`RecordSentInput`/`RecordMintInput`/`RecordReceivedInput` take `assets: {coinId, amount}[]` in place
of `coinId`/`amount` scalars. `SphereToken` gains required `valueEnvelope` and `tokenType`.
`InventoryItem`/`InventoryItemWire` gain optional `tokenType`. These are internal to the vertical and
the token-engine port; no root-export type changed shape except the additive `CoinlessToken` and
`IncomingTransfer.coinless`.

## [0.16.0] - 2026-09-03

### Removed (BREAKING) — the Sphere lifecycle globals (#766)

`Sphere.getInstance()`, `Sphere.isInitialized()` and the root export `getSphere` are gone
(root exports 126 → 125). Hold the instance the entry point returns; `sphere.isReady`
answers the instance-level question. The consumer gate found zero users across every
sibling repo.

Not deprecated, because the defect survives deprecation: after a second Sphere was created
*and destroyed*, `getInstance()` returned `null` while the first was alive and serving money.

### Fixed — `clear()`/`import()` no longer destroy an unrelated wallet (#766)

Both keyed off the removed static rather than the storage they were handed, so
`Sphere.import({ storage: B })` destroyed a live wallet on storage **A**: identity nulled,
`payments` throwing `NOT_INITIALIZED`, providers disconnected, and every `sphere.on()`
handler dropped with no event and no error. They are now scoped by the **backing store** the
provider addresses, reported by a new optional `StorageProvider.backingStoreId` — the resolved
wallet path for `FileStorageProvider`, `dbName` + key prefix for `IndexedDBStorageProvider`,
the `Storage` object + prefix for `LocalStorageProvider`. Neither of the two obvious keys
works: `StorageProvider.id` is a class constant, so it collides every wallet in the process;
provider *object* identity is too narrow the other way — two providers over one `dataDir` are
distinct objects addressing one wallet.json, so it would have destroyed NEITHER of their
Spheres, leaving a live wallet over a KV that was just emptied. A custom provider that declares
no `backingStoreId` keeps per-object scoping, unchanged. The `exists(storage)` disjunct is
preserved — that is the storage-wipe contract consumers actually depend on.

`importFromLegacyFile` returned the wrong Sphere under an interleaved init, because
`importFromJSON` discarded the one it built; it is now threaded out (additive).

### Fixed — tracked addresses are merged, not clobbered (#766)

Every persist wrote the instance's whole snapshot, so a second Sphere's address switch
erased the first's entry from disk while its in-memory view still showed it. Now
read-merge-write, serialized per provider: union by index, greater `updatedAt` wins
`hidden`. Safe because there is no delete path. Deliberately **not** network-scoped — the
payload is network-agnostic (`deriveDirectAddress` takes no network) and the bug reproduces
with both Spheres on one network.

A stored `index` must now be a uint32. `deriveKeyAtPath` `parseInt()`s the path segment, so
a row with index `1.5` derived index `1`'s keys and impersonated a real address; and
`deriveChildKey` pads the child number to 8 hex digits, so anything above `0xffffffff`
emitted extra bytes. Such rows are dropped on read.

### Fixed — the `debug` flag was one-way, and `verification` was dropped (#766, #769)

`if (options.debug)` meant no later init could turn debug off; all four entry points now
honour an explicit `false`. `createNodeProviders` had the mirror-image bug — `?? false`
silently disabled a flag the consumer had set — and now only overrides when told to.

`Sphere.init` also never forwarded `verification` to `create`/`load`, so opting into the
worker pool at the documented entry point silently gave you the sequential verifier.

The logger stays process-global by design: most of its 370 call sites are in providers
constructed before any Sphere exists and shared between them.

### Fixed — teardown no longer leaves live work behind (#770)

Four defects of one shape: work spawned by a component outlived the component.

- **`setIdentity` orphaned the previous `NostrClient`** (`transport/`). It assigned the
  replacement to `this.nostrClient` *before* connecting, so a failed connect left the old
  client's sockets, ping intervals and auto-reconnect chain running and unreachable —
  `disconnect()` only ever reaches the field. `setIdentity` never touches `status`, so the
  caller's next retry orphaned another. The field now moves only after a successful connect;
  a failed connect disposes the replacement and leaves the provider on the working client,
  and a throwing `subscribeToEvents()` disposes the old one from a `finally`. Deliberately
  not "tear down both": `MultiAddressTransportMux` shares that client. Folds in the
  same-class timer leak in `connect()` — `Promise.race` does not cancel the loser, so the
  deadline timer pinned Node's event loop for the full timeout after the call returned.
- **`engine.dispose()` mid-verify never settled the batch** (`token-engine/`). The base
  SDK's `WorkerPool.dispose()` only `terminate()`s its workers; a dispatched task resolves
  solely from `worker.onmessage`, so `verify` hung forever. Reachable through
  `setOracleApiKey` → `PaymentsFacade.setEngine`. Disposal now **rejects** the in-flight
  verification, and that is load-bearing rather than stylistic: the only `engine.verify`
  caller in the money path turns a falsy verdict into a permanent mailbox rejection, so
  resolving `{ ok: false }` would have destroyed a **valid incoming token** because an
  api-key change happened to land mid-drain. A rejection leaves the entry unacked to
  re-list. `createWorker()` also refuses once disposed, so a late task cannot resurrect the
  pool. Only affects consumers who opt into `verification.createWorker`.
- **The mailbox poll drain was untracked** (`modules/payments-v2/`). `Receive.start()`
  spawned its 30 s poll with a bare `void drainOnce()`, so `PaymentsFacade.stop()` could
  return while a drain was still doing wallet-api I/O, verification, scoped-KV writes and
  `transfer:incoming` emission — and `destroy()` carried on underneath it. Both spawns now
  register with the existing quiescence gate. (The wake path was accidentally covered, but
  only because of subscriber ordering.)
- **A `switchToAddress` racing `destroy()` re-armed the wallet** (`core/`).
  `switchToAddress` checked liveness once and then awaited ~8 times, and `_initialized` is
  cleared *last*, so it could not mark "teardown has begun". Two live vectors: a switch
  rebuilt and reconnected the transport mux (`destroy()` leaves it null, which is exactly
  the condition to build one), and its stop/start pair — queued behind `destroy()`'s own
  stop on the lifecycle mutex — started a whole new vertical for an owner whose `destroy()`
  had already resolved. A destroyed latch, set as `destroy()`'s first statement, now gates
  both. A refused switch also no longer persists the address index it never finished moving
  to, which would have sent the next boot to the wrong address.

### Fixed — identity state no longer splits per bundle (#766)

`tsup` ships each subpath export as its own bundle with `splitting: false`, and ESM and
CJS duplicate it again — so class statics are per-bundle, not per-process. That made the
lifecycle fixes above incomplete at the entry-point boundary: a Sphere built through
`@unicitylabs/sphere-sdk` was invisible to a `Sphere.clear()` called through
`@unicitylabs/sphere-sdk/core`, which wiped the backing store and left the first Sphere
`isReady` over an emptied KV — the original #766 failure, one level out. The clear
generation split the same way, so an in-flight init in the other bundle also missed the
clear.

`LocalStorageProvider` had the same shape for a different reason: it minted its
`backingStoreId` tags from a module-level counter, so each copy gave its first unrelated
`Storage` object the tag `1` — two different stores, one id, and `clear()` erasing the
wrong wallet. Its read-merge-write serializer was module-local too, which is the
tracked-address lost update one level out.

All of it now lives in a versioned `globalThis` cell, the pattern `core/logger.ts`
already uses. The cell is non-enumerable, validated on read (a foreign value is refused,
not adopted), degrades to bundle-local rather than throwing if `globalThis` is frozen,
and holds only Sphere instances, `backingStoreId` strings and counters — never key
material. `IndexedDBStorageProvider` and `FileStorageProvider` needed no change: their
ids are intrinsic (`dbName` + prefix, resolved path), not counter-allocated.

No public API change.

### Changed — three refusals that used to be silent successes

Found by review of the fixes above; each turns a wrong answer into a typed error.

- **`saveTrackedAddresses` rejects a non-uint32 index** instead of writing the row and
  letting the next load drop it. The uint32 rule was enforced only on read, so a malformed
  index reached derivation — `deriveKeyAtPath` `parseInt()`s the path segment, so `1.5`
  derives index `1`'s keys — before anything noticed. Rows already on disk are still
  *filtered* rather than rejected: one corrupt stored row must not brick every later write.
- **`deriveAddress`, `switchToAddress`, `trackScannedAddresses` and address discovery throw
  `INVALID_CONFIG` for any non-uint32 index.** Previously only `switchToAddress` checked, and
  only for negatives. The guard sits at the one point every index reaches derivation
  through — the storage-layer refusal alone is too late, because `ensureAddressTracked`
  mutates the in-memory registry before persisting.
- **`Sphere.init` / `create` / `load` / `import` can reject with `STORAGE_ERROR`** when
  `Sphere.clear()` empties the store while they are building. An init is invisible to
  `clear()` until it publishes, so previously the KV was wiped and the init went on to
  publish a Sphere reporting `isReady` over nothing. Refusing is deliberate over serializing:
  `import()` clears internally (a per-store mutex would round-trip through itself), and a
  `clear()` blocked behind a slow bring-up is a worse outage than a loud refusal.

A fourth, in the transport: **a failed `setIdentity()` no longer half-applies.** Identity,
key material and the per-address dedup window are staged and committed with the client, so
a swap that fails leaves the provider entirely on the old identity — previously the old
client kept serving its old-address subscriptions under the *new* key. A caller retrying
after a transient relay failure therefore re-attempts the whole swap.

### Fixed — `checkNetworkHealth` reported healthy gateways as unhealthy (#769)

It POSTed `get_round_number` with empty params and keyed the verdict off `response.ok`. The
gateway is a routing layer: it refuses any call carrying neither `stateId` nor `shardId`
with HTTP 400 before it looks at the method. So the check that exists to gate a network
cutover answered "unhealthy" for every live gateway. It now sends `get_block_height` with a
32-byte `stateId` and reads the JSON-RPC body — the status code cannot answer this in
either direction, since a healthy gateway answers a routing mistake with a 400 plus a body
and JSON-RPC puts application errors inside a 200. Verified live against testnet2 and
mainnet.

### Documentation

`docs/INTEGRATION.md` published the `StorageProvider` interface with `saveTrackedAddresses`
and no contract, so a custom provider written from it reproduced the #766 data-loss bug; it
now carries the write contract, the uint32 rule and a worked implementation. `Sphere.init`'s
option block, `TrackedAddressEntry.index`, `sphere.isReady`/`networkId`, the backing-store
scoping of `clear()`/`import()` and the new `TokenRegistry` instance API are documented, and
the token-registry migration guide is reachable from the README. Four CLAUDE.md claims the
code does not honour were corrected (there is no durable receive seen-set; coin symbols are
not registry-resolved on the money path).

`tests/aggregator/` gained the `INVALID_TRUSTBASE` vacuity guard CLAUDE.md already claimed:
a token the real service certified must be refused when the trust base carries a wrong root
key. Without it, "verify() passes against a real aggregator" could have been true because
verification never consulted the trust base.

### Fixed — `TokenRegistry.resetInstance()` now disposes (#770)

It called only `stopAutoRefresh()`, leaving `disposed` unset, the generation unchanged and
the in-flight fetch running — so a load past its entry guard re-armed the interval on an
instance `getInstance()` could no longer return.

### Changed — a Sphere owns its token registry, and destroy() disposes it (#766)

`TokenRegistry` is a process-global singleton whose `configure()` repoints whatever instance
exists, and every `Sphere.init()` calls it. So a second Sphere silently rewrote the first one's
metadata. Observed with two Spheres on **separate storage providers**: initialising a mainnet
Sphere flipped a live testnet2 wallet's own asset from `{symbol:'TCOIN', decimals:8}` to
`{symbol:'AAAAAA', decimals:0}` — the registry-miss fallbacks. Nothing restored it.

Inside the SDK that is presentation only (the money path treats `coinId` as opaque bytes), but
not at the consumer boundary: code that takes `decimals` or a `coinId` from the registry and
feeds it to an amount conversion or to `send()`/`mint()` gets a 10ⁿ scale error or the wrong
coin. See [docs/MIGRATION-TOKEN-REGISTRY.md](docs/MIGRATION-TOKEN-REGISTRY.md).

- A `Sphere` now builds and owns its own registry, and the payments facade presents from it.
  Two Spheres on different networks no longer disturb each other.
- `Sphere.destroy()` disposes that registry. Previously `destroy()` never touched it, so every
  discarded Sphere left an hourly fetch running — and nothing in `registry/` calls `unref()`,
  so under Node it kept the event loop alive too.
- New: `TokenRegistry.create(options)`, plus instance `dispose()`, `isDisposed` and
  `waitForReady()`. The statics are unchanged and still drive the global.
- `createBrowserProviders` / `createNodeProviders` no longer call `TokenRegistry.configure()`.
  In the published package those bundles carry their own inlined copy that no consumer can
  reach (`tsup` inlines `registry/` per entry with `splitting: false`), so the call was writing
  to an unreadable object and holding an unstoppable interval. Removing it is a no-op for
  package consumers; if you use a provider factory WITHOUT `Sphere.init()` and read the global,
  configure it yourself — the migration guide has the two lines.
- The ten singleton-bound free functions moved to `registry/global-readers.ts`, re-exported
  unchanged. The public surface is identical: same 126 root exports, same signatures.

`Sphere`'s own `static instance` and the `clear()`/`import()` cross-wallet kill were still
open when that shipped; both are fixed above in this release.

### Added — mainnet is a runnable network

`network: 'mainnet'` now constructs and verifies. Previously the provider factories refused it
(`INVALID_CONFIG`) because `TRUSTBASE_MAINNET` was `null`.

- **Embedded the published mainnet root trust base** (`assets/trustbase.ts`): networkId 1, 4 root
  nodes, quorum 3, transcribed from `bft-trustbase.mainnet.json`
  (sha256 `346c217b3f0f5debb906781a49c29791f8dcbba63f24615e5a78fcd9b79b43f8`). The engine takes its
  `NetworkId` from the trust base via `NetworkId.fromId`, so id 1 needs no enum work — the same
  mechanism that already carries testnet2's id 4.
- **`NETWORKS.mainnet`**: `aggregatorUrl` → `https://gateway.mainnet.unicity.network` (the v3
  gateway; the old `aggregator.unicity.network/rpc` is a v1-era host that no longer resolves), plus
  `networkId: 1`. `SPHERE_NETWORKS.mainnet` is added so a mainnet Connect handshake can match —
  the gate compares numeric ids and is fail-closed.
- **`EXPECTED_NETWORK_ID` pins `mainnet: 1`** (`impl/shared/network.ts`). Without a row there the
  networkId cross-check is skipped for that network, so embedding a trust base would otherwise have
  removed the null-check and left *nothing* validating that mainnet's trust base is mainnet's.
- **`tests/unit/constants/trustbase-integrity.test.ts`** pins the embedded literal to the published
  file: sha256 over the raw fixture bytes, deep-equality against it, and a check that it is not the
  testnet2 base by reference or by key material. `RootTrustBase.fromJSON` never verifies a trust
  base's own signatures, so the embedded bytes *are* the root of trust.

### Removed (BREAKING) — every v1 pointer, and the `dev` network

The v1 network is discontinued; only testnet2 and mainnet are live. Everything still aimed at
v1 infrastructure is gone rather than left dangling:

- **`NETWORKS.dev` removed.** It was v1 end to end: the `dev-aggregator.dyndns.org/rpc` v1
  aggregator, the v1 token registry, and a `networkId: 3` trust base aliased straight off the old
  testnet. **This narrows the exported `NetworkType`** to `'mainnet' | 'testnet' | 'testnet2'` —
  a compile break for any consumer that declares its own wider union and assigns it into
  `createBrowserProviders` / `createNodeProviders`. No known consumer passes `'dev'` at runtime.
- **`TRUSTBASE_TESTNET` (networkId 3) and `TRUSTBASE_DEV` removed** from `assets/trustbase.ts`,
  which now holds exactly the two live bases. `getEmbeddedTrustBase` loses its `'dev'` case.
- **`TOKEN_REGISTRY_URL`, `DEFAULT_AGGREGATOR_URL` and `DEV_AGGREGATOR_URL` removed** (all
  internal, none was exported). Every network now names its registry file inline, so no network
  can silently inherit another's. `DEFAULT_AGGREGATOR_URL` pointed at `aggregator.unicity.network`,
  which no longer resolves.
- **`relay.unicity.network` dropped from `DEFAULT_NOSTR_RELAYS`** — the v1 relay, NXDOMAIN, and it
  sat at index 0 of the fallback list every unconfigured transport uses.
- **`RegistryNetwork`** is now `'testnet' | 'testnet2' | 'mainnet'` (was `'testnet' | 'mainnet' |
  'dev'`, which never listed testnet2 at all).

The `networks.consistency` CI test's `EXPECTED_FAILURES` set is now **empty**: every network in
`NETWORKS` is fully configured. Its guard that no network may point at the discontinued v1 registry
stays.

Not yet usable for money on mainnet: there is no mainnet wallet-api deployment, so `Sphere.init`
cannot complete a mainnet money path. `unicity-ids.mainnet.json` is published and wired up, but so
far defines only the non-fungible base token type — fungible mainnet coins therefore still miss the
registry (`decimals` 0, symbol falls back to six hex chars). That is presentation only: the money
path treats `coinId` as an opaque byte string. Mainnet also shares testnet's Nostr relay until a
dedicated one is stood up, which means nametag bindings for both networks share one namespace.

## [0.15.0] - 2026-08-28

### Changed (BREAKING) — base SDK pinned to `@unicitylabs/state-transition-sdk@3.0.1` (was 2.1.0) (#760)

v3 threads one new concept through the protocol: every transaction carries `expiresAt`, an
exclusive request deadline in Unix seconds, and every inclusion proof carries the `referenceTime`
of the round that certified it. The sparse-Merkle leaf value is now
`H(transactionHash, referenceTime)` rather than the bare transaction hash, and the wire versions
under `Token`, `MintTransaction`, `TransferTransaction` and `CertificationData` all moved:
**nothing 2.x wrote decodes, and nothing 2.x writes is accepted by the upgraded gateway.**

That makes the cutover a fleet-wide flag day nothing can straddle. The forcing function is
`aggregator-go`, whose main already carries `CertificationDataVersion = 2` and hard-rejects
version 1 on the way in, so there is no window in which both wire forms are served. **A testnet
reset and a wallet-api backend reset accompany this release**, and `wallet-api` bumps its pin in
LOCKSTEP: both repos pin the base SDK exactly, so bumping sphere-sdk alone makes npm dedupe
impossible and two SDK realms run live in one process — they cross at that repo's
`src/validation/verifier.ts`, where the backend verifies what this SDK produced.

The network reset does not clear a browser's IndexedDB, so a 2.x-encoded token can still reach a
decode path. It is refused with a `CborError` naming the version rather than skipped silently
([`tests/unit/token-engine/wire-version.test.ts`](tests/unit/token-engine/wire-version.test.ts),
pinned against a real 2.1.0-encoded fixture — capturable only while the previous pin exists).

The engine-facing API moved with the pin, which matters only to code building against
`token-engine/` internals or a custom `ITokenEngine`: `MintTransaction.create`,
`TransferTransaction.create` and `TokenSplit.split` take an options object where they took
trailing positionals; `InclusionProofVerificationRule.verify` gained `expiresAt` and the predicate
verifiers gained `referenceTime` as positional #2; `InclusionProofVerificationStatus` dropped
`INCLUSION_CERTIFICATE_MISSING` / `MISSING_CERTIFICATION_DATA` and added `REQUEST_EXPIRED` /
`REFERENCE_TIME_AFTER_ROUND`; `CertificationStatus` added `REQUEST_EXPIRED` / `SERVICE_NOT_READY`.
Most consequential: `InclusionProofResponse.inclusionProof` is `InclusionProof | null` and **null
IS "not certified yet"** (build one with `InclusionProofResponse.certified()` / `.notCertified()`),
so `isSpent` and the split pre-flight read the response instead of digging for certification data.

Unchanged by the bump: the `DIRECT://` derivation, the `SpherePaymentData` envelope (CBOR tag
39050), the Connect protocol version (`2.1`), and the worker entry-script contract in
[`docs/VERIFICATION-WORKERS.md`](docs/VERIFICATION-WORKERS.md).

### Changed (BREAKING, money) — sphere sets no request deadline, anywhere (#760)

Every mint, transfer, split burn and split mint leg omits `expiresAt`, so the Unicity Service
assigns one from consensus time and does not record it. The reason is NOT determinism — a deadline
persisted on the durable intent would rebuild byte-identically on resume. It is that (a) this is a
browser wallet with an untrusted clock, and one skewed wallet pinning a past deadline is a
wallet-wide payment outage; and (b) an absolute deadline is unrecoverable across downtime longer
than the window — every resume rebuilds an already-expired transaction, the intent sits open
forever with its sources reserved, and nothing on the certify/resume path budgets attempts, so
nothing ever gives up.

The policy is load-bearing rather than a matter of taste, because of where `expiresAt` sits: it is
committed by the transaction HASH but is NOT part of the StateId, so two attempts that disagree
about it address the SAME leaf with DIFFERENT hashes. `InclusionProofVerificationRule` compares
the transaction hash BEFORE the certification data, so the disagreement surfaces as
`TRANSACTION_HASH_MISMATCH` — i.e. as a foreign spend — which
[`token-engine/certification-outcome.ts`](token-engine/certification-outcome.ts) maps to
`TransferConflictError`: abort and re-plan. A clock-derived deadline would therefore make every
crash-resume abort an intent whose spend is already on chain.
[`tests/unit/token-engine/expires-at.test.ts`](tests/unit/token-engine/expires-at.test.ts) pins
both halves, including a 24-hour clock jump between two attempts at the same transfer.

### Changed — submit-status classification is unchanged; `SERVICE_NOT_READY` is retried (#760)

Neither new `CertificationStatus` is a clean reject. `REQUEST_EXPIRED` and `SERVICE_NOT_READY`
stay OUT of `CLEAN_REJECT_STATUSES` despite their names: each reports only that THIS submit was
not admitted, never that no earlier attempt certified — so both keep the status-agnostic treatment
(always `getInclusionProof`, match-verify) and an indeterminate outcome still surfaces as
`CERTIFICATION_UNCONFIRMED` with the intent OPEN. `TRANSACTION_HASH_MISMATCH` remains the ONLY
conflict signal. Callers keep their PENDING_COMMIT handling exactly as before; nothing in the
error contract moved.

`SERVICE_NOT_READY` is instead RETRIED at the submit call site — a new `TransientSubmitAnswer` in
[`token-engine/proof-wait.ts`](token-engine/proof-wait.ts) joins the existing transient-HTTP set,
because the status is a 503 in a 200 body and left alone it surfaced `CERTIFICATION_UNCONFIRMED`
for nothing worse than a booting gateway. `REQUEST_EXPIRED` must never be retried and is not.

### Removed (BREAKING) — `token-engine/token-blob.ts`, and `TokenBlob` is now `{ tokenId, token }` (#760)

The sphere blob envelope is gone: `encodeTokenBlob`, `decodeTokenBlob`, `unwrapTokenBlobBytes` and
`TOKEN_BLOB_VERSION` no longer exist (they were internal to `token-engine/`; only the `TokenBlob`
TYPE was ever exported). `TokenBlob` drops `v` and `network` — neither was read anywhere — leaving
`{ tokenId, token }`, and the wire/storage form of `token` is the SDK's own `Token.toCBOR()` bytes,
which is what the wallet-api §16 API already serves. `deriveDeliveryKeys` decodes those bytes
directly and takes both keys from the decoded token, so they cannot disagree with the token beside
them. Anyone constructing a `TokenBlob` by hand drops the two fields; anyone who was handing the
engine an enveloped blob now hands it raw `Token.toCBOR()` bytes.

### Changed (BREAKING) — split checkpoints are version 2 (#760)

`CHECKPOINT_VERSION` is 2 and `CHECKPOINT_SDK_VERSION` is
`@unicitylabs/state-transition-sdk@3.0.1`
([`token-engine/split-checkpoint.ts`](token-engine/split-checkpoint.ts)). Every checkpoint stored
by a 2.x build is unreadable — the burn transaction and its inclusion proof are both SDK CBOR and
every wire version under them moved. A stale record failed the byte-comparison guard before this
bump too, but it failed blaming "derivation drift", which sends the reader hunting a realization
bug that is not there; the version check now names the real cause.

### Changed (BREAKING, money) — the durable client state moved generation: `pv2:` → `pv2g2:` (#760)

The per-(network, address) scoped KV is now prefixed `pv2g2:{network}:{chainPubkey}:`
([`modules/payments-v2/stores.ts`](modules/payments-v2/stores.ts)), and composing the vertical
clears the old `pv2:` prefix through `sweepSupersededState()`
([`core/payments-v2-wiring.ts`](core/payments-v2-wiring.ts)) — fire-and-forget and idempotent,
since nothing reads the superseded keys. Renaming IS the migration: nothing is read across, and
what the old prefix held is dropped rather than carried.

That is a money decision, not tidiness. The §6 KV holds intents, checkpoints and journals built
against a token wire form the network no longer accepts — but the hazard is the sync-epoch latch
that lives beside them. A SURVIVING latch makes the session see a CHANGED epoch after the backend
reset and run the §5.1 restore protocol
([`modules/payments-v2/restore.ts`](modules/payments-v2/restore.ts)), which re-PUTs every
locally-open intent into the freshly wiped backend. Those intents reference tokens that no longer
exist, so they can never complete — and the server now calls them open, so nothing can drop them:
a permanent `pendingTransfers()` row holding its sources reserved, with no error surface.
`Sphere.clear()` is NOT a mitigation — it calls `storage.clear()` with no prefix and takes the
mnemonic with it. Under the new prefix the latch reads null, `noteEpoch` takes its
`previous === null` early return, and no restore fires at all. Pinned by
[`tests/unit/payments-v2/kv-generation.test.ts`](tests/unit/payments-v2/kv-generation.test.ts)
(including that the sweep never touches keys outside the payments prefixes) and a case in
[`tests/integration/sphere-payments-v2-wiring.test.ts`](tests/integration/sphere-payments-v2-wiring.test.ts).

### Removed (BREAKING) — `sphere.paymentsV2` and the `paymentsV2:` init flag (#760)

The deprecated alias and the no-op init flag both end here, one release after the P11 flip:
`sphere.payments` is the only accessor and `walletApi` is the only composition switch. **The
behavioural difference consumers must handle:** the alias returned `null` when no vertical was
running, `sphere.payments` THROWS `NOT_INITIALIZED` (init in flight, mid address-switch,
destroyed). An `if (sphere.paymentsV2)` guard becomes a try/catch or a lifecycle check — a
straight rename turns a quiet null branch into a thrown error.

The `accounting:` / `swap:` refusal fossil is DELIBERATELY KEPT through 0.15.0: both were public
init flags, and a silent no-op is worst precisely in the release where consumers are
re-integrating across a wire break — a truthy value still throws a typed `INVALID_CONFIG` that
says invoices and swaps no longer exist in the SDK.

### Changed (BREAKING, wallet hosts) — `SphereInstance.payments` is the v2 facade (#760)

**The Connect WIRE is unchanged — dApps see exactly what they saw before.** What moved is the
object a wallet host hands `ConnectHost`: [`connect/host/SphereInstance.ts`](connect/host/SphereInstance.ts)
dropped its legacy `payments: { getBalance / getAssets / … }` shape and its optional `paymentsV2`
for `readonly payments: PaymentsV2`. A real `Sphere` satisfies that as-is; a hand-rolled host
object supplies the facade as `payments`, and because `ConnectHostConfig.sphere` is `unknown` that
is checked when a money query arrives, not by your compiler. Implement `payments` as a getter, not
a captured field: it is read lazily per query branch because it throws while no vertical runs and
`sphere_getIdentity` must still answer there. The now-dead legacy fallbacks are gone, so
`sphere_getBalance` and `sphere_getAssets` are the same call. Protocol stays `2.1`; the surface
stays 14 queries / 6 intents / 13 scopes.

## [0.14.11] - 2026-08-25

### Added — `DeliveryPort.ackBatch()`: settle a drain in batches, not one call per entry (#757)

A 54-token receive settled its mailbox entries one HTTP call at a time. The port
may now implement an optional `ackBatch`, which groups claims together and rejects
together per reason (the endpoint takes a single reason per call). The built-in
`WalletApiDeliveryPort` sends them in chunks of **50** (`ACK_CHUNK`): the server
caps at 1000, but each entry costs an S3 read and a transaction there, so a huge
batch is a multi-second request against an idle timeout that tells you nothing
about what committed. 50 keeps almost all of the round-trip amortisation without
the tail risk.

What that saves depends on how often the drain flushes, because a flush is what
sends a batch. A drain that finishes inside one refresh interval settles 54 claims
in **2** calls (50 + 4). A slow one does not: the mid-drain refresh below flushes
what has been accepted every 2500 ms, so a 54-token drain at ~1 s per token flushes
about 20 times and carries 2–3 claims per call — **~20 calls rather than 54**, and
a balance that moves while it drains. The flush cadence bounds the batch, not the
other way round; a host with no mirror to refresh gets the undivided 2.

A port that does not implement `ackBatch`, or a batch that fails for an ordinary
reason, still settles one at a time — nothing regresses for existing ports.

A **retryable** failure (429, gateway outage) deliberately does NOT fall back:
per-entry retries would hit the same wall and turn one transient failure into N
of them, which is the shape that wedged the mailbox in the June swap incident.
`isRetryableAckError` is the signal, and it is exported so a custom port can
raise it: the request/outcome types (`AckRequest`, `AckOutcome`,
`RetryableAckError`) are re-exported from the `payments-v2` barrel, since a
method on an exported interface is not implementable while its contract is not.

Committed chunks are recorded in the port's seen-set before the failure is
rethrown, so a server restore — the `syncEpoch` change that makes a client discard
its cursors and re-list — cannot re-yield deliveries this wallet already claimed.
The port contract is [`modules/payments-v2/ports.ts`](modules/payments-v2/ports.ts),
enforced by
[`tests/unit/payments-v2/contracts/delivery-port.contract.ts`](tests/unit/payments-v2/contracts/delivery-port.contract.ts);
seen-set ownership is [`docs/PAYMENTS-V2-DESIGN.md`](docs/PAYMENTS-V2-DESIGN.md) §5.7.

### Fixed — the balance moves while a receive drains, instead of at the end (#755)

The mirror refreshed once, when the drain finished, so a multi-token receive sat
on its old balance for the whole drain — tens of seconds for 54 tokens. The drain
now refreshes as it goes, throttled to one per `REFRESH_INTERVAL_MS` (2500 ms)
and coalesced so concurrent asks cost one delta.

The interval is deliberately coarse. It shipped at 750 ms first, which is SHORTER
than the ~1 s a token takes, so the throttle never throttled: every token paid for
a refresh and a 54-token receive stretched to ~58 s. Any value below the per-token
cost has that effect.

A drain refreshes when an entry became **claimable** — stored, or re-listed as a
held-state claim retry after an earlier ack failed. Rejects refresh nothing. The
signal is counted where the entry becomes claimable rather than derived from what
later settled, because every downstream proxy had a path that destroyed it: an
early return, a blocked flush, a retry that stores nothing, a flush that throws
mid-batch.

### Fixed — a blocked ack no longer costs one request per remaining entry (#756 review)

One-at-a-time settling stops at the first failing ack, which left the queue at the
batch threshold — so the next entry flushed the same blocked head again, and the
one after that, for the rest of the drain. Measured: 240 entries produced 42 ack
attempts. The listing pass now ends when a flush settles nothing, preserving the
settled prefix and its cursor; the blocked entries re-list on the next drain,
which was already the recovery path.

### Added — `payments.prewarmSend()` / `payments.discardPrewarm()` (#754)

A send opens by reading every source blob it will spend — 3.4 s of a 43.8 s
54-token send, all of it after the user clicks. A host can now warm those reads
while the confirm screen is idle on the wire, so they land on think-time instead.
It reserves nothing, so a send the user abandons cannot pin their balance, and a
warm that fails costs only the latency it meant to save: `send()` reads the
sources itself when nothing was warmed.

## [0.14.10] and earlier

> Entries below predate versioned sections in this file and shipped in 0.14.10 or
> earlier; they are left unsliced rather than retroactively attributed.


### Fixed — incoming payments show the sender's Unicity ID again (sphere#487)

A recipient rendered "Someone" instead of `@alice` for every incoming transfer.
The delivery envelope is the recipient's ONLY source for the sender's name — the
mailbox wire carries `senderPubkey` but no name, because the backend is
operator-blind — and the payments-v2 send path put nothing in it. The pre-flip
module threaded the nametag into every `deliver` call (#547); the rewrite lost
that and nothing caught it: the port's `options.senderNametag ??
this.identity.nametag` fallback read as wired while **no composition ever set
the second operand**. On a memo-less send the bundle was empty, so no envelope
was deposited at all.

Every deliver — send, resume, and the delivery-journal replay — now carries the
wallet's own Unicity ID, read live per call (registration does not restart the
facade, so a compose-time snapshot would go stale) and scoped to the sending
address. The dead `DeliveryIdentity.nametag` fallback is removed: the deliver
option is the one source, enforceable by the `DeliveryPort` contract suite.

Both wallets must run this version — the name is written by the sender.
Received-history rows written before the fix stay nameless; nothing backfills.

### Changed — base SDK pinned to `@unicitylabs/state-transition-sdk@2.0.3`

2.0.3 carries the upstream fix for the lost-abort hang reported as
state-transition-sdk-js#140: `waitInclusionProof` now checks `aborted` before
subscribing, races each poll against the signal, and cancels the in-flight
request, so the wait always settles at its deadline.

With the root cause fixed upstream, the local workaround shipped in 0.14.4 is
**removed**: `token-engine/proof-wait.ts` no longer wraps the signal in a
late-delivering proxy, nor races the wait itself. What stays is the part that is
genuinely ours — a bounded, configurable deadline (`proofTimeoutMs`, validated
positive). `tests/unit/token-engine/proof-deadline.test.ts` keeps all three
termination cases and now guards the upstream behaviour instead of our shim; it
will fail loudly at the next bump if that behaviour regresses.

### Fixed — a transient gateway answer no longer fails a certification (#741)

The poll loop tolerates only HTTP 404 ("not finalized yet"). Any other answer —
429 from rate limiting, 502/503 from a restarting or loaded gateway — aborted the
whole wait on its **first** occurrence, turning a certification that would have
landed seconds later into an open intent with its sources pinned. Transient
statuses (408, 425, 429, 500, 502, 503, 504) are now retried **within the deadline
we already own**, so the wait stays bounded either way and only the classification
of a blip changes. A non-transient error still fails fast, and a gateway that is
transient forever still ends at the deadline.

Measured while resolving #741: across a full live money matrix, individual
inclusion-proof waits ran **978–1789 ms (median 1581 ms)**. The 10 s default is
per wait — a split's burn and each mint leg get their own — so the slowest
observed wait used 18% of its budget. The default is unchanged.

### Fixed (money-visibility) — pinned tokens were advertised as spendable, and the refusal lied (#737)

A wallet whose gateway stopped confirming certifications reported ~1M UCT **confirmed** while every
`send()` was refused with `SEND_INSUFFICIENT_BALANCE`, for five days, on two SDK versions. The
certification outage was upstream; two SDK defects turned it into an unexplainable permanent
lockout:

- **The confirmed balance lied.** A send that ends keep-open deliberately RETAINS its source
  reservation (releasing risks double-paying a spend that may be on-chain), but `assets()` keyed
  its transferring/confirmed split on `InventoryView`'s own in-flight set, which knows only about
  the attempt still running in this session. After a restart the ledger was empty, the still-open
  intent's sources were re-offered by `pool()` and counted as confirmed again. Reporting now reads
  the reservation itself (`isPinned`), and `IntentPins` (`select/pins.ts`) re-derives the pins from
  the §6 intent backstop at `start()` and after every convergence pass — so a pinned source reads
  as `transferring` across a restart, and an intent that stops being open stops pinning. No new
  durable state, no reservation released while its intent is open.
- **The refusal misled.** `SEND_INSUFFICIENT_BALANCE` keeps its code (dApps key on it) but the
  message now names the pin: free total, pinned total, how many transfers hold it, a pointer to
  `payments.pendingTransfers()` and "do not re-send". With nothing pinned the wording is unchanged.

### Fixed (BREAKING, money) — the cross-network recipient guard was unfalsifiable (#733)

`resolveRecipientInfo` stamped the LOCAL session network onto every `RecipientInfo`, so
`PaymentsFacade`'s §5.6 guard compared the session network with a copy of itself and could never
fire; its only test injected a fake resolver. All networks share Nostr relays, so a
foreign-network peer resolves fine, the deposit is keyed under the SENDER's network, the server
answers 200, and the delivery-journal row — the sender's only copy of the obligation — is dropped
while the recipient never sees the entry.

`RecipientInfo.network` is now `string | null` (**breaking** for anyone constructing one) and
carries only what the identifier proves: a bare chain pubkey stays session-stamped (typing one
into this session is the caller asserting it), a resolved peer reports `PeerInfo.network ?? null`.
`PeerInfo` gains an optional `network`, parsed from the identity binding wherever one declares it
and invented nowhere. The guard refuses a PROVEN foreign network with `INVALID_RECIPIENT` before
any reserve/intent/engine work.

Transition posture (#734): no identity binding published so far declares a network — nostr-js-sdk's
binding builders whitelist the content fields, so the claim cannot ride today's publish API at all
— and refusing every unproven recipient would stop nametag/`DIRECT://` sends between current
wallets. An unproven recipient therefore **proceeds** and emits
`transfer:attention { code: 'recipient:network-unverified' }` (exported as
`ATTENTION_RECIPIENT_NETWORK_UNVERIFIED`). #734 tracks putting the field on the publish side and
tightening this to a hard refusal.

Reading the claim is **per-route**, and the limitation is stated where it bites: sphere parses it
off the raw signed event on the routes that own the parse (`resolveTransportPubkeyInfo`,
`discoverAddresses`), where a proven foreign network is refused end to end. `@nametag` and
`DIRECT://` resolve through nostr-js-sdk's `queryBindingBy*`, whose `parseBindingInfo` whitelists
the network away and never returns the selected signed event, so those two recipients can only be
SIGNALLED until #734 lands upstream — `bindingInfoToPeerInfo` carries no network at all rather
than a read that cannot fire, and `tests/unit/payments-v2/recipient-network.transport.test.ts`
drives relay → transport → resolver → gate per route to keep both halves honest.

### Added — `payments.connectionStatus()` (sphere#473 P1)

The current wallet-api connection status is now readable at any time, not only observable at
transition: `sphere.payments.connectionStatus()` returns `'connected' | 'degraded' | 'offline'`
(never null; `'offline'` while the vertical is unstarted). `connection:status` stays the change
notification — a component mounting after a transition (the header indicator vs. an `offline`
sign-in during `Sphere.init`, where a persistent outage produces no further transition) seeds from
the getter. Both read the session's one status value (`FacadeSession.status()` is now REQUIRED),
so the getter and the event cannot disagree. This replaces the pre-flip `sphere.walletApiSessionStatus`
getter, which the flip deleted without a replacement.

### Changed — P11 flip (BREAKING): the payments-v2 vertical is the ONLY money path

`sphere.payments` now IS the §4 facade (`assets()`, `tokens()`, `history()`, `send()`, `mint()`,
`receive()`, `requests`); `sphere.paymentsV2` remains as a deprecated alias of the same facade for
one release. `Sphere.init` is fail-closed on the wallet-api composition: pass
`walletApi: { network, baseUrl, deviceId?, fetchFn?, webSocketFactory? }` (built by
`createWalletApiProviders` from `impl/shared/wallet-api`) or init throws `INVALID_CONFIG`. The
`paymentsV2` init flag is accepted as a no-op for one release.

Removed wholesale: the legacy `PaymentsModule` stack (`modules/payments`), the accounting/invoicing
module (`modules/accounting`), the swap module (`modules/swap`), the S1 `WalletApiClient` stack
(`wallet-api/` and its `./wallet-api` subpath — the §4 challenge-template contract strings live on
in `core/wallet-api-protocol`, still exported from the root), the own-storage token custody
(`TokenStorageProvider` port, `IndexedDBTokenStorageProvider`, `FileTokenStorageProvider`,
`WalletApiTokenStorageProvider`, `tokenStorage`/`tokensDir` composition options), the S7
`DeliveryProvider` port, the Nostr asset/payment-request rail (event kinds 31113/31115/31116 and
every `sendTokenTransfer`/`sendPaymentRequest*` transport member), `types/v2-transfer`, the TXF
type/serializer pair (`types/txf`, `serialization/txf-serializer`), `validation/`
(`TokenValidator`), the old-module events (`transfer:confirmed/failed/delivery_pending/invalid`,
`payment_request:paid/rejected/expired/settling/response`, `sync:*`, `storage:degraded`,
`split:checkpoint-stuck`, `send:partial-remainder`, `delivery:*`, `walletapi:session`,
`realtime:status`, all `invoice:*`, all `swap:*` — dApps keep receiving the old wire names through
the ConnectHost §4 compat adapter), `sphere.sync()`, `startWalletApiSession`/`resumeOpenIntents`
(resume runs inside `facade.start()`), `walletApiSessionStatus`, and the dead storage-key
constants whose writers died with the modules. `Sphere.clear` collapses to `{ storage }`, wipes
the `pv2:{network}:{pubkey}:*` scoped KV with the KV store, and sweeps orphaned pre-flip
`sphere-token-storage-*` IndexedDB databases.

**The Connect invoice surface is removed from the protocol:** the 2 invoice queries
(`sphere_getInvoices`, `sphere_getInvoiceStatus`), all 9 invoice intents and the
`invoice:read`/`invoice:write` scopes — the wire surface is now 14 queries / 6 intents /
13 scopes. The protocol version stays 2.1 by owner decision: the surface was experimental,
never enabled in any wallet host (every call answered `MODULE_NOT_AVAILABLE`), and the
consumer gate found zero dApp users; a removed method now answers the standard
`METHOD_NOT_FOUND` path. Everything else on the wire is preserved by the §4 compat adapter —
dApps change nothing.

**The ONE sanctioned refusal fossil (revisit-and-delete after one release):** `accounting: true` /
`swap: true` in init options throw a typed `INVALID_CONFIG` with a pointing message — both were
public API, and silently ignoring them would hide that invoices/swaps no longer exist in the SDK.

**Scale (per the flip manifest):** old modules deleted 23,905 lines (`modules/payments` 8,231 ×12
files; `modules/accounting` 9,315 ×7; `modules/swap` 6,359 ×7) + `wallet-api/` 2,657 ×8 + the old
`impl/shared/wallet-api` providers 1,756 ×5 + both platform token-storage providers 976 + ports,
rails, types, serializers and constants; test estate: ≈113 old-stack test files (≈52,000 lines)
deleted, ~12 rewritten onto the flip contract, the v2 suite (19 files / 8,485 lines + port
contracts + 17 mutation probes) stands. Docs rewritten to the v2 reality: CLAUDE.md, README,
QUICKSTART-BROWSER/NODEJS, INTEGRATION (invoice section deleted), CONNECT (compat adapter
documented), API, MIGRATION-PAYMENTS-V2 (flip-release note), LEGACY-INVENTORY (CLOSED-BY-P11
reconciliation), PAYMENTS-V2-DESIGN (P11 progress). Directory names deliberately stay
`modules/payments-v2` / `impl/wallet-api-v2` (subpath exports were keeping those names anyway —
the §5 `git mv` is deferred, zero consumer impact).

### Fixed — CHANGELOG prose for the `wallet.dat` importer removal (#722)

The entry below previously claimed `Sphere.importFromLegacyFile`, `Sphere.detectLegacyFileType`,
`Sphere.isLegacyFileEncrypted` and the `LegacyFileType`/`DecryptionProgressCallback` types were
removed. The code kept them (the live frontend onboarding calls all three for `.txt`/JSON/mnemonic
backups); only the `.dat` (Bitcoin Core) arm was removed. The prose below is corrected — code is
authoritative.

### Removed — the Bitcoin Core `wallet.dat` importer

`serialization/wallet-dat.ts` is gone in full: the SQLite byte-scan, the `mkey`/CMasterKey
extraction, the iterated-SHA512 (PBKDF2-style) key derivation, and every export of the module
(`parseWalletDat`, `parseAndDecryptWalletDat`, `isSQLiteDatabase`, `isWalletDatEncrypted`,
`decryptCMasterKey`, `decryptPrivateKey`, `CMasterKeyData`, `WalletDatInfo`). The wallet has been
L3-only since #604 — there is no Bitcoin Core wallet to import from.

`Sphere.importFromLegacyFile`, `Sphere.detectLegacyFileType` and `Sphere.isLegacyFileEncrypted`
were KEPT — their `.txt` / flat-JSON / bare-mnemonic arms are the live onboarding path — with the
`.dat` arm deleted (a `wallet.dat` file now reports "Unknown file format"). The
`LegacyFileType`/`DecryptionProgressCallback` types stay with them; only the `.dat`-specific
`LegacyFileInfo`/`LegacyFileImportOptions` shapes and the `encryptionInfo` field went.

**The text backup path is NOT removed.** `sphere.exportToTxt()` (and the browser
`downloadWalletBackup` helper) still writes password-encrypted `UNICITY WALLET DETAILS` files, so
`serialization/wallet-text.ts` keeps its readers — `parseWalletText`, `parseAndDecryptWalletText`,
`isWalletTextFormat`, `isTextWalletEncrypted`, `decryptTextFormatKey` are all still exported from
the package root. Deleting them would have made a backup the SDK still produces unrestorable.
Callers that used `Sphere.importFromLegacyFile` for `.txt`/mnemonic/JSON files should call
`parseAndDecryptWalletText` + `Sphere.import(...)`, or `Sphere.importFromJSON(...)`, directly.

**A `wallet.dat` blob handed to the surviving text parsers is refused loudly.**
`parseWalletText`/`parseAndDecryptWalletText` detect the `SQLite format 3` magic and return
`{ success: false, error: 'Bitcoin Core wallet.dat import is no longer supported…' }` instead of
the old vague "Could not find master private key in backup file" — the master key never silently
goes missing.

### Removed — the pre-E.4 (v:1) intent resume path

An intent payload is `v:2` and nothing else. The `v:1` shape stopped being written at the E.4
cutover (2026-07-05, #638); only an intent PUT between 2026-06-12 (when intents first shipped,
#502) and that date could still carry it, and those builds were the `0.9.1-dev.#`/`0.11.x` line
that only this program's own staging consumers ran.

Gone with it: the checkpoint-less split branch (re-deliver the journaled blob, change recovers via
inventory resync), the `SplitCheckpointLostError` "record the spend" case, and the conditional
checkpoint store — `resumeIntent` now always resumes a split THROUGH its burn checkpoint.

**A v:1 payload is now REFUSED rather than run down the v:2 path.** It has no checkpoint, so
resuming it would raise `SplitCheckpointLostError` (keep-open) and wedge the intent forever.
Refusing puts it in `resumeOpenIntents().failed` with the reason in the message, leaves the server
row OPEN and untouched, and executes nothing.

No wallet-api change: the server stores the payload as an opaque ciphertext envelope
(`payload bytea`, size-capped) and never parses it — `v` is a client-side contract end to end.


### Changed — state-transition-sdk 2.0.2 (was 2.0.1)

Upstream is one change (state-transition-sdk-js#138): token verification is now behind an
`ITokenVerifier` interface, with the sequential logic moved verbatim into a default
`TokenVerifier` and an OPTIONAL worker-backed implementation alongside it.
`InclusionProofVerificationRule.verify` takes a precomputed transaction hash + lockScript +
sourceStateHash instead of the transaction object (so a worker can verify without it), and
`RootTrustBase`/`RootTrustBaseNodeInfo` gain `toJSON()`.

**No wire change.** Diffing the published 2.0.1 and 2.0.2 builds: not one `toCBOR` implementation
differs — every changed file is verification plumbing. So split-checkpoint resume is unaffected
(its guard is byte-equality of the stored vs re-derived `TransferTransaction.toCBOR()`), and a
checkpoint written under 2.0.1 still rebuilds under 2.0.2. `CHECKPOINT_SDK_VERSION` (recorded for
drift DIAGNOSIS only) moves to `…@2.0.2` with the pin.

### Added — opt-in parallel token verification

Upstream's worker verifier is only useful if consumers can reach it, so it is now configuration:

```ts
const { sphere } = await Sphere.init({ ...providers, verification: { createWorker, poolSize: 4 } });
```

- `EngineConfig.verification` / `SphereInitOptions.verification` (also on the create/load/import
  options): `{ createWorker: () => VerificationWorker; poolSize?: number }`. Omitted → the
  sequential verifier, i.e. unchanged behavior. `VerificationWorker` is our own structural view of
  the web-`Worker` subset, payloads typed `unknown`, so no base-SDK wire type reaches the port.
- The worker ENTRY SCRIPT is the consumer's — only their bundler can emit a worker. Its predicate
  verifier must match the engine's or the verdict silently diverges from the sequential one; both
  sides using `PredicateVerifierService.create()` is safe. `docs/VERIFICATION-WORKERS.md` has
  runnable Node and browser scripts.
- `ITokenEngine.dispose?()` (new, optional) terminates the pool. Workers spawn LAZILY, so building
  an engine still costs nothing — which matters because Sphere rebuilds it on every address switch
  and api-key change.
- **Per-address engine lifecycle corrected while wiring that up.** Every tracked address builds its
  OWN engine, so with `verification` enabled each may own its own worker pool:
  - `_tokenEngine` now follows the ACTIVE address. It did not: a re-visit does not re-run
    `initializeAddressModules`, so the field kept naming whichever address was initialised last —
    and `setOracleApiKey()` then terminated THAT address's pool (while it kept running in the
    background) and leaked the active one's.
  - `setOracleApiKey()` rebuilds for the active address, updates that address's own module-set
    record (a stale entry would hand it a disposed engine on the next switch back), and disposes
    only the engine it actually replaced.
  - `destroy()` disposes EVERY per-address engine, not just the active pointer — a wallet that has
    visited three addresses was leaving three pools behind, which can keep a Node process alive.
- No worker module enters either bundle when unused: we import only the deep `lib/**` paths we
  already used (verified — `worker_threads` appears solely in the Node bundle's pre-existing
  undici/webidl code, identically under 2.0.1).


### Changed — `payments.sync()` is a flush; the IPFS-era merge machinery is gone

`sync()` once merged remote TXF state back into the wallet. Only the IPFS provider ever supplied
any. **All three remaining providers** — wallet-api, IndexedDB, file — implement `sync()` as
"save and return the input unchanged" (`added: 0, removed: 0, merged: localData`), so the merge
path had nothing to merge.

`sync()` is retained and still called by consumers, but it is now what it actually does: a write
to every configured provider. **The returned counts are always zero.**

Removed with it:

- `_doSync`'s merge application — address-mismatch rejection, merged-nametag restore,
  `parsedTokenCache` rebuild and merged-history import, all operating on data identical to what
  was sent.
- The push-sync path: `subscribeToStorageEvents`, `unsubscribeStorageEvents`,
  `debouncedSyncFromRemoteUpdate`, `storageEventUnsubscribers`. **No implementation has provided
  `TokenStorageProvider.onEvent` since IPFS was removed**, so this could never fire. The optional
  `onEvent` member is dropped from the port, along with the now-dead bridge in `core/Sphere.ts`.

**This also fixes a latent bug** the earlier analysis recorded: `syncDebounceTimer` was shared by
two debouncers doing *different* work — a storage-remote-update sync and an inventory wake resync
— so each cancelled the other, and `unsubscribeStorageEvents()` silently dropped a pending
inventory resync. With the storage-event debouncer gone the field has a single owner and is
renamed `inventoryDebounceTimer`.

**Also removed: the `sync:provider` event.** It reported per-provider merge counts that are now
structurally zero, and it had **no subscriber** — not in the SDK, not in the Sphere frontend. A
review caught the flush emitting `success: true` unconditionally even when a provider's `save()`
failed; deleting the event is the honest fix, since `storage:degraded` already reports an
active-provider failure.

**Fixed in review (P1):** `teardownDeliveryPump()` did not clear the inventory-wake debounce. The
only thing that used to clear it was `unsubscribeStorageEvents()`, removed here — so a wake
landing within the debounce window could survive `destroy()` and resync into a wallet whose token
map had just been cleared (`destroy()` leaves `deps` set), or cross an address switch. Now cleared
alongside the rest of the wake/poll teardown, with a test verified RED without the fix.

Three tests covering the merge path were deleted. The capabilities they touched survive on the
`load()` path and stay covered there: history import by
`PaymentsModule.history-sync.test.ts` ("should import `_history` entries from loaded TXF data")
and `PaymentsModule.history.test.ts` ("should migrate legacy KV history to new store on load");
nametag recovery by `PaymentsModule.test.ts` ("should recover nametags from storage on load()").
No test was weakened.

### Removed — the Nostr token-delivery rail

Assets ride the delivery port exclusively. `TransportDeliveryAdapter` (the fallback that wrapped
the Nostr relay in the delivery interface) is deleted, along with the `transport.onTokenTransfer`
subscription, `handleIncomingTransfer` (the Nostr envelope wrapper around the real ingest,
`handleV2Transfer`), and `receive()`'s `fetchPendingEvents` branch.

**Breaking:** a composition with no delivery provider can no longer send or receive assets.
`send()` and `receive()` throw `INVALID_CONFIG` with a message naming the fix, rather than
dereferencing null deep in the send path. Non-payment Sphere modules (DMs, group chat, market)
are unaffected and still initialize normally — the check is at the point of use, not at
`initialize()`.

Nostr is untouched as a rail for identity bindings, DMs and group chat. `transport.resolve` is
still how a recipient's chain pubkey is found, and `resolveTransportPubkey` still supplies history
metadata.

**Tests: 27 assertions across 6 files were translated, not weakened.** They asserted on the
`transport.sendTokenTransfer` mock; they now assert on the delivery port that actually carries
the token. The money-safety cases are unchanged in meaning — a post-certification delivery
failure still must not fail the sender (#621), the journaled blob still replays, and the
`transferId`/blob assertions still hold. A new `tests/support/memory-delivery.ts` provides a
minimal `DeliveryProvider` with failure injection; `multi-token-send` keeps its own clock-aware
one because it asserts delivery *timing*. Test count is unchanged at 3,113.

**Fixed in review (P1):** `load()` replayed the `PENDING_V2_DELIVERIES` journal unconditionally.
With no delivery provider composed — now an explicitly supported state — `attemptDeliveryWithBackoff`
dereferenced null, the failure was counted as a delivery attempt, and after
`MAX_DELIVERY_REPLAY_ATTEMPTS` the entry was marked `undeliverable`, permanently excluding
already-certified funds from auto-replay even once a provider was composed. The replay is now
guarded on `this.delivery`, mirroring the incoming pump five lines below it. Covered by a test
that is verified RED without the guard.

**Now dead, not removed here:** `TransportProvider.sendTokenTransfer` / `.onTokenTransfer` have
zero production callers. Removing them is a transport-layer change and gets its own PR.

### Removed — the archived / forked TXF token stores

Dead since the v1 removal. `archiveToken` calls `tokenToTxf`, which does `JSON.parse(sdkData)`;
a v2 token's `sdkData` is hex-of-CBOR, so the parse throws, `tokenToTxf` returns `null` and
`archiveToken` returns early. **No v2 token has ever been archivable**, so these maps could only
hold pre-cutover leftovers and nothing could add to them.

**Breaking — 8 documented public methods removed** from `PaymentsModule`
(`docs/API.md` "Methods: Archives" and "Methods: Forked Tokens" are deleted with them):
`getArchivedTokens`, `getBestArchivedVersion`, `mergeArchivedTokens`, `pruneArchivedTokens`,
`getForkedTokens`, `storeForkedToken`, `mergeForkedTokens`, `pruneForkedTokens`.

Every one had zero callers outside `PaymentsModule` except `getArchivedTokens`, which
`AccountingModule` used at 4 sites to scan `txf.transactions` for invoice attribution — a v1-only
structure that no v2 token carries. Those scans are removed too, so **accounting no longer reaches
into payments for archives**.

Also removed: `archiveToken` and its 5 call sites in `addToken`/`updateToken`/`removeToken`, the
`archivedTokens` / `forkedTokens` fields and their persistence in `createStorageData` /
`loadFromStorageData`, and four module-level helpers left with no callers —
`findBestTokenVersion`, `pruneMapByCount`, `isIncrementalUpdate`, `countCommittedTxns`.

Wallets carrying archived entries from the v1 era will drop them on the next save. Those entries
described v1 tokens, which have been unspendable since the cutover and undisplayed since the v1
removal.

No test changed: **not one test touched any of this** — which is also why it is worth stating that
the safety argument here is the `tokenToTxf` no-op above, not test coverage.

### Changed — accounting detached from payments; sends no longer carry on-chain memos

`PaymentsModule` no longer produces on-chain memos. `parseInvoiceMemoForOnChain` was the sole
producer, and it only ever encoded invoice-shaped memos — plain memos were already
transport-only. **Every memo is now transport-only.**

**Breaking:**

- `TransferRequest.invoiceRefundAddress` and `TransferRequest.invoiceContact` are removed.
- `PayInvoiceParams.refundAddress` and `PayInvoiceParams.contact` are removed. Both were
  documented as *"embedded in the on-chain TransferMessagePayload"*; with no on-chain message
  they were validated and then discarded. Removing them makes that a compile error rather than a
  silent no-op, and drops `INVOICE_INVALID_REFUND_ADDRESS` / `INVOICE_INVALID_CONTACT` from
  `payInvoice`'s failure modes.

**Functional consequence, stated plainly:** `AccountingModule` attributes an incoming invoice
payment by reading the on-chain memo (`engine.readMemo`). Nothing writes one any more, so
**recipient-side invoice attribution no longer works for new payments** — invoices will not
advance to PARTIAL/COVERED from inbound money, and `invoice:payment` / `invoice:covered` will not
fire for it. Attribution of payments sent *before* this change is unaffected. This is a
deliberate step in retiring accounting, not an oversight.

**Fully detached.** `modules/payments/` now imports nothing from `modules/accounting/`.
`IntentPayloadV1.invoiceRefundAddress` / `.invoiceContact` are gone and the resume path no longer
derives a memo.

The memo is an input to the transaction, so in principle a resume must rebuild byte-identical
data — an intent persisted with an invoice memo would otherwise match-verify against a different
transaction hash. That window is empty in practice: the only producer of an `INV:` memo is
`accounting.payInvoice`, whose sole in-repo caller is `SwapModule`, which the Sphere wallet does
not use (0 references). The Connect invoice intents are not enabled. The memo pattern requires
exactly 64–68 hex characters, so it cannot arise by hand. No shipped path can have created such
an intent.

Five tests covered removed behavior. One was re-pointed — the send path now asserts that **no**
memo reaches the chain, not even an invoice-shaped one, which is the whole contract. Four
`payInvoice` validation tests were deleted: they asserted runtime rejection of parameters that no
longer exist, and the type system now rejects them at compile time. No test was weakened.

### Removed — the Nostr payment-request channel

Payment requests ride wallet-api (sdk-changes S4). The Nostr fallback is gone, so
`PaymentsModule` no longer has two implementations of one concept.

**Breaking:** a composition without the wallet-api payment-request capability can no longer
send or receive payment requests. `sendPaymentRequest()` now returns
`{ success: false, error: 'Payment requests require the wallet-api payment-request capability' }`
instead of falling back to Nostr — an explicit refusal at the call site rather than a silent
no-op. `transport.onPaymentRequest` / `onPaymentRequestResponse` subscriptions are no longer
installed, and `sendPaymentRequestResponse` no longer has a transport leg.

Removed with it: `handleIncomingPaymentRequest`, `handlePaymentRequestResponse`, the
`unsubscribePaymentRequests` / `unsubscribePaymentRequestResponses` fields and their teardown.
`dispatchPaymentRequestResponse` stays — it is shared, and the wallet-api channel uses it.

This narrows the S7 covenant deliberately: payment requests are now wallet-api-only, while
storage and delivery remain swappable interfaces with contract suites. Nostr is untouched
elsewhere — it remains the rail for identity bindings, DMs and group chat.

**Also removed — two payment-request fields that the wallet-api path never carried.**
`PaymentRequest.recipientNametag` and `PaymentRequest.metadata` were only ever transmitted by the
deleted Nostr wire; `sendWalletApiPaymentRequest` forwards assets, the encrypted memo envelope and
`expiresAt` only. Leaving them declared would have meant a caller supplying them got `success:true`
with the values silently dropped. `IncomingPaymentRequest.recipientNametag` / `.metadata` are gone
for the same reason — `surfaceIncomingPaymentRequest` never set them, so they were permanently
`undefined`. Removing them turns a silent loss into a compile error.
`OutgoingPaymentRequest.recipientNametag` is unaffected — the wallet-api path still sets it.

One test was re-pointed, not deleted: `PaymentsModule.payment-requests.test.ts` previously
asserted "compositions WITHOUT wallet-api keep the Nostr payment-request path"; it now asserts
that no transport subscriptions are installed and that sending is refused with a wallet-api
error. No test was weakened.

### Removed — IPFS/IPNS token sync

Sphere syncs tokens through wallet-api. The IPFS rail was opt-in
(`tokenSync.ipfs.enabled`), off by default, and is gone: **-8,608 lines** across 42 files.

**Breaking:**

- The **`./impl/browser/ipfs` export subpath** is removed, along with
  `IpfsStorageProvider`, `createBrowserIpfsStorageProvider`, `createNodeIpfsStorageProvider`
  and every IPNS helper.
- **`tokenSync` is removed** from `createBrowserProviders` / `createNodeProviders`, as are
  `IpfsSyncConfig`, `NodeIpfsSyncConfig`, `NodeTokenSyncConfig`, `TokenSyncConfig` and the
  `ipfsTokenStorage` field on the returned providers. Its other backends (`file`, `cloud`,
  `mongodb`) were declared but never implemented and went with it.
- **Constants** `DEFAULT_IPFS_GATEWAYS`, `DEFAULT_IPFS_BOOTSTRAP_PEERS`, `UNICITY_IPFS_NODES`,
  `getIpfsGatewayUrls`, and `NetworkConfig.ipfsGateways`.
- **Dead config types** removed from the public surface (they reach consumers via
  `export * from './types'` but describe a constructor config `Sphere` does not accept, and had
  zero users): `SphereConfig`, `StorageProviderConfig`, `TransportProviderConfig`,
  `AggregatorProviderConfig`, `LoggingConfig`.
- **Dependencies dropped:** `ipns`, `multiformats`, `@libp2p/crypto`, `@libp2p/peer-id`
  (peer + optional + peerDependenciesMeta), and `@libp2p/bootstrap`, `@libp2p/interface` from
  devDependencies. The SDK's only remaining peer dependency is `ws`.

**Unchanged:** `TokenStorageProvider` stays a swappable interface with a shared contract suite —
only the IPFS implementation of it is gone. Nostr is untouched here; it remains the rail for
identity bindings, DMs and group chat. `sphere.payments.sync()` and the multi-provider merge
methods still exist and work against any storage implementation.

**Deferred:** `Identity.ipnsName` stays. It is a required field of the persisted TXF `_meta`
(`types/txf.ts`), so removing it is a storage-format change and gets its own PR.

One integration test was deleted rather than re-pointed: `tests/integration/history-sync.test.ts`
existed to drive `mergeTxfData` through a mock IPFS provider. Its non-IPFS property — history
read back from persisted TXF — remains covered by
`PaymentsModule.history-sync.test.ts` ("should import `_history` entries from loaded TXF data")
and `PaymentsModule.history.test.ts` ("should migrate legacy KV history to new store on load").
No test was weakened.

### Changed — compatibility-gate refusals now name the versions

A rejected handshake said `SDK version below the required minimum` and stopped there. The
numbers were in `error.data` all along, but every UI in the fleet renders `error.message` and
nothing else, so the one thing a developer needed — *which* version to move to — was the one
thing never shown.

- `checkCompatibility` now quotes both sides in `message`:
  `SDK version 0.11.9 is below the required minimum 0.12.0`,
  `Connect protocol 2.0 is below the required minimum 2.1`,
  `Incompatible Connect protocol version: app speaks 1.0, wallet speaks 2.1`.
  A client that sent no `sdkVersion` reads `SDK version unknown (not reported) is below …` —
  a distinct failure from an old version, and one a developer would otherwise chase in the
  wrong place.
- New `data.requiredProtocol` on a MINOR-floor refusal (the floor the wallet demands). The
  SDK floor already published `requiredSdk` / `actualSdk`; those are unchanged.
- Nothing else moved: same error codes, same `reason` values, same wire shape. Any UI that
  prints `error.message` gains the versions with no code change.
### Removed — the last v1 token remnants

The v2 cutover left v1 code paths behind to keep stored v1 TXF tokens *displayable*.
Those paths are now gone. Stored v1 tokens are unspendable (and have been since the
cutover); they are no longer parsed for display, no longer validated, and report as
`UNKNOWN` if surfaced.

**Breaking:**

- **`OracleProvider.validateToken()`** — removed from the interface and from
  `UnicityAggregatorProvider`. Token verification is entirely the engine's job
  (`engine.verify` + `engine.isSpent`). Custom `OracleProvider` implementations no
  longer need to supply it. The `ValidationResult` type it returned is removed with it,
  including its re-export from the root entry point. **This also deletes a latent data
  bug** rather than fixing it: `validateToken` caught *all* errors — including network
  failures — and returned `{valid: false}` instead of throwing, so a single gateway
  outage during `validate()` durably marked **every** stored v1 token `'invalid'` and
  persisted it, while the v2 branch fifteen lines above had an explicit
  "never invalidate funds on an outage" guard.
- With `validateToken` gone the oracle issues **no JSON-RPC calls at all** — it is now
  purely a network-config provider, as its own docstring already claimed. The internal
  `rpcCall`/`ensureConnected` plumbing and the spent-state cache are removed.

**Behavior:**

- `payments.validate()` is v2-only. A stored v1 relic is neither reported valid nor
  marked invalid — it is left untouched, because the engine cannot read it and guessing
  corrupts the user's view of their legacy holdings.
- `parseTokenInfo()` no longer contains the v1 TXF JSON display parser (this also
  removes a 37-line literal clone between its `genesis.coinData` and `state.coinData`
  branches).
- `load()` no longer terminalizes orphaned pending-V5 tokens into `'invalid'`; that
  migration ran on every load since the cutover and has served its purpose. The legacy
  `PENDING_V5_TOKENS` key is still dropped so it does not linger.

**Deliberately kept:** the non-blob key-derivation branch in `parseSdkDataCached`.
Despite reading the legacy JSON shape it is **not** a v1 feature — tombstone and journal
dedup are storage-level and version-agnostic, keyed by `(tokenId, stateHash)`, and the
tombstone suite covers both stored shapes on purpose. Removing it would have silently
weakened dedup in the money path.

**Also kept:** the archived/forked `TxfToken` stores. They look like v1 remnants but
have four live consumers in `AccountingModule` (invoice payment attribution) and no real
test coverage — they are Stage 10 of `docs/PAYMENTS-REFACTOR.md`, which requires
characterization tests first.

Verified: typecheck and lint clean, 210 test files / 3,329 tests green, and the **live
testnet2 e2e suite green** (6 files / 35 tests — including `payments-v2.testnet2` and
`token-engine.testnet2`), identical to the pre-change baseline.

### Removed — dead code in `PaymentsModule` (no behavior change)

Verified-unreachable code removed from `modules/payments/PaymentsModule.ts` (**7,179 → 7,025
lines**, −154). Every item was confirmed to have no reader repo-wide before deletion; the full
suite is green (213 files / 3,374 tests) and typecheck/lint/build are clean. Analysis and the
staged plan for the rest live in [`docs/PAYMENTS-ANALYSIS.md`](docs/PAYMENTS-ANALYSIS.md) and
[`docs/PAYMENTS-REFACTOR.md`](docs/PAYMENTS-REFACTOR.md).

**Breaking (public surface):**

- **`payments.getPendingTransfers()`** — removed. It always returned `[]`: nothing anywhere
  wrote `STORAGE_KEYS_ADDRESS.PENDING_TRANSFERS`, so the backing map was permanently empty. The
  storage key itself is retained (the wallet-clear and network-isolation suites assert on it).
- **`payments.waitForPendingOperations()`** — removed. Zero callers; `core/Sphere.ts` documents
  in a comment that address switching deliberately does *not* use it. The `pendingBackgroundTasks`
  array it drained was therefore an unbounded leak, and is removed with it.
- **`ProofPollingJob`** — removed. A v1 NOSTR-FIRST relic with no referent since the v2 cutover;
  it reached consumers only via `export *`, never named in the root entry point.
- **`payments.send(request, internal?)`** — the undocumented second parameter is gone.
  `existingReservationId`/`existingSplitPlan` existed only for `instantSplitSend`, deleted in the
  v1 cutover; nothing passed it, so both `existingSplitPlan === undefined` guards in the #625/#677
  re-plan loop were constant-true and are simplified away.

**Internal:** the write-only transfer OUTBOX (`saveToOutbox`/`removeFromOutbox`/`loadOutbox`) is
removed — it was never replayed (recovery runs off `PENDING_V2_DELIVERIES`), so it cost three
storage round-trips per send for nothing. The `_outbox` TXF storage field is unrelated and
unchanged. Also removed: `reloadNametagsFromStorage`, `createTombstoneFromToken`, a local
`fromHex` duplicating `core/crypto.hexToBytes`, and an unused `ParsedTokenPool` import. One test
asserting the deleted outbox lifecycle was removed (`PaymentsModule.tokenTransfers.test.ts`); no
test was weakened.

### Added — `ERROR_CODES.INTENT_OUTCOME_UNKNOWN` (4201), and a rule about what a host may claim

**Read this before upgrading if your dApp spends.** Once `onIntent` has been called, a host may
report the intent's RESULT or that the OUTCOME IS UNKNOWN. It may never assert that nothing
happened — it is not the party that knows.

Previously it did. The host's intent deadline was shorter than `ConnectClient`'s own timeout, so
the host was always first to give up, and it gave up with `INTENT_CANCELLED` (4200) — "the user
declined and nothing happened". The clock included the human's decision time, so confirming at
80 s meant the transfer was already on the wire when the deadline fired at 90 s; the real result
was then dropped. `setLocked()` / `revokeSession()` / `setUnavailable()` had the same shape,
settling a delegated intent with 4009 (whose documented advice is "retry after
`wallet:unlocked`") or 4001. Either one, on a spend the wallet had already submitted, is a
paid-but-not-credited order and a **double spend on the natural retry**.

- **`INTENT_OUTCOME_UNKNOWN` (4201)** — the intent reached the wallet and the answer was lost.
  **Do not retry**; reconcile out of band, then decide. Emitted by the host on a deadline, a
  lock, a logout or a teardown, and by `ConnectClient` for its own intent timeout and for a
  disconnect while an intent is pending.
- The host intent deadline is now **longer** than the client's, so the host is never the first to
  give up. If you pass `intentDeadlineMs`, keep it above your `intentTimeout`.
- A wallet answering an accepted intent with `WALLET_LOCKED` or `NOT_CONNECTED` is downgraded to
  4201: both describe the CHANNEL and say nothing true about the spend. `USER_REJECTED` is
  **not** downgraded — a decline before submission is a real, retryable rejection, and it is the
  wallet's job not to offer a cancel control once the transfer is on the wire.
- `WALLET_LOCKED` (4009) stays retryable for **queries**. Its "retry after unlock" advice was
  never safe for an intent.

### Added — graceful wallet lock (Connect protocol `2.0` → `2.1`)

A wallet lock used to destroy the dApp session: every request after it answered
`NOT_CONNECTED` (4001), and in iframe mode the host object itself was torn down, so a dApp
either hung for its full client timeout or disconnected. A lock is now a **state, not a
teardown** — the session survives it.

- **`ERROR_CODES.WALLET_LOCKED` (4009)**, carrying `data: { reason: 'locked' }`. Discriminate on
  the code, never on the message text.
- **Three new wallet events**, all auto-pushed and no longer subscribable:
  `wallet:unlocked` (carries the current identity), `wallet:disconnected` (the teardown signal —
  `revokeSession()` previously sent nothing at all, so a dApp only learned it was disconnected at
  its next 4001), and `wallet:locked` keeping its name. `sphere_subscribe` on any of the four
  answers success WITHOUT attaching them to `Sphere.on()` — the host pushes them unconditionally,
  so "you are subscribed" is true, and attaching them would be the bug (`Sphere.on()` accepts any
  string and never emits for these). The unlock edge also still pushes `identity:changed`, which
  the Connect 2.0 docs named as the only unlock signal.
- **`SphereHandshake.locked` / `ConnectResult.locked`** — a resume with a matching `sessionId`
  succeeds while the wallet is locked, which is the common case of a dApp that reloaded mid-lock.
- **`ConnectHost.setLocked()` / `.setUnavailable()` / `.getState()` / `.walletState`** — the
  wallet-binding axis is now explicit and orthogonal to the session.
- **`ConnectHostConfig.origin` / `.onLockedRequest` / `.initialWalletState` /
  `.requestDeadlineMs` / `.intentDeadlineMs` / `.handshakeDeadlineMs`.** `onLockedRequest` is
  notify-only and must never raise a credential surface: a dApp request may trigger a *consent*
  prompt, never a password field.
- **`onIntent` gains a 4th argument** (`IntentContext`) with the host deadline and an
  `AbortSignal`. The wallet must dismiss its modal on abort, otherwise the host's own deadline
  manufactures the double-submit it exists to prevent.
- **`ConnectClient.walletProtocol` / `.walletLocked`.** A Connect 2.0 wallet never emits
  `wallet:unlocked`, so a dApp waiting for one against an old wallet waits forever —
  `walletProtocol` is how you feature-detect.

### Fixed

- **Every accepted request is now answered exactly once.** A request in flight when the wallet
  locked answered `-32603` with a raw JS message, `sphere_getIdentity` returned `undefined` **as
  success** (which a dApp reads as "the wallet has no identity"), and a delegated intent whose
  `onIntent` threw was never answered at all — the throw reached `handleMessage`'s catch, which
  logged and sent nothing, so the dApp hung for its full `intentTimeout`.
- **Internal JS error text no longer crosses into a third-party dApp.** Only our own
  `SphereError` messages are forwarded (they are DX); anything else becomes a fixed string.
- **`updateSphere()` re-arms subscriptions.** It re-subscribed only `identity:changed`, and it is
  also the address-switch path — so a plain address switch already killed every
  `sphere_subscribe` stream a dApp held, permanently, because `ConnectClient.on()` fires the
  subscribe once and never retries.
- **The intent and handshake paths are rate-limited.** `checkRateLimit()` was reachable only from
  the query path, leaving the money path and the approval-UI path unmetered.
- **A cold-start-locked host no longer answers `INCOMPATIBLE_NETWORK` (4008) to every origin**
  with `walletNetwork { id: -1 }` — a leak to an unapproved origin, and a lie about the cause.
- **`Sphere.destroy()` zeroes `_mnemonic`, `_masterKey` and `_password`** and the three key
  getters are guarded by `ensureReady()`. It cleared `_identity` only, which made the wallet's own
  "keys leave memory" comment false. `Sphere.encrypt()` now fails **closed** for a
  password-protected wallet instead of silently rewriting an encrypted record as plaintext, and
  `PaymentsModule.destroy()` clears its token cache — a destroyed module kept answering balance
  queries.
- **`connect/version.ts` is pinned to `package.json` by a CI step that runs before the build.**
  The file is regenerated by `prebuild`, so any check placed after the build inspected the
  repaired copy and could never catch a committed-stale `SDK_VERSION` (it was `0.11.15` against
  `package.json` `0.12.0`).

### Behaviour changes

Two things a dApp can observe. Neither breaks an old dApp — a Connect 2.0 client that tears its
connection down on `wallet:locked` behaves exactly as it does today — but both are visible:

- **`wallet:locked` changed meaning.** It used to be followed by a revoked session; the session
  now survives. A dApp that disconnects on it still works, but disconnects unnecessarily and
  orphans a live host-side session until its TTL.
- **`sphere_disconnect` now works while locked.** It previously answered 4001, and the client
  swallowed that and cleaned up anyway — so `config.onDisconnect`, the only hook that revokes a
  persisted origin approval, never fired, and the next silent `autoConnect` reconnected with no
  prompt.

`notifyWalletLocked()` is **removed, not aliased**: its old meaning was *revoke* and its new one
would be *lock*, so an alias would be a silent runtime inversion at every wallet call site.
`CONNECT_MIN_SDK_VERSION` does not move.

Two more a wallet integrator should know:

- **The locked → live edge fails closed.** It revokes instead of unlocking when the returning
  wallet's `chainPubkey` differs from the one frozen at lock time, when either side is UNKNOWN
  (an absent identity is not evidence of sameness — and calling `sphere.destroy()` before
  `setLocked()` manufactures exactly that), or when the `networkId` changed. A spurious revoke
  costs a re-handshake, which is silent for an already-approved origin; the alternative is
  handing a preserved session to a different wallet or a different chain.
- **`PostMessageTransport` pins the peer WINDOW**, not just the origin, in both directions. An
  injected same-origin iframe passes any origin allow-list, and wallet event frames now decide
  the client's authoritative identity. `targetOrigin` is normalised with `new URL(...).origin`,
  so passing a full wallet URL (with a path, or a trailing slash) works.

### Changed — state-transition-sdk 2.0.1 (was 2.0.0-rc.68bc1e5)
- **Base SDK bumped to the stable `@unicitylabs/state-transition-sdk@2.0.1` release** (37 commits
  past the rc pin). Token verification/realization now goes through the SDK's shared
  `VerificationContext` (carried in `EngineDeps`); `StateMask` is a typed class (the HKDF-derived
  realization bytes are wrapped via `StateMask.fromBytes`, determinism unchanged); the split model
  binds each output's FULL payment payload (`SpherePaymentData`, memo included) into the
  allocation proofs — output token type is inherited from the source, no longer chosen per
  request. Split checkpoint records `…@2.0.1` as its wire-governing SDK version (an rc-era
  checkpoint resumes as a LOUD `SplitCheckpointLostError` byte-drift, by design).
- **Token issuance verification is fail-closed upstream (2.0.1, state-transition-sdk-js#137):**
  `TokenIssuanceVerifierService` now rejects any token whose type has no registered issuance
  verifier, and `VerificationContext` no longer defaults its verifiers — all must be passed
  explicitly. Sphere token types are generated per token (`TokenType.generate()`), so there is no
  fixed type to register a policy for; the engine constructs its context with an explicit
  `new TokenIssuanceVerifierService(false)` (the same opt-out upstream's own examples use).
  Verification behavior is unchanged.
- **Value-model contract tightened (upstream):** asset amounts must be strictly positive and a
  payment collection holds 1..256 assets — `SpherePaymentData` rejects zero/empty loudly
  (`VALIDATION_ERROR`). `AggregatorClient` now refuses an API key over plaintext `http://`.

### Removed
- **Self-issued `UnicityIdToken` mint** (`createUnicityIdMinter`, `token-engine/unicity-id.ts`):
  upstream deleted the unicity-id/nametag primitive in 2.0.0 (state-transition-sdk-js#132), so the
  best-effort on-chain claim minted at nametag registration is gone. Runtime behavior is
  unchanged — name resolution was already Nostr-binding-only and the stored token was never
  consumed. Stored `NametagData` entries remain readable.

### Fixed — heavy-wallet request storm (#642)
- **`PaymentsModule.load()` is single-flight:** the 30s inventory poll backstop and the
  `inventory` wakes funnel into `load()` via `resyncInventory()`; on a wallet whose load outlives
  the poll interval, uncoalesced calls stacked concurrent full loads — each with its own complete
  history hydration. Same-owner concurrent callers now share the in-flight load (plus exactly one
  trailing re-run so a wake that raced a load still converges); a different-owner call (re-init
  mid-load) serializes behind the stale load and runs fresh.
- **Incremental history hydration:** after one completed hydration per owner, later pulls page
  newest-first only until the first non-empty page with nothing new, and MERGE into the cache
  (also preserving local entries whose §10 POST hasn't landed yet). Before, every resync
  re-paginated from page 0 — on a wallet whose history overflows `MAX_HISTORY_HYDRATION_PAGES`
  that was 100 `GET /v1/history` pages every 30 seconds, forever (measured: 2,646 requests in
  8 minutes from one idle tab, 84% history pages). A pull cut off by the page cap still replaces
  the cache (merging would hide the gap).
- **Per-request timeout in the wallet-api client:** `WalletApiClientConfig.requestTimeoutMs`
  (default 30 000 ms, `0` disables; plumbed through `WalletApiCompositionConfig`). A stalled
  request aborts via `timeoutSignal()` (the #617 older-WebView guard, NOT bare
  `AbortSignal.timeout`) and surfaces as the transient `NETWORK` class, so the #630 retry policy
  applies unchanged (GETs retry, writes don't). Without it, requests starved by a connection-pool
  pile-up hung indefinitely and eventually failed the background token-storage save — the
  `storage:degraded` red-toast storm. Blob transfers and the wake socket are not governed by
  this timeout.

### Added
- **wallet-api client resilience (#630):** the §16 REST client now rides out transient failures
  instead of surfacing them raw. Idempotent GETs retry a dropped/reset connection (a DNS /
  `ENOTFOUND` blip) with bounded exponential backoff **+ full jitter**; a `429` retries on any
  method and a `503` on GETs, both honoring the server `Retry-After` (capped). Tunable via
  `WalletApiClientConfig.retry` / `WalletApiCompositionConfig.retry` (default-on; `false` disables).
  The three background pumps (mailbox, payment-requests, inventory) no longer dump a full
  `WalletApiError` stack every 30 s tick during an outage — a transient network failure is a single
  `debug` line, escalating to one `warn` only after several consecutive failures, with a recovery
  line when it clears; non-network faults stay loud and immediate. Adds `WalletApiRetryConfig` and
  `HeadersLike`; extends `FetchResponseLike` with an optional `headers` accessor. `payments.send`
  transient-failure safety is unchanged — a wallet-api NETWORK error never re-mints a `transferId`;
  same-`transferId` E.2 resume already covers it.
- `parseTokenAmount(value, decimals)` / `safeParseTokenAmount(value, decimals)` — strict
  human-readable → smallest-units parsing with ethers `parseUnits` semantics. `parseTokenAmount`
  throws `SphereError('INVALID_AMOUNT')` on empty/non-string input, non-decimal strings (sign,
  scientific notation, hex), and fractional digits exceeding `decimals` (no silent truncation);
  `safeParseTokenAmount` returns `null` instead of throwing (for live UI input). Adds the
  `INVALID_AMOUNT` error code.

### Removed
- **BREAKING:** Removed `toSmallestUnit` — it silently returned `0n` on invalid input and
  truncated excess precision (a money-safety footgun). Use `parseTokenAmount` (strict) or
  `safeParseTokenAmount` (UI input). Display helpers `toHumanReadable` / `formatAmount` are unchanged.
- **BREAKING:** Removed the entire L1 (ALPHA blockchain) layer — `sphere.payments.l1`, the `L1` namespace, `L1Config`, `identity.l1Address`, the `sphere_l1GetBalance` / `sphere_l1GetHistory` Connect queries, the `l1_send` intent, and the `l1:read` / `l1:transfer` permission scopes. Wallets are now L3-only.

### Fixed — history disappears on reload (#549)

- **History reload (#549, the HISTORY twin of #521):** in the wallet-api
  composition `PaymentsModule.loadHistory()` read from the local token storage
  provider's `getHistoryEntries()`, but the thin `WalletApiTokenStorageProvider`
  keeps no history — so a reloaded instance (tab refresh) fell into an empty KV
  fallback and rendered an empty transaction history, even though every send /
  receive POSTs the record to the server's §10 log. `loadHistory()` now rebuilds
  `_historyCache` from `walletApi.listHistory()` (newest-first keyset pages until
  `more:false`, deduped by `dedupKey`) whenever the `walletApi` client is
  present; the S6 `memo` / `counterpartyNametag` envelopes are decrypted with the
  owner's own field key on read-back (§8.3). Compositions without `walletApi`
  keep the legacy local path. The `PaymentsWalletApiPort` gains a `listHistory`
  member (the READ side of the §10 client-written log). Regression: send→reload
  (SENT record, memo decrypted) and receive→reload (RECEIVED record, sender
  nametag + memo decrypted) against the fake backend, asserting the in-session
  and post-reload sets match (no loss, no dupes).

### Fixed — reload renders an empty wallet (#521)

- **Thin-provider reload (#521):** `WalletApiTokenStorageProvider` persisted
  its inventory cursor durably while the item view lived only in process
  memory, so a reloaded instance (tab refresh) delta-synced from the warm
  cursor into an empty view and rendered an empty wallet. The first sync of
  each instance/identity session is now always a full pull (both `load()`
  entry paths and the lazy-view merge benefit); deltas resume within the
  session.

### Fixed — incident 2026-06-12 hardening (#515, #516)

- **Fail-closed composition invariant (#515 F1):** wallet-api CUSTODY
  artifacts (the thin `WalletApiTokenStorageProvider`, delivery custody
  `'inventory'`) composed without the `walletApi` client now throw
  `INVALID_CONFIG` at `PaymentsModule.initialize`/`Sphere.init` instead of
  silently running local-custody semantics. `TokenStorageProvider` gains an
  optional `requiresWalletApi` marker. `Sphere.init` now forwards the
  `delivery`, `walletApi` and `communications` options to
  `Sphere.create`/`Sphere.load` — previously they were silently dropped.
- **Checked SaveResult (#515 F2):** `PaymentsModule` now checks
  `SaveResult.success` of the ACTIVE custody provider. User-facing flows
  (mint, the send pipeline's custody writes) fail loudly (`STORAGE_ERROR`);
  background saves emit the new `storage:degraded` event.
- **Surfaced wallet-api session state (#515 F3):** a failed sign-in is
  recorded (readable via `sphere.walletApiSessionStatus`) and emitted as the
  new `walletapi:session` event (`'offline'`/`'online'`); boot stays
  non-blocking.
- **Double-pay hazard (#516):** `WalletApiClient.abortIntent` flips the LOCAL
  intent copy to `'aborted'` even when the server abort cannot land (dead
  backend); the unlanded abort is replayed by `resyncOpenIntents`
  (PUT + abort), so a send that failed at `putIntent` can never be re-executed
  by `resumeOpenIntents` after reconnect.

### BREAKING — v1 state-transition-sdk removed (v2 engine cutover)

The legacy `@unicitylabs/state-transition-sdk@1.6.1-rc` engine is gone. The
canonical package name now resolves to the v2 SDK (pinned `2.0.0-rc.6027e82`),
consumed exclusively through the `token-engine/` port. Consequences:

- **The token engine is mandatory for money movement.** `send()`,
  `mintFungibleToken()`, `accounting.createInvoice()/importInvoice()` fail
  loudly (`AGGREGATOR_ERROR` / `INVOICE_ORACLE_REQUIRED`) when the oracle does
  not supply a v2 trust base + gateway URL. Recipients must have a published
  chain pubkey (`INVALID_RECIPIENT` otherwise).
- **Removed public API:** `payments.sendInstant()`, `payments.resolveUnconfirmed()`,
  instant-split/payment-session wire types (`types/instant-split`,
  `types/payment-session`), transport `sendInstantSplitBundle`/`onInstantSplitReceived`,
  oracle `submitCommitment`/`getProof`/`waitForProof`/`isSpent`/`getTokenState`/
  `getCurrentRound`/`mint`/`getStateTransitionClient`/`getAggregatorClient`/
  `waitForProofSdk` (+ their commitment/proof/mint types).
  `ReceiveOptions` finalization options are deprecated no-ops (v2 tokens arrive
  finished — there is no finalization phase).
- **Wire compatibility:** the only supported transfer payload is `V2_TRANSFER`
  (a finished v2 token blob). Incoming v1 payloads (V5/V6 instant-split,
  NOSTR-FIRST, `{sourceToken,transferTx}`, plain token JSON) are dropped with an
  explicit error log — peers must run a >=0.8 wallet to send to this wallet.
- **Incoming v2 transfers are now verified** (`engine.verify` + ownership check
  against this wallet's chain pubkey) before entering the balance; `validate()`
  checks v2 tokens via the engine (`verify` + `isSpent`).
- **Stored v1 TXF tokens** stay visible (parsed as plain JSON for display) but
  are unspendable — there is no migration path through the removed v1 engine.
  Orphaned pending-V5 tokens are terminalized to `invalid` on load (data kept).
  Legacy v1 TXF invoices are rejected on import with an explicit error.
- **`NETWORKS.testnet` now points at testnet2** (the v2 gateway network,
  networkId 4, own token registry); `testnet2` stays as an alias. `mainnet`/`dev`
  still point at v1-era aggregators — wallet operations there fail loudly until
  those gateways are cut over to the v2 protocol.
- **`AccountingModuleDependencies.trustBase` removed** (the engine owns trust);
  `accounting.importInvoice` accepts the v2 invoice blob (hex string);
  `CreateInvoiceResult.token` is now that hex blob `string` (was the v1
  `TxfToken` object type).
- **Oracle interface gains three REQUIRED members** the v2 engine is built
  from: `getTrustBaseJson()`, `getAggregatorUrl()`, `getApiKey()` — custom
  `OracleProvider` implementations must provide them.
- **Send-failure money-safety:** finished-but-undelivered transfer blobs are
  journaled (`PENDING_V2_DELIVERIES`) and replayed on `load()`; sources
  certified on-chain during a failed send become terminal `'spent'` (never
  restored to `'confirmed'`); tokens stuck `'transferring'` after a crash are
  reconciled against the network on `load()`.
- **Unicity ID on-chain claim is minted + stored at nametag registration**
  (`registerNametag`, init/load recovery, address switch): a self-issued v2
  `UnicityIdToken` saved as `NametagData { format: 'v2-cbor', token: <hex> }`
  (`NametagData.token` widened to `object | string`). Best-effort + idempotent —
  a gateway outage never fails registration; runtime name resolution stays
  Nostr-binding-only. On networks without a v2 oracle config a warn is logged
  on each load. New exports: `createUnicityIdMinter`, `IUnicityIdMinter`,
  `UnicityIdMintResult` (token-engine).

### Added
- **Thin-wallet core (wallet-api program, sdk-changes S1/S2/S6/S7)** —
  - **`WalletApiClient`** (new `wallet-api/` module + `./wallet-api` subpath export): challenge→sign→JWT auth with mandatory challenge-template verification (`unicity:wallet-api:auth:v1\n` prefix, own-pubkey + plausible-timestamp checks — the spend key never signs unverified server text), rotating refresh tokens (`v1.<sessionId>.<secretHex>`) with rotation-reuse-revocation fallback to a fresh challenge cycle, logout; typed REST for the §16 inventory/intents/blob endpoints (amounts are decimal strings on the wire, `bigint` in types); WS wake channel via the single-use ticket flow; refresh token kept only in injected storage (never logged); non-loopback base URLs must be `https:`. The client keeps the normative LOCAL copy of open intents (E.3) and re-PUTs them on a `syncEpoch` change.
  - **S6 field encryption** (`core/field-encryption.ts`): `deriveFieldEncryptionKey` = HKDF-SHA256(wallet privkey, `sphere-fieldenc-v1`); XChaCha20-Poly1305 envelopes `"enc1." + base64(nonce ‖ ciphertext)`; `assertFieldEnvelopeShape` is the server-side prefix/base64/size-cap check (ARCHITECTURE §8.3). New dependency `@noble/ciphers`.
  - **S2 lazy storage port**: `TokenStorageProvider` gains `listInventory(since?)` (value view, tombstone deltas, no blobs), `getToken(tokenId)` (on-demand blob fetch) and `applyDelta(transferId, spent, added, opts?)`; `WholeBlobInventoryAdapter` derives all three from `load()`/`save()` so every existing whole-blob provider (File/IndexedDB/IPFS) conforms unchanged.
  - **`WalletApiTokenStorageProvider`** (impl/shared, platform-neutral): tombstone-aware delta sync with `more` loops, paginated full pull closed by a `?since=<page-1 cursor>` delta, `syncEpoch`-change handling (discard cursors → full pull → re-PUT open intents), write-behind with empty-import protection (a fresh device or failed load never pushes removals; only confirmed-spend tombstones do), `recoverRemoved()` (re-fetch + locally verify + reactivate wiped tokens; server 409 = actually spent), content-addressed blob upload (412 = already present = success).
  - **S7 storage contract suite** (`tests/contract/storage-provider.contract.ts`): one shared suite run against both `FileTokenStorageProvider` (via the default adapters) and `WalletApiTokenStorageProvider` (against `tests/support/fake-wallet-api.ts`, an in-process §16 fake whose every behavior cites its ARCHITECTURE section).
- **Delivery port + mailbox + composition (wallet-api program, sdk-changes S2-consumer/S3/S4/S7)** —
  - **`DeliveryProvider` port** (`transport/delivery-provider.ts`, exported from the root barrel): `deliver(recipientPubkey, blob, { transferId, memo? }) → { deliveryId }` (idempotent per (token, state)), `incoming(sinceCursor?)` AsyncIterable of `{ deliveryId, transferId?, senderPubkey?, memo?, fetchBlob(), cursor }` (+ optional `onWake` hook), `ack(deliveryId, 'claimed' | 'rejected')`. `deliveryId` is CONTENT-DERIVED — `hex(SHA-256(tokenId bytes ‖ stateHash bytes))`, the backend's entry_id formula (`computeDeliveryId`/`deliveryKeysFromBlob` helpers) — never a server row id. Custody (`'inventory' | 'external'`) is a composition-time constructor property, never a per-call flag; implementations keep a persistent (tokenId, stateHash) seen-set as the recipient-side replay guard.
  - **`WalletApiMailboxProvider`** (impl/shared, the S3 reference implementation): deliver = sha256 + upload-urls upload (412 = already present = success) → idempotent `POST /v1/mailbox` with the entryId verified content-derived; memos S6-encrypted before they leave the device (decrypted on incoming when the wallet key matches); incoming = `GET /v1/mailbox?since=` paging with pending-only filtering, `blobCollected` handling and byte-level re-verification of fetched blobs; ack = claim with the provider's custody (`'external'` always sends `intoInventory:false`) or reject (terminal for discovery only).
  - **`WalletApiClient` mailbox + history endpoints**: `depositMailbox`, `listMailbox`, `claimMailbox`, `rejectMailbox`, `postHistoryRecords`, `listHistory` (§6/§10/§16; decimal-string amounts, S6 envelopes verbatim).
  - **PaymentsModule rewiring (S2 consumer + S3)**: balances/coin-selection read the storage port's `listInventory()` view as LAZY records (zero blob downloads; `Token.lazy`); the send path runs awaited `putIntent` (E.3) → `getToken()` only for the SELECTED sources → engine transfer/split seeded by ONE per-send `transferId` → journaled `deliver()` through the delivery port (the `transport.sendTokenTransfer` V2_TRANSFER leg is gone; without a composed port a `TransportDeliveryAdapter` preserves the relay path through the same seam) → one `applyDelta` carrying the send's transferId (inventory-custody compositions) → `completeIntent` (uniform E.3 close) → dedupKey'd `POST /v1/history` with S6-encrypted memo/nametag. The `PENDING_V2_DELIVERIES` journal + replay-on-load now point at the port (the journal records the recipient's CHAIN pubkey). Incoming deliveries feed the existing transport-agnostic `handleV2Transfer` from `incoming()` (poll + wake + one-shot `receive()`); local-verification failures `ack('rejected')` and surface as the new **`transfer:invalid`** event. New public `resumeOpenIntents()` re-runs open intents deterministically (conflicts abort per E.2). SpendQueue/TokenReservationLedger and the Nostr DM/group-chat/nametag paths are untouched.
  - **S4 composition** (impl/shared/wallet-api): `createSphereProviders(base, { storage, delivery, engine })` selects each port independently; `createWalletApiProviders` = the full preset (thin storage + mailbox custody `'inventory'`); `createOwnStorageWalletApiProviders` = delivery-only (app storage keeps custody; mailbox custody `'external'` baked in). `Sphere.init`/`create`/`load`/`import` accept `delivery` + `walletApi`; the auth lifecycle is wired (sign-in on unlock, logout on account switch, open-intent resume at sign-in).
  - **S7 delivery contract suite** (`tests/contract/delivery-provider.contract.ts`) run against `WalletApiMailboxProvider` in both custody modes, plus fake-server §6/§16 mailbox semantics (deposit idempotency incl. recipient/key-mismatch 409, caps 429, claim handoff/alreadyClaimed/upgrade/failed bucket, reject-stays-claimable, read pointer, blobCollected) and §10 history.
- **Payment requests ride wallet-api (wallet-api program, sdk-changes S4 — backend M4)** —
  - **`WalletApiClient` payment-request endpoints** (§10/§16): `createPaymentRequest` (payer auto-provisioned; per-payer open cap → 429; `expiresAt` sent ISO-8601), role-aware `listPaymentRequests` — incoming = the payer's gap-free `?since=<seq>` stream (bigint cursor, the standard §16 since contract), outgoing = the requester's newest-first `?before=<opaque keyset>` backfill (string|null cursor); the two cursor families are unrepresentable to mix client-side — and `respondPaymentRequest` (`{action:'paid', transferId}` required pair / `{action:'declined'}` forbids it; addressee-only 403, open-only 409). Amounts decimal strings ⇄ `bigint`; the memo is the S6 `enc1.` envelope verbatim (encrypt before calling — it decrypts only under the requester's wallet key).
  - **PaymentsModule path selection (covenant §3.1-6)**: when the composed `walletApi` port carries the payment-request capability (the S4 presets), `sendPaymentRequest`/reject/pay flow through the §16 endpoints with the memo S6-encrypted client-side, and the Nostr payment-request subscriptions are NOT installed; without it the transport path is untouched. Incoming requests are discovered by polling the `?since=` seq stream (new public `syncPaymentRequests()`; cursor persisted per network+identity like the mailbox cursor; `syncEpoch` change → re-pull from 0 with id-dedup; a restarted module recovers still-open requests via a `status=open` bootstrap scan) and surfaced through the existing handler/event surface. `payPaymentRequest` links the fulfilling send via `respond(action:'paid', transferId)`; `rejectPaymentRequest` maps to `action:'declined'` and is server-confirmed BEFORE the local flip (403/409 propagate); `acceptPaymentRequest` stays a local UI state (the backend models open → paid|declined|expired only). Outgoing responses fold in from the `?before=` backfill (requester sees paid/declined/expired; `waitForPaymentResponse` resolves).
  - **Fake backend M4 contract** (`tests/support/fake-wallet-api.ts`): per-payer gap-free seq + payer auto-provisioning, role views with the real wire shapes (seq/cursor/syncEpoch as JSON numbers, per `src/payments/service.ts`), role × cursor mixing → 422 `VALIDATION_FAILED`, respond semantics 403/404/409/422, per-payer open cap → 429 `QUOTA_EXCEEDED`, `expireDuePaymentRequests()` server-owned-expiry hook.
- **`cacheMessages` option for CommunicationsModule** — `communications: { cacheMessages: false }` in `SphereInitOptions` disables DM caching in memory and storage. Messages still flow through `onDirectMessage()` handlers and `message:dm` events, but are never stored. Useful for anonymous/ephemeral agents (e.g. LLM bots) that only need streaming DM reception. `sendDM()` still works but doesn't cache the sent message. Deduplication is skipped when caching is disabled.
- **Message signing** — `signMessage()`, `verifySignedMessage()`, `hashSignMessage()` crypto functions for secp256k1 ECDSA with recoverable signatures (Bitcoin-like double-SHA256 with `Sphere Signed Message:\n` prefix). `Sphere.signMessage(message)` instance method encapsulates private key access. `SIGNING_ERROR` added to `SphereErrorCode`. `SphereInstance` interface in ConnectHost extended with `signMessage`. 22 unit tests covering signing, verification, round-trips, tampering detection, and edge cases.
- **Centralized logger** — `logger` singleton with `debug`/`warn`/`error` levels, `globalThis`-based state sharing across tsup bundles, per-tag control (`logger.setTagDebug('Nostr', true)`), and custom handler support
- **`SphereError` with typed error codes** — All SDK methods throw `SphereError` with a typed `.code` field (`SphereErrorCode`). 15 error codes: `NOT_INITIALIZED`, `ALREADY_INITIALIZED`, `INVALID_CONFIG`, `INVALID_IDENTITY`, `INSUFFICIENT_BALANCE`, `INVALID_RECIPIENT`, `TRANSFER_FAILED`, `STORAGE_ERROR`, `TRANSPORT_ERROR`, `AGGREGATOR_ERROR`, `VALIDATION_ERROR`, `NETWORK_ERROR`, `TIMEOUT`, `DECRYPTION_ERROR`, `MODULE_NOT_AVAILABLE`
- **`isSphereError()` type guard** — Helper function for typed error handling in catch blocks
- **Silent failure logging** — All previously silent `.catch(() => {})`, empty catch blocks, and timeout-based silent failures now log via `logger.warn` (operational issues) or `logger.debug` (expected/non-critical)
- **20 unit tests** for logger module
- **IPNS push-based sync via WebSocket** — `IpnsSubscriptionClient` connects to `/ws/ipns` on IPFS gateways for real-time IPNS update notifications, with exponential backoff reconnection (5s→60s capped) and 30s keepalive pings
- **Fallback HTTP polling** — When WebSocket is unavailable, the IPFS provider automatically polls for IPNS changes at a configurable interval (default: 90s)
- **Auto-sync on import** — `Sphere.import()` automatically syncs with all registered token storage providers after initialization to recover tokens from IPFS
- **Debounced auto-sync on remote updates** — `PaymentsModule` subscribes to `storage:remote-updated` events from token storage providers and performs a debounced (500ms) sync, emitting a new `sync:remote-update` sphere event
- **`storage:remote-updated` storage event type** — New event emitted by `IpfsStorageProvider` when a remote IPNS change is detected via WebSocket push or HTTP polling
- **`sync:remote-update` sphere event** — New top-level event with `{ providerId, name, sequence, cid, added, removed }` payload, emitted after a push-triggered sync completes
- **WebSocket factory injection in platform factories** — `createNodeIpfsStorageProvider()` and `createBrowserIpfsStorageProvider()` now automatically inject platform-appropriate WebSocket factories
- **`IpfsHttpClient.getGateways()`** — New public accessor returning configured gateway URLs
- **`IpfsStorageConfig` extensions** — New optional fields: `createWebSocket`, `wsUrl`, `fallbackPollIntervalMs`, `syncDebounceMs`
- **`IpnsUpdateEvent` type** — Exported from `impl/shared/ipfs` for consumers
- **24 unit tests** for `IpnsSubscriptionClient` covering subscribe, message handling, reconnection, keepalive, fallback polling, and disconnect

### Fixed
- **IPFS token recovery via TXF merge** — `mergeTxfData()` now recognizes individual token entries (`token-*` keys) stored via `saveToken()`, not just `_`-prefixed TXF keys; previously IPFS sync returned `added: 0` because merge couldn't find tokens in the blob
- **TXF parser handles individual file format** — `parseTxfStorageData()` now extracts tokens from `{ token, meta }` wrapper format used by IPFS individual token storage
- **Sync coalescing** — `PaymentsModule.sync()` now coalesces concurrent calls, preventing race conditions when multiple syncs overlap

### Changed
- All `throw new Error()` in production code replaced with `throw new SphereError()` — zero plain errors remaining
- All `console.log/warn/error` in production code replaced with `logger.debug/warn/error` — console output controlled by debug flag
- `logger.warn()` and `logger.error()` are always shown regardless of debug flag; `logger.debug()` is hidden when `debug=false`
- `PaymentsModule.updateTokenStorageProviders()` now re-subscribes to storage events when providers change
- `PaymentsModule.destroy()` now cleans up storage event subscriptions and debounce timers
- `IpfsStorageProvider.shutdown()` now disconnects the subscription client

[Unreleased]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.19.2...HEAD
[0.19.2]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.19.1...v0.19.2
[0.19.1]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.17.7...v0.18.0
[0.17.7]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.17.6...v0.17.7
[0.17.6]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.17.5...v0.17.6
[0.17.5]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.17.4...v0.17.5
[0.17.4]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.17.3...v0.17.4
[0.17.3]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.17.2...v0.17.3
[0.17.2]: https://github.com/unicity-sphere/sphere-sdk/compare/v0.17.1...v0.17.2
[0.17.1]: https://www.npmjs.com/package/@unicitylabs/sphere-sdk/v/0.17.1
[0.17.0]: https://www.npmjs.com/package/@unicitylabs/sphere-sdk/v/0.17.0
[0.16.0]: https://www.npmjs.com/package/@unicitylabs/sphere-sdk/v/0.16.0
[0.15.0]: https://www.npmjs.com/package/@unicitylabs/sphere-sdk/v/0.15.0
[0.14.11]: https://www.npmjs.com/package/@unicitylabs/sphere-sdk/v/0.14.11
[0.14.10]: https://www.npmjs.com/package/@unicitylabs/sphere-sdk/v/0.14.10
