# Boost + Teamwork browser verification helpers

These scripts support local, isolated UI checks. They are not shipped with the plugin.

- `seed-run.mjs` writes a deterministic human-gate Boost run into an isolated `DSH_HOME`. It is for SSE, locale, source-session, and refresh-discovery checks only; never use it as evidence for a real-model card or completed run.
- `fault-proxy.mjs` forwards a loopback DSH Web server and injects faults into `/api/boost-teamwork/events` or `/api/boost-teamwork/*` based on the contents of a mode file (`pass`, `cut-sse`, or `down`). Its JSONL log contains only relative time, method, pathname, status, and fault metadata; it never records query strings, headers, cookies, or bodies.

Run them with the same isolated home used for the test profile. Stop the DSH server before seeding, then restart it so the Host recovers the seeded run. Keep every generated state directory and log under `.tmp/`.
