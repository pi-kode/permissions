# AGENTS.md

Standalone `pi` governance extension providing tool permissions, planning mode, lifecycle hooks, and policy-enforced subagents.

## Setup commands

- Install deps: `npm install --no-package-lock` (no lockfile is committed)
- Start dev:    load this checkout as a local extension/package in `pi`; there is no dev server or build step
- Build:        none — TypeScript sources run directly via Node type stripping and `pi`'s extension loader
- Test:         `npm test` (`node --experimental-strip-types --test tests/*.test.ts`)
- Test one:     `node --experimental-strip-types --test tests/policy.test.ts`
- Typecheck:    `npm run typecheck` (`tsc --noEmit`)
- Lint:         no linter configured — match existing style

## Project layout

- `index.ts` — package entrypoint exporting the extension installer
- `lib/src/features/permissions.ts` — main wiring (`/permissions`, tool/session hooks)
- `lib/src/extensions/` — `policy.ts` (modes, allow/ask/deny rules), `planning.ts` (Plan mode, `AskUserQuestion`), `hooks.ts` (command hooks), `agents.ts` (subagents)
- `lib/src/runtime/` — governance runtime, config loader, approval queue, schemas, utilities
- `lib/src/backends/process.ts` — subprocess runner for lifecycle hooks
- `tests/` — `node:test` suites plus `helper.ts` in-memory ExtensionAPI/ExtensionContext harness
- `.github/workflows/publish.yaml` — tag-triggered verify + npm publish workflow

## Code style

- TypeScript strict mode (`tsconfig.json`), ESM syntax, `.ts` extensions on relative imports
- Formatting: 2-space indent, single quotes, semicolons, trailing commas — match the surrounding file (no linter configured)
- Preserve persisted state/event identifiers (`code-compat:state`, `pk:permission-grant`, `pk:permission-rule`, `pi-ko:governance:v1`) and `.pi/settings*.json` paths unless a breaking change is intended
- Keep permission checks fail-closed: preserve TOCTOU re-validation, symlink canonicalization, and strict `Bash(...)` shell tokenization
- Never expand scope of plan mode guards or approval paths without tests

## Testing instructions

- Unit tests: `npm test` using `node:test` and `node:assert/strict` with `tests/helper.ts`
- Add tests in `tests/` for every behavior change
- Both `npm test` and `npm run typecheck` must pass with zero errors before opening a PR or publishing

## PR & commit conventions

- Branch from `main`; never push to it directly
- Commit messages follow conventional commits (`feat:`, `fix:`, `docs:`, `refactor:`)
- Releases are automated: bump `package.json` version on `main`, then push an annotated tag `vX.X.X-release` matching that version

## Security

- Never commit secrets or `.env` files (ignored via `.gitignore`)
- Project-level settings and rules require project trust; keep that check intact
- Published via npm OIDC Trusted Publishing — no `NPM_TOKEN` secret is needed or expected
