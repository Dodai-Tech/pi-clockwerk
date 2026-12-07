# pi-clockwerk

[![npm](https://img.shields.io/npm/v/pi-clockwerk.svg)](https://www.npmjs.com/package/pi-clockwerk)
[![CI](https://github.com/Dodai-Tech/pi-clockwerk/actions/workflows/ci.yml/badge.svg)](https://github.com/Dodai-Tech/pi-clockwerk/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Audit](https://github.com/Dodai-Tech/pi-clockwerk/actions/workflows/security.yml/badge.svg)](https://github.com/Dodai-Tech/pi-clockwerk/actions/workflows/security.yml)
[![Fuzz](https://github.com/Dodai-Tech/pi-clockwerk/actions/workflows/fuzz.yml/badge.svg)](https://github.com/Dodai-Tech/pi-clockwerk/actions/workflows/fuzz.yml)

Dashboard of every pi agent at work, and a bridge that hands tasks to the Clockwerk software factory

A [pi](https://github.com/earendil-works/pi-coding-agent) extension.

## Install

```bash
pi install npm:pi-clockwerk
```

## What it does

- **Live agents.** Every pi session with this extension reports a heartbeat saying what it is
  doing (idle, thinking, running a tool), in which repo and branch, with which model. `/clockwerk agents`
  lists them; the status line shows `clockwerk: 3 agents, 1 working · 1 run`.
- **Factory bridge.** The agent can hand a task to the [Clockwerk](https://github.com/Dodai-Tech/clockwerk)
  software factory and read how it ended, without the factory's code entering its context.

The plugin owns no factory logic: everything it shows or starts comes from the `clockwerk-cli` binary (JSON on stdout); even the heartbeat is made by `clockwerk-cli heartbeat`: the plugin only tells it what the session is doing.

## The binary

`clockwerk-cli` comes with the plugin: `pi install npm:pi-clockwerk` also installs the package for your machine,
`@pi-clockwerk/<os>-<cpu>` (linux x64/arm64, macOS x64/arm64, windows x64), through npm's `optionalDependencies`
(only the matching one is downloaded, the way esbuild and Biome ship native code). The plugin pins them to the exact
version it was tested with (`CORE_VERSION`, currently 0.5.9), so plugin and binary never drift apart.

The plugin looks for the binary in this order: the `binary` setting in `clockwerk.json`, the package for this
machine, `clockwerk-cli` on PATH, `clockwerk` on PATH. Without one there is nobody to report to (no heartbeat) and the status line says
`clockwerk: no binary`. On a platform without a package, `/clockwerk install` builds it with cargo in the background
(from `~/Projects/clockwerk` when that checkout exists, else `cargo install clockwerk-cli --locked --version <CORE_VERSION>`),
after a confirmation; set `"autoInstall": true` in `clockwerk.json` to skip the question. It never builds at session
start, only when you or a tool call asks.

## Tools

| Tool | What |
|---|---|
| `clockwerk_run` `{ workflow, request }` | start a workflow in the current repository as a background process; returns a run id at once |
| `clockwerk_routine_add` `{ toml }` | schedule a repeating task: shows you the routine file and adds it only after you confirm |
| `clockwerk_routines` | list the repeating tasks: schedule, target, next and last run, status (read-only) |
| `clockwerk_status` `{ id? }` | pass or fail of recent runs (failed ones with the last error lines) and the agents working now |

`clockwerk_run` refuses when the plugin is off, the repository has no clockwerk config
(`clockwerk/clockwerk_config/clockwerk.config.yaml`, or `adws/adw_config/…` in older setups), the workflow
is unknown, or no binary is found; the binary's own message is passed on.

## Commands

| Command | |
|---|---|
| `/clockwerk` or `/clockwerk status` | on/off, agents, running runs |
| `/clockwerk agents` | every pi session reporting, and what it is doing |
| `/clockwerk watch` | show or hide the live agent list above the editor |
| `/clockwerk runs` | recent factory runs and how they ended |
| `/clockwerk workflows` | workflows the `clockwerk` binary offers |
| `/clockwerk run recipe:<name> "<request>"` | run one of your own recipes (`recipes/<name>.toml`); `/clockwerk workflows` lists them |
| `/clockwerk run scout "map where auth is handled; change nothing"` | start a factory run |
| `/clockwerk logs <run id>` | the last lines a run printed |
| `/clockwerk [approve\|reject] <run id>` | answer a run that is waiting for your yes before a commit |
| `/clockwerk routines` | repeating tasks (cron-like): schedule, what runs, next and last run, status |
| `/clockwerk routine [run\|pause\|resume] <name>` | fire a routine now, stop it, or let it fire again |
| `/clockwerk kill <run id>` | stop a running factory run |
| `/clockwerk doctor` | check the binary, pi, this repository and the heartbeat directory |
| `/clockwerk install` | build clockwerk-cli with cargo when no binary came with the plugin |
| `/clockwerk open` | open the web view of every agent (starts `clockwerk-web` when it is on PATH) |
| `/clockwerk [on\|off]` | switch it (remembered across sessions) |
| `/clockwerk help` | every command with examples |

## Files

Under `<pi agent dir>` (`PI_CODING_AGENT_DIR`, else `$XDG_CONFIG_HOME/pi/agent`, else `~/.pi/agent`):

| Path | What |
|---|---|
| `clockwerk.json` | settings: `enabled`, `showStatus`, `staleSeconds` (10–600, default 60), `binary` (default empty: automatic, see above), `autoInstall` (default `false`) |

The heartbeat is Clockwerk's own record (protobuf, in Clockwerk's state directory, `~/.local/state/clockwerk/live`), shared with its dashboards (`/live` in the web app, `clockwerk live`); the plugin neither writes nor reads that file, and removes the heartbeat when the session ends.

## Trust

A factory run executes agents **with tools in your repository**: they read, edit and run commands there.
Start one only in a repository you would let an agent change, and do not edit the same files meanwhile.
Heartbeats contain your working directory, git branch, model and the first 120 characters of your last
prompt; they stay on your machine.

## Development

```bash
bun install
just check   # typecheck + tests (95% coverage gate) + pack check + nu script tests
just --list  # everything else: fuzz, audit, release, remotes
```

Layout:

| Path | What |
|---|---|
| `extensions/clockwerk.ts` | wiring only: hooks, tools, command, status line |
| `extensions/core/`, `extensions/command/` | heartbeat, live view, runs, config; command parsing |
| `tests/` | `bun test`: `core` (pure logic), `extension` (hooks and tools), `fuzz` (randomised properties) |
| `scripts/` | Nushell only, each with a test in `scripts/tests/` |
| `.github/`, `.gitea/` | CI, release, nightlies on both hosts |

Releases run in CI: **Actions → Release → Run workflow** with a bump (`patch`, `minor`, `major`, or
`current` for the version already in `package.json`), or `just release-ci patch`. The workflow runs the
quality gate, bumps `package.json`, regenerates `CHANGELOG.md` with git-cliff, commits, tags, pushes and
publishes to npm (secret `NPM_TOKEN`). Locally, `just release patch` does the same up to the tag push.

## License

MIT
