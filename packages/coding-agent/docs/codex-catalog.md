# Codex account catalog freshness

Codex discovery uses the account endpoint, not the hosted pi model catalog. The endpoint
requires a Codex `client_version` and can return HTTP 200 with a **nonempty older catalog**
for an older release. The manual `0.163.0` pin introduced in `ae3cb32fd` (2026-10-17) did not
advance with official Codex releases. Refreshing that catalog repeatedly therefore missed
new models even though authentication, HTTP, parsing, and model merging all succeeded.
The old URL test imported the pin it asserted; it could not detect stagnation. CLI listing
also only restored cached models before exiting, unlike interactive/RPC startup refresh.

## Policy

- Resolve `@openai/codex` from the official npm registry's `latest` package metadata.
  Require the expected package name and a stable numeric version, never an installed CLI,
  pi's version, an omitted version, a prerelease, or a fabricated future version.
- Cache the validated release in the existing provider-scoped models store for six hours.
  This is a freshness policy, not a network timeout. Repeated model refreshes and new
  processes reuse it. `force: true` bypasses the release cache. Missing, invalid, or future
  timestamps cannot make a cache fresh.
- On registry failure use the last validated release, or observed-compatible `0.172.0`
  without a valid cached release. Return a warning even if the account fetch succeeds.
  A failed release lookup does not renew the release timestamp and can be retried on the
  next refresh. The fixed version is a fallback, not the normal freshness mechanism.
- No-network initialization only restores models. Neither endpoint is contacted, including
  during CLI listing with `--offline` or `PI_OFFLINE`. A cold offline process has curated
  models; a warm one also has persisted discovered models.
- `--list-models` awaits ordinary runtime refresh (not force), reports provider warnings,
  and then lists available models. Cancellation reports a warning and lists the cached
  availability snapshot, without issuing auth work with an already-aborted signal.
- Both requests inherit the refresh caller's abort signal. No extra network timeout is
  introduced. All persistence and model updates pass through the existing generation guard.

`models-store.json` records `openai-codex.codex` with `release.version`,
`release.checkedAt`, effective `clientVersion`, `versionSource`
(`registry`, `cache`, `stale-cache`, or `fallback`), `catalogStatus`, and a sanitized `error`
when degraded. All `checkedAt` fields are Unix epoch **milliseconds**. The top-level
`checkedAt` advances only on a successful nonempty account-catalog fetch. Release metadata
may advance while a failed account fetch retains the earlier catalog timestamp and models.
No credentials, account IDs, or response bodies are stored in discovery diagnostics.

Account context windows remain authoritative (for example, observed GPT-6.2 Sol 500000 and
Astra 272000, not another provider's larger windows). Pricing provenance and the union of
curated/persisted models retain their existing behavior. Catalog availability is not proof
of inference compatibility.

## Coverage and ongoing live gate

Deterministic tests simulate an official stable release transition after the six-hour TTL
while the old endpoint response remains nonempty. They also check force, invalid metadata,
registry/catalog failures, cancellation, superseded generations, cold/warm offline behavior,
file-store cross-process reuse, public CLI listing, and ModelRuntime/ModelRegistry consumption.
The transition test must fail if release resolution is frozen even when HTTP still succeeds.

Run the no-inference live gate after deployment and when investigating a missing release:

```sh
node scripts/verify-codex-catalog.mjs --pi "$HOME/.pi/local/pi-coding-agent/dist/cli.js"
# Optional: --auth /path/to/auth.json (must contain unexpired Codex OAuth credentials).
```

It independently resolves the official stable version and reads its actual account catalog,
then runs the public `--list-models` CLI in an isolated, Codex-only agent directory with the
same account. It requires that runtime version/status, persisted IDs/windows, and CLI-listed
IDs match the live account catalog. It fails for an old nonempty version-scoped catalog,
not just for HTTP errors. Output is a bounded summary; credentials and raw subprocess output
are never printed. It neither changes the user's model store nor requests inference.
SIGINT/SIGTERM cancel requests and the child; there is no arbitrary verifier network deadline.
A release published between the independent and runtime lookups can produce a legitimate
mismatch; rerun the gate after the release settles.
