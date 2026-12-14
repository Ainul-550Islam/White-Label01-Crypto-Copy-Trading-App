# Batch 06 — what the plan asks for and the tree does not have yet

Working list, regenerated from §3 of the batch prompt by comparing every `[NEW]` / `[EDIT]`
entry against this tree (`git status --porcelain` plus existence). It is not a wish list:
each line is a file the plan names, with why it is not optional. Delete a line only when
the file exists and its check passes.

Last regenerated: 2026-11-26, after the proof machinery landed (Part C: CI jobs, venue
testnet workflow, compose profiles, `docs/live/TESTNET_PROOF.md`).

## Done since the first regeneration

- `apps/api/src/modules/worker/engine-venue-router.ts` + `.spec.ts` — the pure venue →
  engine table (fallback, unknown venue, malformed map, duplicate URL).
- `apps/api/src/modules/worker/engine-internal.client.spec.ts` — routing, `exchange` on
  every body, terminal venue refusals.
- `apps/api/src/modules/worker/trade-execution.processor.spec.ts` — the processor carries
  a job's venue and fails venue refusals once.
- `services/execution-engine/tests/test_venue_mismatch_refused.py` — 409 `VENUE_MISMATCH`,
  422 `exchange_required`, and "nothing was sent".
- Engine wire: `exchange` on `submit` / `cancel` / account commands; `require_venue_match`
  in `app/routers/internal.py`; `tests/` gained 14 tests (engine suite 700 → 714).
- API plumbing: `EXECUTION_ENGINE_URLS` in `packages/config/src/env.schema.ts` and
  `.env.example`, `AppConfigService.executionEngineUrlFor`, `venue` on the job payload,
  `venue` on the cancel producer, venue rows in `engine-posture.service.ts`.
- `scripts/verify-batch06.mjs` grew from 52 to 68 checks (the `wire:` group), then to 91
  (the `proof:` group: CI job, no-skip gate, pinned suite count, python skip gate, both
  venue proof jobs, both compose profiles, the skip allowlist's shape, the proof doc).
- Part C: `.github/workflows/ci.yml` — the `api-db` job (35 gated suites, real Postgres
  and Redis, `NOSUPERUSER NOBYPASSRLS` role, per-run certificate), the no-skip gate with a
  suite count recomputed from the tree, the python `--allow-skip-reasons` gate, and the
  three npm guards that existed but ran in no workflow.
- `.github/workflows/venue-testnet-proof.yml` — `bybit-roundtrip` and `okx-roundtrip`
  beside the Binance job: per-visit secrets, a fail-fast "secret is not configured" step,
  credential redaction before the JUnit artifact, and a post-redaction leak check.
- `docker-compose.yml` — opt-in `venue-bybit` / `venue-okx` profiles, each its own engine
  process (`EXECUTION_VENUE`, own instance id, own credential prefix). The default stack is
  unchanged: `compose up` still starts exactly one engine.
- `docs/live/TESTNET_PROOF.md` — §3.6 (Bybit) and §3.7 (OKX demo), a per-venue live table,
  and the reason OKX cannot be proved by its origin (demo and live share a host).
- `libs/trading-core/tests/live_testnet/{test_bybit_testnet_roundtrip,test_okx_demo_roundtrip}.py`
  and `services/execution-engine/tests/{test_bybit_runtime,test_okx_runtime}.py` — 4 of the
  10 missing test files (trading-core 2296 → 2329, engine 714 → 736).

## The `[NEW]` test files: 10 planned, 10 written

Every one of the ten is accounted for. Two of them were first declined as second copies
of files that already exist; the review pass read both pairs and found they are not
copies - each planned name owns a property the existing file cannot see (the guard
report contract; the selector as a selector) - so both were written, with a module
docstring in each stating the split against its neighbour.

| Planned file | Outcome |
| --- | --- |
| `libs/trading-core/tests/live_testnet/test_bybit_testnet_roundtrip.py` | **written** — opt-in live proof, testnet-origin assertion before every send |
| `libs/trading-core/tests/live_testnet/test_okx_demo_roundtrip.py` | **written** — live proof of the demo HEADER, plus one credential-free regression test that runs on every push |
| `services/execution-engine/tests/test_bybit_runtime.py` | **written** (11 tests) |
| `services/execution-engine/tests/test_okx_runtime.py` | **written** (11 tests) |
| `scripts/gen-readiness-ledger.test.mjs` | **written** (13 tests) — renderer purity, `unknown` never rendered as `0`, no readiness percentage, table-cell counts, `firstDifference` on an edited and a truncated ledger |
| `libs/trading-core/tests/test_exchange_symbols_bybit_okx.py` | **written** (13 tests) — Bybit's one string for two markets, OKX's unparseable `-SWAP` suffix, and the market type as the discriminator on both |
| `libs/trading-core/tests/test_okx_swap_risk_guards.py` | **written** (12 tests) — the `ctVal` unit boundary and contract flooring; the guard matrix itself is already covered |
| `services/execution-engine/tests/test_live_gates_all_venues.py` | **written** (42 tests) — gate set, refusal and futures additions asked of all three venues |
| `libs/trading-core/tests/test_bybit_linear_risk_guards.py` | **written** (15 tests) — the report contract the per-guard matrix in `test_bybit_risk_guards.py` (26 tests) cannot observe: fixed guard order, `min(policy, instrument)` ceiling, breach-versus-refusal. Declined once as a duplicate, then written once the review found the gap. |
| `services/execution-engine/tests/test_venue_selection.py` | **written** (12 tests) — the selector itself: an inert default, every legal venue/market combination answerable by name, and selection not being a capability grant. `test_part24_venue_selection.py` (42 tests) keeps the transports, runtimes and host laws. |

The `ctVal` gap the plan named was real and is now covered: neither
`test_okx_risk_guards.py` nor any other file mentioned a contract value, which is how a
hundred-fold sizing error would have survived the suite.

## The `[EDIT]` production modules: 4 changed, 1 already correct

| File | What changed |
| --- | --- |
| `services/execution-engine/app/exchanges/credentials.py` | `build_credential_provider` defaulted `exchange=ExchangeId.BINANCE` at every call site, so a Bybit or OKX deployment with `EXECUTION_CREDENTIAL_SOURCE=environment` resolved keys **labelled binance**. Now derived from `EXECUTION_VENUE` through a total, boot-loud mapping (`EXCHANGE_BY_VENUE`), with the exchange published on `CredentialWiring.describe()`. |
| `services/execution-engine/app/venue_attestation.py` | `venueBacked` was `"binance" in source`, which would have published `false` for a Bybit attestor that had queried Bybit. Now the source prefix is tested against `VENUE_REVIEW_SOURCES` (`binance`, `binance_futures`, `bybit`, `okx`); the docstring states that venue-neutral wiring lives in the runtimes. |
| `services/execution-engine/app/venue/__init__.py` | The package said "Venue egress for Binance SPOT" and exported only Binance names while holding five venue modules. Now exports both new runtimes and transports, and documents the one-transport/one-clock/one-budget law per venue. |
| `services/execution-engine/app/venue/live_gates.py` | Docstring now states the venue-independence decision and that the futures gates follow the MARKET (Bybit linear and OKX swap included), pointing at the test that enforces it. Behaviour unchanged - it was already right, and the paragraph says why rather than leaving it to be re-derived. |
| `libs/trading-core/wlct_trading/exchanges/symbols.py` | **No change needed.** The module already documents both conventions (`BTCUSDT` on Binance and Bybit, `BTC-USDT` on OKX) and keys the registry on `(exchange, market_type, canonical)`. The plan's annotation describes what the file must do; it does it. Pinned by 13 new tests instead of an edit. |

Also in this pass: the live refusal at composition now names the selected venue
(`_venue_label`) instead of saying "Binance SPOT" on every deployment, and
`tests/test_live_gates_all_venues.py` asserts the other venues' names do not appear.

## Drift found while working (not in this batch's file list)

- `whitelabel-copytrade/.github/workflows/ci.yml` is a STALE DUPLICATE of the workflow
  GitHub actually runs (`.github/workflows/ci.yml` at the repository root). It predates
  the `api-db` job, carries an `infra.yml` the root copy does not have, and nothing reads
  it. Consequences worth naming:
  - `tests/test_repo_reference_integrity.py` resolves `.github/...` references against
    `whitelabel-copytrade/`, so it was satisfied by the stale copy while the live file sat
    outside the scanned root. `scripts/verify-batch06.mjs` now LOCATES the proof workflow by
    scanning the directory GitHub reads (`findWorkflow`) instead of pinning a name, so a
    rename cannot pass unnoticed.
  - Deciding whether to delete the nested copy is a delivery decision for a later batch:
    it is not in §3, and deleting a tracked tree needs `deleted-paths.json`.
  - **Resolved (Batch 07, §5z.21).** The nested `whitelabel-copytrade/.github/workflows/`
    directory is gone: the four stale duplicates were deleted, and `infra.yml` — which had no
    root counterpart — was moved to `.github/workflows/infra.yml` with a workflow-level
    `defaults: run: working-directory: whitelabel-copytrade` so its project-relative paths
    resolve. The deletion decision this note deferred was made after the production checks
    turned out to be failing on exactly this directory (`hasNestedWorkflowCopies()`), and after
    §5z.18 was found to have wired new CI steps into the dead copy.
