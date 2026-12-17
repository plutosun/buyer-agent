# ADR 0001: TypeScript monorepo on pnpm workspaces

- Status: accepted (decision D1, design section 9), 2026-12-18
- Context: the demo needs a CLI now and a web app, an MCP server and an API later, all sharing one fact model. Jason works in React and TypeScript.
- Decision: one repository, pnpm 10 workspaces, Node 24, TypeScript throughout.
  - `packages/core`: zod schemas (the single definition of each type) and the fact-key taxonomy.
  - `packages/store`: the fact store. `packages/adapters`: source adapters and the raw-response cache.
  - `apps/cli`: the `ba` command. Later apps (web, MCP) go under `apps/`.
- No build step. Node 24.14 runs `.ts` files directly (type stripping, Stability 2 in its docs), so `pnpm ba ...` runs `apps/cli/src/main.ts`. Workspace packages export `./src/index.ts`.
  - This needs erasable-only TypeScript (`erasableSyntaxOnly`: no enums, no parameter properties) and `.ts` extensions in relative imports.
- Type check: `pnpm typecheck` (`tsc` 7, one root tsconfig, `noEmit`). Tests: vitest. Validation: zod 4.
- Dependencies are pinned to exact versions (`.npmrc` `save-exact=true`) and checked with `pnpm audit` when added.
- Consequences: one install and one test run for everything; when a package is published or deployed it will need its own build (tsc emit or a bundler).
