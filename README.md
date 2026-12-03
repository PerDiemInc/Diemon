<div align="center">

<img src="docs/images/logo.svg" alt="Diemon logo" width="88" height="88">

# Diemon

### Your AI QA engineer for iOS apps.

**The agent taps. Your checks decide.**

*The little daemon that tests your app every diem (every day).*

[![ci](https://github.com/PerDiemInc/Diemon/actions/workflows/ci.yml/badge.svg)](https://github.com/PerDiemInc/Diemon/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/diemon.svg)](https://www.npmjs.com/package/diemon)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](https://nodejs.org)
[![platform: macOS | iOS Simulator](https://img.shields.io/badge/platform-macOS%20%7C%20iOS%20Simulator-lightgrey.svg)](#requirements)

[Website](https://perdieminc.github.io/Diemon/) · [Quick start](#quick-start-5-minutes-no-app-needed) · [Writing journeys](docs/writing-journeys.md) · [Design](docs/DESIGN.md)

</div>

Diemon explores your iOS app, writes the tests, runs them in a simulator, files bug drafts, and keeps the tests
up to date as your code changes. An AI agent taps through the app the way a person would. Plain code, not the
model, decides PASS or FAIL from checks written down in each journey. Every run leaves evidence: screenshots,
UI snapshots, logs and bug drafts.

<!-- demo.png: add after the first live run -->

```
$ diemon run
▸ settings-about · leased "iPhone 16"
  PASS about-name     element
  PASS about-ios      element
  PASS general-title  element
PASS settings-about  3/3 checks · 41s
```

> **Born in production.** Diemon is extracted from an internal QA agent that runs hundreds of journeys against a
> real production iOS app end to end — no mocks — and covers over 500 of its catalogued test cases.

## Contents

- [Why Diemon](#why-diemon)
- [Diemon as your QA engineer](#diemon-as-your-qa-engineer)
- [Requirements](#requirements)
- [Quick start](#quick-start-5-minutes-no-app-needed)
- [Use it on your app](#use-it-on-your-app)
- [How it works](#how-it-works)
- [Faster and cheaper runs](#faster-and-cheaper-runs): replay, slim simulators, build cache, cost
- [How fast / how cheap](#how-fast--how-cheap)
- [Writing journeys](#writing-journeys)
- [Editor autocomplete](#editor-autocomplete)
- [Configuration](#configuration)
- [CLI](#cli)
- [Reports and exit codes](#reports-and-exit-codes)
- [Safety model](#safety-model)
- [CI usage](#ci-usage)
- [FAQ](#faq)
- [Roadmap](#roadmap)
- [Contributing](#contributing)

## Why Diemon

UI tests that select elements by id break every time the layout moves, and writing them takes longer than
the feature did. AI agents can now use an app like a person: read the screen, tap the button that says
"Continue", scroll until the row shows up. That makes them good at getting through an app. It doesn't make
them good judges of whether the app is right. A model asked "did it work?" tends to say yes.

Diemon splits the two jobs: **the agent taps** (it follows steps you wrote in plain language, with a small set of
tools and no shell), **your checks decide** (code evaluates each one: an element on screen, a line in your API
log, a script that exits 0), and **every run has evidence**.

| | Scripted UI tests (XCUITest, Detox, Maestro) | "LLM says it looks fine" agents | **Diemon** |
|---|---|---|---|
| What you write | Selectors and every step | A goal | The intent (steps in plain English) and the checks that must be true |
| Who finds the way through the app | Your script, exactly as written | The model | The agent, from what is on screen |
| When the layout or a label moves | The test breaks until someone edits it | Usually still "passes" | The agent adapts; `diemon sync` proposes edits to journeys the change breaks |
| Who decides PASS or FAIL | Code (your assertions) | The model's opinion | **Code**, from the checks you wrote. The rare `judged` check is marked as such |
| Evidence | Logs, maybe a screenshot | A summary | The snapshot behind every check, screenshots, an audit log of every tool call, bug drafts |

Diemon doesn't replace your unit tests or a few precise XCUITests. It covers the end-to-end journeys that are slow
to script and quick to break.

## Diemon as your QA engineer

Diemon does more than run tests. It covers the whole loop a QA engineer runs:

```
diemon explore  ->  diemon author  ->  diemon run  ->  runs/<id>/bugs/  ->  diemon sync (on every change)
  map the app      write tests       run them       bug drafts           keep the tests up to date
```

1. **Explore.** `diemon explore --minutes 10` starts a live agent session that wanders through the app with the
   same toolkit and safety rules as a journey, but with no checks. It writes `.diemon/app-map.md` (screens, how
   to reach them, the main flows) and draft journeys for those flows, using labels it actually saw on screen.
2. **Write tests in English.** `diemon author "A new user can turn on dark mode from Settings"` drafts
   `journeys/<id>.yaml` from one tool-less `claude -p` call. The draft is validated against the journey schema
   (one retry on an invalid answer) and written with `status: draft`. It never touches a device.
3. **Run.** `diemon run` runs the active journeys; draft ones run only when you name them
   (`diemon run --journey dark-mode`). Promote a draft to `status: active` once it passes for the right reason.
4. **File bugs.** Every failed required check gets a bug draft in `runs/<id>/bugs/`, with the steps, the
   expected and actual result, and the screenshot.
5. **Keep tests up to date.** `diemon sync` reads your app repo's `git log` and diffs since the last sync and asks
   one `claude -p` call which journeys the change affects, which new journeys it needs (written as drafts), and
   which journeys it breaks. Fixes are written next to the original as `journeys/<id>.proposed.yaml`, never
   over it. `diemon sync --run` then runs the affected active journeys. Put it on every pull request
   ([example workflow](examples/github-actions/diemon-sync.yml)).

Everything Diemon writes for you is a draft or a proposal: a person reviews it before it can change a verdict.

## Requirements

- macOS with Xcode and at least one iOS simulator runtime
- Node.js 22.13 or newer
- The [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI, logged in with a subscription or an
  `ANTHROPIC_API_KEY`

`diemon doctor` checks all of these (plus the simulator lease and device tools Diemon drives) and tells
you what is missing.

## Quick start (5 minutes, no app needed)

The built-in example runs against the iOS **Settings** app, which every simulator has. You see a real pass
before you touch your own app.

```bash
npm i -g diemon                   # or prefix each command with npx diemon
mkdir diemon-try && cd diemon-try
diemon init --example settings       # writes diemon.config.yaml and journeys/
diemon doctor                        # Node, Xcode, simulators, claude CLI, disk
diemon run                           # leases a simulator, runs the journeys
diemon report --open                 # opens report.html of the latest run
```

`diemon run` prints a verdict for each journey and exits 0 when everything passed. The report shows each check
with the screenshot and UI snapshot it was judged against.

## Use it on your app

**1. Build your app for the simulator.** Diemon installs a simulator `.app`, not an `.ipa`:

```bash
xcodebuild -scheme MyApp -sdk iphonesimulator -configuration Debug -derivedDataPath build
```

**2. Point the config at it.** Run `diemon init` in your project root (it detects the bundle id from an
`.app` when it can), or edit `diemon.config.yaml`:

```yaml
app:
  bundleId: com.example.myapp
  appPath: ./build/Build/Products/Debug-iphonesimulator/MyApp.app
simulator:
  device: "iPhone 16"
agent:
  model: sonnet
```

Prefer to let Diemon build it? Use `app.build.command` and `app.build.output` instead of `appPath`
(see [Configuration](#configuration)).

**3. Write your first journey.** `diemon new onboarding` scaffolds `journeys/onboarding.yaml`; or let Diemon
draft it: `diemon author "A new user gets through onboarding to the home screen" --id onboarding`. Either way,
review the steps and the checks:

```yaml
id: onboarding
title: A new user gets through onboarding to the home screen
status: active
start: fresh
tags: [smoke]
intent: |-
  1. On the welcome screen, tap "Get started". Take a snapshot.
  2. Swipe through the intro pages until you see "You're all set". Check intro-done.
  3. Tap "Continue". Take a snapshot. Check home-shown. STOP.
checks:
  - id: intro-done
    required: true
    description: 'On the last intro page, "You''re all set" shows.'
    expect: { element: { text: "You're all set" }, state: present }
  - id: home-shown
    required: true
    description: 'After Continue, the "Home" tab is selected.'
    expect: { element: { label: "Home", role: Button, selected: true }, state: present }
```

**4. Run it.**

```bash
diemon run --journey onboarding
diemon report --open
```

The [getting started guide](docs/getting-started.md) walks through this with troubleshooting, and
[writing journeys](docs/writing-journeys.md) covers how to write steps an agent follows and checks that can
actually fail.

## How it works

```
journeys/*.yaml  ->  diemon run  ->  lease a simulator (SimLock)  ->  install + launch your .app
  intent (steps)                         |
  checks (what must be true)             v
                         headless `claude -p` agent with ONE MCP server: the Diemon toolkit
                         (snapshot, press, type, scroll, swipe, back, screenshot, check, note_finding, note_ux, finish)
                                         |
                                         v
                  runs/<run id>/: report.md, report.html, run-report.json, screenshots, snapshots, audit.jsonl, bugs/
```

1. `diemon run` runs your `beforeRun` hook, leases a matching simulator through SimLock, and installs and
   launches your `.app`.
2. For each journey it runs `beforeJourney`, then (for `start: signed-in`) replays your `signIn` macro with no
   model involved.
3. It starts a headless Claude Code agent (`claude -p`) whose only tools are the Diemon toolkit. The agent
   reads the journey's `intent` and works through it. (A journey with a current replay script walks its
   recorded path through the same toolkit with no model first; see [replay](#replay-without-a-model).)
4. When the intent says "check `<id>`", the agent calls `check`. Diemon evaluates that check in code against
   the snapshot the agent just took, the log, or the command's exit code, and records the result.
5. The journey's verdict comes from its required checks. Diemon writes the run folder and runs `afterRun`.

## Faster and cheaper runs

Four things keep repeat runs quick and the model bill visible. All four are on by default and none of them
changes how a verdict is reached.

### Replay without a model

A journey that passed cleanly with a live agent leaves a **replay script** (`.diemon/replays/<journey>.json`,
written when `run.record` is on, the default). The next `diemon run` (with `run.replay: auto`, the default, or
`--replay`) walks that path again with **no model**: the same toolkit, the same `neverPress` guard, the same
evidence. Each `check` is still captured and evaluated by code exactly as in a live run, and judged checks are
still reviewed afterwards, so a replay never weakens a verdict.

- **What a script holds.** Each tap and field as selector alternatives (`id="…"`, `role="button" label="…"`,
  `label="…"`), never a ref or a screen point; scrolls, swipes, back, waits, relaunches and deep links as
  recorded; and the checks, in order. Typed text is never stored: a typing step names the span of the journey's
  own `intent` the text came from, so a journey that types something that isn't in its intent is not recorded.
- **When a step is stale.** The replay acts only when exactly one element on screen matches the target (it
  keeps looking for about 10 s), and calls `check` only once the check would pass (it looks three times, 2 s and
  4 s apart, recording nothing). At the first step it can't do as recorded, it **falls back to a live agent
  session that continues from there**: the agent is told which steps were replayed, which step went stale and
  why, and which checks are already recorded. A clean pass then records the path again.
- **When a script is not used.** Any edit to the journey's `intent`, `start` or `checks` makes its script stale,
  and the journey runs live (the report says why). `run.replay: off` (or `--no-replay`) always runs live.
  `run.replay: only` (or `--replay-only`) never calls the agent: a journey without a current script is BLOCKED,
  and a stale step makes it INCONCLUSIVE. Use it for a model-free regression lane.
- **In the report.** Every journey is marked `replay`, `replay+fallback` or `live`, with the steps replayed, how
  long the replay and the agent took, the stale step, and the tokens saved against the last fully live pass of
  that journey.

### Slim simulators and the warm pool

`simulator.mode: slim` leases a SimLock **slim** simulator: a set of system services turned off, about a
quarter of the memory of a full one. Slim needs an iOS 18.5 or newer runtime, so the default is slim when the
host has one (the configured `runtime`, or any) and full otherwise.

SimLock erases a simulator between leases, and an erased slim simulator lacks the "Offline Dictation Status"
preferences a full one writes at first boot. Without them every keyboard loops in the dictation check (thousands
of errors a second, typing freezes). Diemon imports those preferences
([`assets/simulator/com.apple.assistant.support.plist`](assets/simulator/com.apple.assistant.support.plist),
language flags only) on **every** slim lease, before the app is opened. A failed import is a note in the report.

`simulator.warmPool` (default `1`) is how many simulators of this kind SimLock's warm pool should keep booted
between runs. `1` is what SimLock does on its own (it learns the kind from the first lease). `0` makes Diemon run
`simlock warm forget` after each run, so the idle simulator shuts down. More than `1` needs a target in SimLock's
own config: Diemon never edits it, but `diemon doctor` and the run notes print the exact `simlock config set
warmPool.targets …` line. `diemon doctor` reports the mode and the pool.

### Native build cache

With `app.build.command`, the built `.app` is cached in `.diemon/build-cache/`. The key is a sha256 over the
git blob ids of every file matched by `app.build.cache.inputs` (default `ios/**`, `**/Podfile.lock`,
`Gemfile.lock`, `package-lock.json`, `patches/**`; tracked and untracked-but-not-ignored files, hashed from the
working tree, so uncommitted edits count), plus `xcodebuild -version`, `node --version`, `ruby --version`, the
bundle id, the build command and its output path. With the same key, Diemon verifies the entry (bundle id, the
main executable's sha256) and copies it into place (`cp -cR`, an APFS clone) instead of building, so a change
that touches only JavaScript or assets outside the inputs reuses the binary. The 3 most recently used builds
are kept. Nothing about the cache is fatal: anything it can't read turns it off for that build, with a note.
The report says `hit`, `miss` or `off`. `--no-build-cache` skips it for one run;
`app.build.cache.enabled: false` turns it off.

### Cost per run

Every `claude -p` call reports what it cost (`total_cost_usd`, input, output and cache tokens, turns). Diemon
records it per journey (the agent session plus judged reviews), sums it per run, and shows it in `report.md`,
`report.html`, `run-report.json` and the `diemon ui` dashboard (a **Costs** tab adds `author`, `sync` and
`explore` from `.diemon/costs.jsonl`). `--max-cost <usd>` stops starting new journeys once the run has spent
more than that: the rest are BLOCKED with the reason "budget". With a subscription login the CLI still reports
`total_cost_usd`, which is what the same tokens would cost on the API.

## How fast / how cheap

What has been measured, and what hasn't:

- **Measured in Diemon (the `settings-about` example, slim iPhone 17 simulator, iOS 26.4, 2026-12-03).**

  | Run | Mode | Agent time | Model calls | Tokens | Cost | Verdict |
  |---|---|---|---|---|---|---|
  | 1 | live | 26.3 s (7 turns) | 1 | 62k | $0.06 | PASS (3 of 3 checks) |
  | 2 | replay | 15.4 s (6 of 6 steps) | 0 | 0 | $0.00 | PASS (3 of 3 checks) |

  Run 1 recorded the 6-step script from its clean pass; run 2 replayed it with no model, and code evaluated the
  same checks against fresh snapshots. Both leases were slim, with the offline dictation preferences imported.
- **Measured (in the internal tool this project comes from, one journey, one live device).** A replay walked 6
  of 7 recorded steps (real taps, a swipe and three passing checks) in 18 s with no model, then went stale on the
  7th step (the app needed more scrolling than when the path was recorded). The live fallback passed. That run
  shows real taps replaying with no model and a stale step turning into a live pass rather than a false bug.
- **Not yet measured.** How often scripts
  go stale across app versions; slim vs full boot and run times on your Mac; build cache hit rates on a real
  project. The stale-step fallback and the build cache are covered by unit tests with fakes, not by live runs
  yet.
- **What you can expect by design.** A full replay makes no agent model call, so its agent cost is zero (judged
  checks still cost one review call each). A replay + fallback costs the fallback session. A build cache hit
  skips the build command entirely. Every run's report shows the real numbers for your app, so measure there.

## Writing journeys

A journey is one YAML file in `journeys/`: what to do (`intent`) and what must be true (`checks`).

| Key | Values | Meaning |
|---|---|---|
| `id` | lowercase letters, digits, `-` | Unique name, used by `--journey` and in reports |
| `title` | text | One line, shown in reports and `diemon list` |
| `status` | `draft` \| `active` \| `quarantined` | Where the journey is in its life |
| `start` | `fresh` \| `signed-in` | `signed-in` replays the `signIn` macro from the config first |
| `tags` | list | Select journeys with `diemon run --tag smoke` |
| `intent` | numbered steps | What the agent does, in plain language. Name the checks to call, and end with `STOP.` |
| `checks` | list | Each has an `id`, `required` (true/false), a `description` and an `expect` |

### The four check kinds

**`element`**: something is (or isn't) on screen. Match on any of `text`, `label`, `labelPattern` (a regex),
`identifier`, `role`, `selected`, `enabled`, with `state: present` or `state: absent`. Code evaluates it against
the UI snapshot the agent took when it called `check`.

```yaml
- id: about-ios
  required: true
  description: 'On the About page, the "iOS Version" row is there.'
  expect: { element: { labelPattern: "^iOS Version" }, state: present }
```

**`log`**: your backend saw the request. A regex over a log file named under `logs:` in the config. Only lines
written during this journey count.

```yaml
- id: order-created
  required: true
  description: 'The API logged the new order.'
  expect: { log: { source: api, pattern: "POST /v1/orders 201", minCount: 1 } }
```

**`command`**: anything a script can assert, such as a row in your test database. Exit 0 passes. Diemon runs
it on the host; the agent never does.

```yaml
- id: order-in-db
  required: true
  description: 'The order exists in the test database.'
  expect: { command: { run: "./scripts/assert-order-exists.sh", timeoutSeconds: 30 } }
```

**`judged`**: for the few things code can't see. A separate model call looks at the screenshot and answers
PASS or FAIL with a reason. The report marks these results as *judged*, so you always know which verdicts came
from a model.

```yaml
- id: price-format
  required: false
  description: 'The price on the cart screen looks like money.'
  expect: { judged: { question: "Is the price formatted as currency?" } }
```

Prefer `element`, `log` and `command`. Use `judged` sparingly, and usually with `required: false`.

## Editor autocomplete

Diemon publishes JSON Schemas for both file types, generated from the same zod schemas the CLI validates with:
[`schemas/diemon.config.schema.json`](schemas/diemon.config.schema.json) and
[`schemas/journey.schema.json`](schemas/journey.schema.json). Every file `diemon init`, `diemon new`,
`diemon author`, `diemon sync` and `diemon explore` writes starts with a line that points
[yaml-language-server](https://github.com/redhat-developer/yaml-language-server) (VS Code's YAML extension, Zed,
Neovim, JetBrains) at its schema, so you get completion, hover docs and errors as you type:

```yaml
# yaml-language-server: $schema=https://unpkg.com/diemon/schemas/journey.schema.json
```

A few rules live only in code (an element matcher needs at least one field, at least one check is required,
check ids are unique, regexes compile); `diemon run --dry-run` reports those.

## Configuration

`diemon init` writes `diemon.config.yaml` at the root of your project. Values written `${VAR}` come from the
environment (or a `.env` file next to the config), never from the YAML itself.

```yaml
app:
  bundleId: com.example.myapp          # required
  appPath: ./build/MyApp.app           # a simulator build; or use `build`
  # build:
  #   command: "xcodebuild -scheme MyApp -sdk iphonesimulator -configuration Debug -derivedDataPath build"
  #   output: build/Build/Products/Debug-iphonesimulator/MyApp.app
simulator:
  device: "iPhone 16"
  # runtime: "iOS 18.4"
agent:
  model: sonnet
  maxTurns: 80
  timeoutMinutes: 15
hooks:
  beforeRun: ""
  beforeJourney: ""
  afterRun: ""
logs:
  api: ./logs/api.log
safety:
  neverPress: ["Pay", "Place order", "Buy", "Delete account", "Subscribe"]
  secrets: [".env"]
signIn:
  steps:
    - { tap: "Sign in" }
    - { type: "${DIEMON_TEST_EMAIL}", into: "Email" }
    - { type: "${DIEMON_TEST_PASSWORD}", into: "Password" }
    - { tap: "Continue" }
    - { waitFor: "Home" }
```

| Key | Example | Description |
|---|---|---|
| `app.bundleId` | `com.example.myapp` | **Required.** The app's bundle identifier. |
| `app.appPath` | `./build/MyApp.app` | A simulator build of the app. Use this or `app.build`. |
| `app.build.command` | `xcodebuild -scheme MyApp …` | A command that builds the app for the simulator. |
| `app.build.output` | `build/Build/Products/Debug-iphonesimulator/MyApp.app` | Where `build.command` leaves the `.app`. |
| `app.urlSchemes` | `["myapp"]` | Optional. The only URL schemes the agent may open as deep links. Default: none. |
| `runsDir` | `runs` | Optional. Where run folders go, relative to the config. |
| `simulator.device` | `"iPhone 16"` | Device type name. SimLock leases a simulator that matches. |
| `simulator.runtime` | `"iOS 18.4"` | Optional. Pin the iOS runtime. |
| `simulator.mode` | `slim` | Optional. `slim` or `full`. Default: `slim` when an iOS 18.5+ runtime is installed, else `full`. |
| `simulator.warmPool` | `1` | Simulators SimLock keeps booted between runs. `0`: forget the kind after each run. More than `1` needs a SimLock target (`diemon doctor` prints it). |
| `app.build.cache.enabled` | `true` | Reuse a verified earlier build when its key is unchanged. |
| `app.build.cache.inputs` | `["ios/**", "**/Podfile.lock", …]` | Git pathspec globs whose contents make up the build cache key. |
| `run.replay` | `auto` | `auto`: replay journeys with a current script, falling back to the agent at the first stale step. `off`: always live. `only`: never call the agent. |
| `run.record` | `true` | Record a replay script from every clean PASS that the agent drove. |
| `agent.model` | `sonnet` | Passed to `claude -p --model`. |
| `agent.maxTurns` | `80` | Upper limit on agent turns per journey. |
| `agent.timeoutMinutes` | `15` | Upper limit on time per journey. |
| `agent.judgeModel` | `sonnet` | Optional. The model that answers `judged` checks. Defaults to `agent.model`. |
| `hooks.beforeRun` | `docker compose up -d && ./scripts/wait-healthy.sh` | Optional shell command before the first journey. |
| `hooks.beforeJourney` | `./scripts/reset-db.sh` | Optional shell command before every journey. |
| `hooks.afterRun` | `docker compose down` | Optional shell command after the last journey. |
| `logs.<name>` | `api: ./logs/api.log` | Optional. Log files that `log` checks read, by name (`source: api`). |
| `safety.neverPress` | `["Pay", "Buy", …]` | Button labels the agent may never press. Case-insensitive prefixes. |
| `safety.secrets` | `[".env"]` | Files whose **values** are redacted from every log and report. The agent never reads them. |
| `signIn.steps` | see above | Optional macro run before `start: signed-in` journeys, without a model. Steps: `tap`, `type` + `into`, `waitFor`. |

Hooks are run by Diemon on your machine, never by the agent. A failing hook makes the journey BLOCKED.

## CLI

| Command | What it does |
|---|---|
| `diemon init [--example settings]` | Writes `diemon.config.yaml`, `journeys/` and `.gitignore` lines. Detects the bundle id from an `.app`. `--example settings` sets up the Settings app example. |
| `diemon doctor [--deep]` | Checks Node, Xcode, `simctl`, SimLock, agent-device, the `claude` CLI and free disk; with a config, also the simulator mode (slim or full, and why) and the warm pool. `--deep` also makes one tiny `claude -p` call. |
| `diemon run [--journey a,b] [--tag smoke] [--keep-sim] [--dry-run]` | Runs journeys: all active ones, the ones named, or the ones with a tag. `--keep-sim` keeps the simulator after the run. `--dry-run` validates the config and journeys, builds every prompt and prints the plan (including which journeys have a replay script), without leasing a simulator or calling a model. Only `active` journeys run by default; `draft` and `quarantined` ones run when named with `--journey`. |
| `diemon run --replay` \| `--replay-only` \| `--no-replay` | Overrides `run.replay` for one run: `auto`, `only` (never call the agent) or `off` (always live). |
| `diemon run --max-cost <usd>` | Stops starting journeys once the run has spent more than this (as `claude -p` reports it); the rest are BLOCKED "budget". |
| `diemon run --no-build-cache` | Builds with `app.build.command` even when a cached build matches. |
| `diemon report [<run id>] [--open]` | Prints the report of a run (the latest by default). `--open` opens `report.html`. |
| `diemon list` | Lists journeys and their last verdict, and any proposed edits waiting for review. |
| `diemon new <id>` | Scaffolds `journeys/<id>.yaml` from a template. |
| `diemon author "<what to test>" [--id <id>] [--force]` | Drafts `journeys/<id>.yaml` (`status: draft`) from a plain-English description with one tool-less `claude -p` call, validated against the journey schema and your config (one retry). Never touches a device. |
| `diemon sync [--repo <path>] [--since <git ref>] [--run]` | Reads the app repo's git changes since the last sync (first time: the last 20 commits) and, with one `claude -p` call, lists the journeys they affect, drafts new journeys, and writes proposed edits as `journeys/<id>.proposed.yaml`. Writes `.diemon/sync/<timestamp>.md`; the sync point in `.diemon/state.json` moves only on success. `--run` runs the affected active journeys. |
| `diemon explore [--minutes 10] [--focus "<area>"]` | A live agent session explores the app (no checks, same safety), then writes `.diemon/app-map.md` and draft journeys for the main flows. |
| `diemon ui [--port 4400]` | A small local dashboard: runs (with mode and cost per journey), journeys, bugs, screenshots and model costs. |
| `diemon clean` | Releases stale simulator leases. |

Every command takes `--config <path>`; by default Diemon finds `diemon.config.yaml` from the current directory up.

## Reports and exit codes

Every run writes one folder:

```
runs/<run id>/
  report.md          # the summary, readable in a terminal or a pull request
  report.html        # the same with screenshots inline (diemon report --open)
  run-report.json    # machine-readable, for CI and your own tooling
  screenshots/       # what the screen looked like at each step and check
  snapshots/         # the UI snapshot every element check was evaluated against
  audit.jsonl        # every tool call the agent made, in order
  bugs/              # bug drafts for failures and for findings the agent noted
```

Diemon also keeps project state in `.diemon/` (ignored by git): `replays/<journey>.json` (replay scripts),
`build-cache/` (cached builds), `costs.jsonl` (model cost per command) and `leases.json`.

Each journey gets one verdict:

| Verdict | Meaning | Exit code |
|---|---|---|
| **PASS** | Every required check passed. | `0` |
| **FAIL** | A required check failed. | `1` |
| **BLOCKED** | Setup failed: no simulator, the app did not launch, or a hook failed. | `3` |
| **INCONCLUSIVE** | A required check was never reached, or the agent stopped early. | `5` |

A run of several journeys exits with the worst verdict among them: BLOCKED (3) over FAIL (1) over INCONCLUSIVE (5) over PASS (0). A bad option or config exits `2`.

INCONCLUSIVE is not a pass. It means the agent didn't get far enough to prove anything; the audit log and
screenshots show where it stopped. Optional checks (`required: false`) are reported but don't change the
verdict.

## Safety model

An agent that can tap anything in your app needs limits. Diemon's are on by default.

- **No shell for the agent.** The agent runs with a single MCP server, the Diemon toolkit. It can look at the
  screen and touch it. It cannot run commands, read files or reach the network.
- **Buttons it may never press.** `safety.neverPress` is a deny-list of label prefixes, matched
  case-insensitively ("Pay", "Buy", "Delete account" …). The toolkit refuses those taps no matter what the
  agent asks for. `diemon explore` runs under the same list.
- **Secrets stay out.** The agent never reads the files in `safety.secrets`, and their values are redacted from
  every log, snapshot, report and bug draft. `${VAR}` values come from the environment, not from YAML you
  commit.
- **Deep links to your app only.** The agent can open deep links only in your app's own URL scheme.
- **Diemon runs the commands, not the agent.** Hooks and `command` checks are shell commands *you* wrote, run
  by Diemon on the host. The agent can't start or change them, and `author`, `sync` and `explore` never draft a
  `command` check.
- **Drafts, not changes.** `author`, `sync` and `explore` call the model with no tools at all for drafting, write
  new journeys as `status: draft`, and never overwrite a journey: edits go to `<id>.proposed.yaml`.

Point Diemon at test accounts and test backends, not production. Treat journey and config files like code:
they can run commands on the machine that runs Diemon. See [SECURITY.md](SECURITY.md).

## CI usage

Diemon needs macOS, Xcode and a simulator, so use a macOS runner. In CI the Claude Code CLI authenticates with
an API key: add one as a repository secret named `ANTHROPIC_API_KEY`. Two ready-to-copy workflows:

- [`examples/github-actions/diemon.yml`](examples/github-actions/diemon.yml): build the app, `diemon run --tag smoke`,
  upload `runs/` as an artifact.
- [`examples/github-actions/diemon-sync.yml`](examples/github-actions/diemon-sync.yml): on every pull request,
  `diemon sync --since origin/<base> --run` flags and runs the journeys the change affects, and uploads the sync
  report and any proposed edits.

```yaml
# .github/workflows/diemon.yml (abridged)
jobs:
  smoke:
    runs-on: macos-15
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm i -g diemon @anthropic-ai/claude-code
      - run: xcodebuild -scheme MyApp -sdk iphonesimulator -configuration Debug -derivedDataPath build
      - run: diemon run --tag smoke
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      - if: always()
        uses: actions/upload-artifact@v4
        with: { name: diemon-runs, path: runs/ }
```

Any exit code other than 0 fails the job. The uploaded `runs/` folder holds the reports, screenshots and bug
drafts; secrets are already redacted from it.

## FAQ

**What does a run cost?** Every report says: cost and tokens per journey and per run, as `claude -p` reports
them. A live journey is one agent session, capped by `agent.maxTurns` and `agent.timeoutMinutes`, plus one model
call per `judged` check; a journey that replays its recorded path makes no agent call at all. With a Claude
subscription it counts toward your plan's usage; with an API key you pay for the tokens used. `--max-cost`
caps a run. Run a `smoke` tag on every pull request and everything nightly.

**Which model does it use?** Whatever you set in `agent.model`. It is passed straight to
`claude -p --model`, so any model your Claude Code CLI accepts works. The example uses `sonnet`.

**Is a replayed PASS as good as a live one?** The checks are evaluated the same way, by code, from evidence the
toolkit captures at that moment. The replay can't pass a check the app doesn't satisfy; when the recorded path no
longer fits, it hands over to the agent rather than failing. What a replay doesn't do is explore: it walks the
path that passed last time, so pair it with live runs (for example nightly with `--no-replay`).

**What about flaky tests?** The verdict comes from code, so the same screen always gets the same result.
Flakiness usually comes from the app's state or from a vague intent. Reset data in a `beforeJourney` hook, start
from `fresh`, name exact button labels in the steps, and mark a journey `quarantined` while you fix it. When
something does fail, the snapshot behind the check and the audit log show you why.

**Do I need the app's source code?** No. Diemon needs a simulator build (`.app`) and its bundle id. The agent
reads the accessibility tree, so good accessibility labels make journeys easier to write.

**Does it replace XCUITest?** No. Keep fast, precise unit and UI tests for what they're good at. Diemon covers
the end-to-end journeys that are slow to script and quick to break: onboarding, sign-in, checkout against a
test backend.

**Will Diemon change my tests on its own?** No. `author`, `sync` and `explore` write new journeys as
`status: draft` (they never run until you name them or promote them) and write edits next to the original as
`journeys/<id>.proposed.yaml`. Accepting one is a `mv` you make, and review, yourself.

**Android?** Not yet. It's first on the [roadmap](#roadmap).

## Roadmap

- **Android** emulators.
- **Real devices**, not only simulators.
- **Replay**: judge how often scripts go stale across app versions, and replay each script a few times to measure
  flakiness before relying on `--replay-only`.

Ideas and pull requests welcome; open an issue to discuss bigger changes first. See the [changelog](CHANGELOG.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md), and report
security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE).
