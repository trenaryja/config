# @trenaryja/config

Shared eslint, prettier, tsconfig, Renovate and release-it config for Bun repos, plus a `tren` CLI. Each config is a thin layer on its upstream, with every deviation commented inline.

## Install

```sh
bun add -d @trenaryja/config
```

It ships eslint + plugins, prettier + plugins, typescript and `@types/bun`. Don't declare those yourself unless your code imports one, or you need a newer version than this package ships.

- eslint, prettier and their plugins are pinned exactly, so lint and format results move mostly with this package's releases; the plugins' own `^` dependencies (axe-core, refa, @babel) can still shift them. `typescript` and `@types/bun` pick up new minors on their own.
- Not included: `react` + `@types/react`. Their majors move together, so each repo keeps both.
- Workspace repos need `linker = "hoisted"` under `[install]` in the root `bunfig.toml`, because Next looks for `typescript` inside each app, where Bun's isolated linker doesn't put it. `tren fix` adds it.

## Scripts

```json
{
	"chk": "tren chk",
	"ci": "tren ci",
	"fix": "tren fix"
}
```

`tren --help` says what each command does. Chain repo-specific checks after `chk`: `tren chk && bun scripts/validate.ts`.

## CI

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

## eslint

Each plugin's own preset, plus named changes in `eslint/index.js`. `eslint.config.mjs`:

```js
import { defineConfig } from '@trenaryja/config/eslint'

export default defineConfig()
```

Extra config objects can be passed, and their rules are type-checked:

```js
export default defineConfig({ files: ['scripts/**'], rules: { complexity: ['error', { max: 30 }] } })
```

## tsconfig

| Preset         | For                                                  |
| -------------- | ---------------------------------------------------- |
| `base`         | Bun CLIs and packages                                |
| `workspace`    | monorepo roots                                       |
| `node`         | Node-hosted code, like VS Code or Raycast extensions |
| `dom`          | browser code that isn't a framework app              |
| `next`, `vite` | apps                                                 |

```json
{ "extends": "@trenaryja/config/tsconfig/base" }
```

## prettier

In `package.json`:

```json
{ "prettier": "@trenaryja/config/prettier" }
```

## Renovate

`renovate.json`:

```json
{ "extends": ["github>trenaryja/config//renovate/base"] }
```

One grouped update a week, each release at least 3 days old (`minimumReleaseAge`, which `tren update` and doctor honor too), merged automatically once CI passes. Majors wait for your approval on the Dependency Dashboard.

## release-it

Only if you publish: `bun add -d release-it @release-it/conventional-changelog`. Then in `package.json`:

```json
{ "release-it": { "extends": "@trenaryja/config/release-it" } }
```

A release runs `bun run ci` first, then bumps, tags and opens a GitHub release, from `main` only. It never publishes: the GitHub release starts config's publish workflow through the repo's own `.github/workflows/release.yml`, the file its npm trusted publisher names:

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

The release is out once `npm view <package> version` shows it.

## cli

Define a command once in zod; `runCli` turns it into a CLI. `tren` and `bun fleet` run on it.

```ts
#!/usr/bin/env bun
import { defineCommand, runCli } from '@trenaryja/config/cli'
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

- Each field is a flag (`--album`); `positional` takes bare words, `env` reads a variable, `placeholder` names the value in usage.
- `--help` and `--json` come free; `--json` prints `run`'s data, anything else prints `text`.
- A missing field is asked for on a terminal (`choices` lists the options) and refused otherwise, coding agents included.
- Exits 0 ok, 1 when `failed(data)` says so or `run` throws, 2 on a `Refusal`: a bad flag, a missing field, or a `throw new Refusal(code, cause, repair)` of your own.
