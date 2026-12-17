# ADR 0002: SQLite fact store, kept Postgres-compatible

- Status: accepted (decision D2, design section 9), 2026-12-18
- Context: the demo runs on one machine with two properties. A hosted Postgres may come later.
- Decision: SQLite in `data/buyer-agent.sqlite` (git-ignored), driven by **better-sqlite3 13.2.0**.
- Schema rules, so the same SQL runs on Postgres: plain types (`text`, `double precision`), text ids (UUIDs), ISO-8601 text timestamps, JSON stored as text, standard `check`, `references`, `on conflict` and partial indexes. No `autoincrement`, rowid, `strict` or other SQLite-only features. Migrations are numbered SQL in `packages/store/src/migrations.ts`.
- Facts are append-only. "Current" is per (property, key, source): a newer fact sets `superseded_by` only on the current fact with the same key and the same source, so values from different sources for one key stay current side by side (choosing one to show is the resolver's job, WP1). The store API is async although the driver is synchronous, so callers do not change when it moves to Postgres.
- Driver test (2026-12-18, Windows 11 x64, Node 24.14.0, pnpm 10.30.3): "installs and runs on Windows with no native build tools".
  - `node:sqlite`: built in, runs (SQLite 3.51.2). Its docs for v24.14.0 say "Stability: 1.1 - Active development", and every run prints "ExperimentalWarning: SQLite is an experimental feature and might change at any time".
  - `better-sqlite3@13.2.0`: the npm package carries prebuilt N-API binaries in `prebuilds/` (win32-x64 included); the GitHub release has no assets. Installed in a scratch folder with pnpm, which skipped the package's build script ("Ignored build scripts"), so nothing was compiled; no `build/` folder existed and it loaded `prebuilds/win32-x64.node` and ran (SQLite 3.54.1). `pnpm audit`: no known vulnerabilities.
  - Both pass. better-sqlite3 was chosen for its stable API and silent output. The workspace lists it under `ignoredBuiltDependencies`, so the prebuilt binary is always the one used.
- Consequences: one native dependency, with no compiler needed. If its prebuilt binaries stop covering a platform we need, `node:sqlite` is the fallback; only `packages/store` would change.
