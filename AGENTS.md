# Agent instructions

## Commit prefixes decide whether npm publishes

`main` runs semantic-release on every push. The commit **subject prefix** is the
only thing that decides whether a new version goes to npm, so choosing it is a
release decision, not a formatting one.

| Prefix | Release |
| --- | --- |
| `feat:` | minor |
| `fix:` | patch |
| `perf:` | patch |
| `feat!:` / `BREAKING CHANGE:` footer | major |
| `docs:` `chore:` `ci:` `test:` `refactor:` `style:` `build:` | **none** |

### Changes under `docs/` always use `docs:`

The published package is `files: ["dist"]`. Nothing under `docs/` — the Fumadocs
site, its config, its styles, its content — ever reaches an npm consumer, so a
docs change must never cut a release.

Use `docs:` for everything in that directory, including behaviour changes such as
site scripts or CSS. It is still a documentation change from the package's point
of view, which is the only point of view semantic-release has.

**A scope does not exempt you.** `feat(docs):` cuts a minor release exactly like
`feat:` does — the default commit-analyzer reads the type and ignores the scope.
This has been caught in review; do not reintroduce it.

The same rule covers `example/` and any other directory outside `dist`.

### Dependency bumps follow the same rule

Dependencies are updated by hand; no bot opens or merges these PRs.

- Root `package.json`: `fix(deps):` when the range of a runtime dependency
  changes, because consumers install it; `chore(deps-dev):` for a dev
  dependency.
- `package-lock.json` alone: `chore(deps):`. The lockfile is not published and
  consumers resolve our ranges themselves, so a release would change nothing for
  them. Releases 2.2.1–2.2.4 were cut by nothing but such bumps.
- `/docs` and `/example`: `chore(deps):` / `chore(deps-dev):`, because neither
  ships. That holds for production dependencies too: react and react-dom belong
  to the example app, not to the package.

Some versions are held back on purpose. Check this list before a bump:

| Package | Where | Stay below | Why |
| --- | --- | --- | --- |
| `@types/node` | root | 24 | the package supports Node 20 and later |
| `@types/node` | `/docs` | 25 | the site builds on Node 24; newer types declare APIs it does not have |
| `typescript` | everywhere | 6 | the library supports TypeScript 5 and later |
| `@babel/plugin-proposal-decorators` | root | 8 | 8 drops the `2023-05` decorators that match TypeScript's semantics |
| `ts-morph` | root | 29 | a major bumps the bundled compiler and can shift the analysis; review by hand |
| `commander` | root | 15 | 15 requires Node 22.12 |

### Before merging to `main`

A push to `main` releases every `fix:`, `feat:` and `perf:` that is not released
yet, not only what the PR brings. List what is already waiting. Read whole
messages, not subjects: a `BREAKING CHANGE:` footer in a body cuts a major.

```bash
git log "$(git describe --tags --abbrev=0 origin/main)"..origin/main --format=%B \
  | grep -E '^(feat|fix|perf)(\([^)]*\))?!?:|^BREAKING[ -]CHANGE:|^(revert:|Revert ")'
```

No output means nothing is waiting. Then add what the PR itself will land.

### Squash merges

`gh pr merge --squash` takes the **PR title** as the subject unless you pass
`--subject`. A PR title is not usually a conventional commit, so squashing
without `--subject` silently skips a release that was meant to happen. Pass the
subject explicitly and make it say what you intend.

## Before changing the MCP server's product text

`src/mcp/server.ts` holds `INSTRUCTIONS` and the five tool descriptions. That
text is loaded into every MCP session and is the only thing an agent reads before
its first call, so an inaccuracy there misleads every consumer at once.

Do not describe behaviour from the shape of the API or from the example app.
Read the implementation:

- what makes a class visible — `src/analysis/page-objects/discover.ts`
  (`DiscoveryEvidence` is `decorator | baseClass | fixture | factoryArg`, and a
  class whose *only* evidence is `factoryArg` is excluded from
  `list_page_objects`)
- the decorator names — `src/analysis/page-objects/libraryImports.ts`
- which locator calls the raw sweep matches — `src/analysis/coverage/usages.ts`
- which diagnostics come from where — `src/analysis/coverage/coverageWarnings.ts`
  raises `ui-scope-incomplete`; tree responses report boundaries through
  `fidelity` instead

`src/tests/mcp/instructions.spec.ts` asserts the claims that cannot be derived
from a constant. Add to it when you add a claim.

Prefer deriving text from the source of truth over restating it — `server.ts`
already interpolates the `format` default from the schema and the handle lifetime
from its constant, because both had drifted.

# OpenWolf

@.wolf/OPENWOLF.md

This project uses OpenWolf for context management. Read and follow .wolf/OPENWOLF.md every session. Check .wolf/cerebrum.md before generating code. Check .wolf/anatomy.md before reading files.