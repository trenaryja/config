# @trenaryja/config

Shared eslint, prettier, tsconfig, Renovate and release-it config for Bun repos, plus a `tren` CLI.

## Install

```sh
bun add -d @trenaryja/config
```

| Dependency                         | Shipped            | Moves                         |
| ---------------------------------- | ------------------ | ----------------------------- |
| eslint, prettier and their plugins | pinned exactly     | with this package's releases¹ |
| `typescript`, `@types/bun`         | `^` range          | to new minors on their own    |
| `react`, `@types/react`            | no, bring your own | majors together, so keep both |

¹ The plugins' own `^` dependencies (axe-core, refa, @babel) can still shift lint and format results.

Declare a shipped one yourself only if your code imports it or you need a newer version.

Workspace repos need `linker = "hoisted"` under `[install]` in the root `bunfig.toml`, since Next looks for `typescript` inside each app. `tren fix` adds it.

## Scripts

In `package.json` `scripts`:

```json
{
	"chk": "tren chk",
	"ci": "tren ci",
	"fix": "tren fix"
}
```

## [CI](.github/workflows/ci.yml)

A GitHub Actions workflow, in `.github/workflows/ci.yml`:

```yaml
name: CI
on:
  push:
    branches: [main, 'renovate/**']
  workflow_dispatch:
jobs:
  ci:
    uses: trenaryja/config/.github/workflows/ci.yml@main
```

`renovate/**` lets Renovate's automerge see a passing check.

## [eslint](eslint/index.js)

Each plugin's own preset, plus this repo's changes.

In `eslint.config.mjs`:

```js
import { defineConfig } from '@trenaryja/config/eslint'

export default defineConfig()
```

Pass extra config objects; their rules are type-checked:

```js
export default defineConfig({ files: ['scripts/**'], rules: { complexity: ['error', { max: 30 }] } })
```

## tsconfig

| Preset                                                 | For                                                  |
| ------------------------------------------------------ | ---------------------------------------------------- |
| [base](tsconfig/base.json)                             | Bun CLIs and packages                                |
| [workspace](tsconfig/workspace.json)                   | monorepo roots                                       |
| [node](tsconfig/node.json)                             | Node-hosted code, like VS Code or Raycast extensions |
| [dom](tsconfig/dom.json)                               | browser code that isn't a framework app              |
| [worker](tsconfig/worker.json)                         | Web Worker scripts                                   |
| [next](tsconfig/next.json), [vite](tsconfig/vite.json) | apps                                                 |

In `tsconfig.json`:

```json
{ "extends": "@trenaryja/config/tsconfig/base" }
```

## [prettier](prettier.json)

In `package.json`:

```json
{ "prettier": "@trenaryja/config/prettier" }
```

## [Renovate](renovate/base.json)

In `renovate.json`:

```json
{ "extends": ["github>trenaryja/config//renovate/base"] }
```

- One grouped update a week, automerged once CI passes.
- Each release must be at least 3 days old (`minimumReleaseAge`, which `tren update` and `tren doctor` honor too).
- Majors wait for your approval on the Dependency Dashboard.

## [release-it](release-it/base.json)

Only if you publish.

1. `bun add -d release-it @release-it/conventional-changelog`
2. In `package.json`:

   ```json
   { "release-it": { "extends": "@trenaryja/config/release-it" } }
   ```

3. A GitHub Actions workflow in `.github/workflows/release.yml`, the file npm's trusted publisher names:

   ```yaml
   on:
     release:
       types: [published]
   permissions:
     contents: read
     id-token: write
   jobs:
     publish:
       uses: trenaryja/config/.github/workflows/release.yml@main
   ```

A release runs `bun run ci`, then bumps, tags and opens a GitHub release, from `main` only. It never publishes itself: the GitHub release triggers `release.yml`, which calls [config's publish workflow](.github/workflows/release.yml). It's out once `npm view <package> version` shows it.

## Runtime code

The import path says where it runs: `@trenaryja/config` ([lib/index.ts](lib/index.ts)) runs anywhere, the browser included, compiled to JS on install since bundlers skip TS in `node_modules`; `@trenaryja/config/server` ([lib/server.ts](lib/server.ts)) ships as TS and needs Bun.

- `messageOf(thrown)` — what a `catch` prints: an `Error`'s message, else the value stringified; never throws.
- `parseJsonFromSchema(schema, text, source?)` — JSON text parsed against a zod schema; bad JSON or a mismatch throws one readable error, prefixed with `source` when given.

### CLI

Define a command once in zod; `runCli` from `@trenaryja/config/server` turns it into a CLI. `tren` runs on it.

```ts
#!/usr/bin/env bun
import { defineCommand, runCli } from '@trenaryja/config/server'
import { z } from 'zod'

const add = defineCommand({
	summary: 'add a photo to an album',
	input: {
		album: z.string().meta({ placeholder: 'id' }).describe('the album to add to'),
		files: z.array(z.string()).meta({ positional: true, placeholder: 'file' }),
		token: z.string().meta({ env: 'IMGBB_TOKEN' }),
	},
	choices: { album: async () => [{ value: 'abc123', label: 'Vacation' }] },
	run: async ({ album, files }) => ({ album, added: files.length }),
	text: ({ album, added }) => `${added} added to ${album}`,
})

await runCli('photos', { add })
```

Each field is a flag (`--album`), tuned by `.meta()`:

| Key           | Effect                          |
| ------------- | ------------------------------- |
| `positional`  | takes bare words instead        |
| `env`         | reads the value from a variable |
| `placeholder` | names the value in usage        |

- `--help` and `--json` are built in. `--json` prints `run`'s data; without it, `text` prints.
- A missing field is prompted for on a terminal (offering `choices`) and refused everywhere else, coding agents included.

| Exit | When                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0    | ok                                                                                             |
| 1    | `run` throws, or `failed(data)` is true                                                        |
| 2    | a `Refusal`: a bad flag, a missing field, or your own `throw new Refusal(code, cause, repair)` |
