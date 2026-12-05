# pi-clockwerk

[![npm](https://img.shields.io/npm/v/pi-clockwerk.svg)](https://www.npmjs.com/package/pi-clockwerk)
[![CI](https://github.com/sorinirimies/pi-clockwerk/actions/workflows/ci.yml/badge.svg)](https://github.com/sorinirimies/pi-clockwerk/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Audit](https://github.com/sorinirimies/pi-clockwerk/actions/workflows/security.yml/badge.svg)](https://github.com/sorinirimies/pi-clockwerk/actions/workflows/security.yml)
[![Fuzz](https://github.com/sorinirimies/pi-clockwerk/actions/workflows/fuzz.yml/badge.svg)](https://github.com/sorinirimies/pi-clockwerk/actions/workflows/fuzz.yml)

Dashboard of every pi agent at work, and a bridge that hands tasks to the Clockwerk software factory

A [pi](https://github.com/earendil-works/pi-coding-agent) extension.

## Install

```bash
pi install npm:pi-clockwerk
```

## Use

| Command | |
|---|---|
| `/clockwerk` or `/clockwerk status` | show the settings |
| `/clockwerk [on\|off]` | switch it (remembered across sessions) |
| `/clockwerk level <1-100>` | sample number setting |
| `/clockwerk hello [name]` | sample command: replace it |

Settings live in `<pi agent dir>/clockwerk.json` (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`).

## Development

```bash
bun install
just check   # typecheck + tests (95% coverage gate) + pack check + nu script tests
just --list  # everything else: fuzz, audit, release, remotes
```

Layout:

| Path | What |
|---|---|
| `extensions/clockwerk.ts` | the extension: pure functions plus a thin default export |
| `tests/` | `bun test`: `core` (pure logic), `extension` (hooks), `fuzz` (randomised properties) |
| `scripts/` | Nushell only, each with a test in `scripts/tests/` |
| `.github/`, `.gitea/` | CI, release, nightlies on both hosts |

Releases run in CI: **Actions → Release → Run workflow** with a bump (`patch`, `minor`, `major`, or
`current` for the version already in `package.json`), or `just release-ci patch`. The workflow runs the
quality gate, bumps `package.json`, regenerates `CHANGELOG.md` with git-cliff, commits, tags, pushes and
publishes to npm (secret `NPM_TOKEN`). Locally, `just release patch` does the same up to the tag push.

## License

MIT
