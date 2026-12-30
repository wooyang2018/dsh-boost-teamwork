# Boost + Teamwork UI verification helpers

These scripts support local, isolated UI checks. They are not shipped with the plugin.

- `sandbox.mjs` creates a disposable `DSH_HOME`, profile and workspace under `.tmp/verify-sandbox/`, installs a caller-supplied packed plugin through the public DSH CLI, starts loopback `dsh web` on a browser-safe port, and stops only processes it owns. It refuses the primary home and its ancestors/descendants. The live token URL is available only to the in-process caller; descriptors and logs keep a redacted URL.
- `seed-run.mjs` writes a deterministic human-gate Boost run into an isolated `DSH_HOME`. It is for SSE, locale, source-session, and refresh-discovery checks only; never use it as evidence for a real-model card or completed run.
- `fault-proxy.mjs` forwards a loopback DSH Web server and injects faults into `/api/boost-teamwork/events` or `/api/boost-teamwork/*` based on the contents of a mode file (`pass`, `cut-sse`, or `down`). Its JSONL log contains only relative time, method, pathname, status, and fault metadata; it never records query strings, headers, cookies, or bodies.

Run them with the same isolated home used for the test profile. Stop the DSH server before seeding, then restart it so the Host recovers the seeded run. Keep every generated state directory and log under `.tmp/`.

For a standalone isolated host:

```powershell
$env:DSH_CLI = '<DSH CLI path>'
node .\tools\verify\sandbox.mjs --tarball <verified-plugin.tgz>
```

The command prints redacted startup details and waits for `stop` on stdin or a termination signal. `--fault-proxy` starts the existing proxy on a loopback port and exposes its mode file; `--session` plus `--seed-kind boost-human-gate` invokes the existing seed helper before the host starts. Programmatic callers can use `createSandbox()` and pass extra `--patch` files or host-only environment values to `start()` for a loopback test provider. Those values stay in memory and are never serialized into the sandbox descriptor. A browser is opened by the caller (for example the acceptance runner), not by the sandbox itself.

## Copyable commands

From the repo root, with an isolated home such as `.tmp\probe-home` (never your daily `~/.dsh`):

```powershell
# 1) Seed a deterministic Boost human-gate run while the isolated DSH server is stopped.
node .\tools\verify\seed-run.mjs --home .\.tmp\probe-home --session <sessionId>

# 2) Start the DSH server on the isolated home, then put a fault mode file in place.
#    Modes: pass | cut-sse | down
Set-Content -LiteralPath .\.tmp\bt-verify\proxy.mode -Value 'cut-sse' -NoNewline

# 3) Run the loopback proxy in front of the DSH Web server.
node .\tools\verify\fault-proxy.mjs --target http://127.0.0.1:<dshPort> --port 14100 `
  --mode-file .\.tmp\bt-verify\proxy.mode --log .\.tmp\bt-verify\proxy.jsonl
```

Open the proxy URL when testing UI faults, switch the mode file between scenarios, and inspect `.tmp\bt-verify\proxy.jsonl` for the fault timeline. The proxy log intentionally has no query string, headers, cookies, or bodies.
