# Diemon: design

Diemon is an open-source AI QA agent for iOS apps. An AI agent (headless Claude Code, `claude -p`) taps through your
app in a leased iOS simulator like a person would. A separate piece of plain code, not the agent, decides PASS or FAIL
from checks you write down in a journey file. Every run leaves evidence: screenshots, UI snapshots, logs, and bug drafts.

It is the generic, vendor-neutral version of an internal tool. Nothing in this repository may name or depend on a
specific company, product, payment provider, backend, store, or customer.

## Goals

- Five-minute onboarding: `npm i -g diemon` (or `npx diemon`), `diemon init`, `diemon doctor`, `diemon run`.
  The built-in example runs against the iOS **Settings** app (`com.apple.Preferences`), so a new user sees a real
  pass before they touch their own app.
- Works with any iOS app: point it at a built simulator `.app` (or a build command) and a bundle id.
- Verdicts from checks, never from the model's opinion.
- Safe by default: no shell for the agent (tools only), redaction of secrets in every log and report, a deny-list of
  button labels the agent may never press (e.g. "Pay", "Delete account", "Buy"), deep links only to the app's own scheme.

## Non-goals

- Android (later). Real devices. A hosted service. Building your backend: Diemon runs optional hook commands instead.

## How it fits together

```
journeys/*.yaml  ->  diemon run  ->  lease a simulator (SimLock)  ->  install + launch your .app
  intent (steps)                         |
  checks (what must be true)             v
                         headless `claude -p` agent with ONE MCP server: the Diemon toolkit
                         (snapshot, tap/press, type, scroll, swipe, back, screenshot, check, note_finding, note_ux)
                                         |
                                         v
                  runs/<run id>/: report.md, report.html, run-report.json, screenshots, snapshots, audit.jsonl, bugs/
```

## Config: `diemon.config.yaml` (repo root of the user's project; `diemon init` writes it)

```yaml
app:
  bundleId: com.example.myapp          # required
  appPath: ./build/MyApp.app           # a simulator build; or use `build`
  # build:
  #   command: "xcodebuild -scheme MyApp -sdk iphonesimulator -configuration Debug -derivedDataPath build"
  #   output: build/Build/Products/Debug-iphonesimulator/MyApp.app
simulator:
  device: "iPhone 16"                  # device type name; SimLock leases a matching simulator
  # runtime: "iOS 18.4"                # optional
agent:
  model: sonnet                        # passed to `claude -p --model`
  maxTurns: 80
  timeoutMinutes: 15
hooks:                                 # optional shell commands, run by Diemon (never by the agent)
  beforeRun: ""                        # e.g. "docker compose up -d && ./scripts/wait-healthy.sh"
  beforeJourney: ""                    # e.g. "./scripts/reset-db.sh"
  afterRun: ""                         # e.g. "docker compose down"
logs:                                  # optional: files the `log` check reads (e.g. your API's request log)
  api: ./logs/api.log
safety:
  neverPress: ["Pay", "Place order", "Buy", "Delete account", "Subscribe"]   # case-insensitive label prefixes
  secrets: [".env"]                    # files whose VALUES are redacted from every log and report (never read by the agent)
signIn:                                # optional macro run before `start: signed-in` journeys (no model involved)
  steps:
    - { tap: "Sign in" }
    - { type: "${DIEMON_TEST_EMAIL}", into: "Email" }
    - { type: "${DIEMON_TEST_PASSWORD}", into: "Password" }
    - { tap: "Continue" }
    - { waitFor: "Home" }
```

`${VAR}` values come from the environment (or a `.env` next to the config), never from the YAML.

## Journey file: `journeys/<id>.yaml`

```yaml
id: settings-about                     # lowercase, digits, "-"
title: Settings shows the device's About page
status: active                         # draft | active | quarantined
start: fresh                           # fresh | signed-in
tags: [smoke]
intent: |-
  1. Tap "General". Take a snapshot.
  2. Tap "About". Take a snapshot; check about-name and about-ios.
  3. Go back. Check general-title. STOP.
checks:
  - id: about-name
    required: true
    description: 'Check on the About page: the "Name" row is there.'
    expect: { element: { label: "Name" }, state: present }
  - id: about-ios
    required: true
    description: 'Check in the same snapshot: the "iOS Version" row is there.'
    expect: { element: { labelPattern: "^iOS Version" }, state: present }
  - id: general-title
    required: false
    description: 'Check after going back: the General page title shows.'
    expect: { element: { text: "General", role: StaticText }, state: present }
```

Check kinds (`expect:`):
- `element`: match on `text`, `label`, `labelPattern` (regex), `identifier`, `role`, `selected`, `enabled`; `state: present | absent`.
  Evaluated by code against the UI snapshot the agent took when it called `check`.
- `log`: `{ log: { source: api, pattern: "POST /v1/orders 201", minCount: 1 } }`, a regex over a configured log file,
  only lines written during this journey.
- `command`: `{ command: { run: "./scripts/assert-order-exists.sh", timeoutSeconds: 30 } }`, exit 0 = pass. For database
  or backend assertions. Runs on the host, by Diemon, never by the agent.
- `judged`: `{ judged: { question: "Is the price formatted as currency?" } }`, a separate model call looks at the
  screenshot; result is PASS/FAIL with a reason, marked "judged" in the report.

Verdict per journey: PASS (all required checks passed), FAIL (a required check failed), INCONCLUSIVE (a required check
was never reached or the agent stopped early), BLOCKED (setup failed: no simulator, app did not launch, hook failed).
Exit code: 0 pass, 1 fail, 3 blocked, 5 inconclusive.

## CLI

```
diemon init [--example settings]                     # writes diemon.config.yaml, journeys/, .gitignore lines; detects bundleId from an .app
diemon doctor [--deep]                               # Node, Xcode, simctl, SimLock, agent-device, claude CLI, disk; --deep: one tiny claude -p call
diemon run [--journey a,b] [--tag smoke] [--keep-sim] [--dry-run]
diemon report [<run id>]                             # prints the report of a run (latest by default); --open opens report.html
diemon list                                          # journeys and their last verdict
diemon new <id>                                      # scaffolds a journey from a template
diemon author "<what to test>" [--id <id>]           # drafts journeys/<id>.yaml (status: draft) from plain English
diemon sync [--repo <path>] [--since <ref>] [--run]  # keeps journeys up to date with the app's git changes
diemon explore [--minutes 10] [--focus "<area>"]     # a live agent maps the app and drafts journeys
diemon ui [--port 4400]                              # small local dashboard: runs, journeys, bugs, screenshots
diemon clean                                         # releases stale simulator leases
```

## Repository layout

```
src/cli.ts, src/config/, src/journey/ (schema, load), src/device/ (simlock, agent-device), src/agent/ (claude -p runner,
prompt), src/toolkit/ (MCP server + tools), src/checks/ (element, log, command, judged), src/run/ (orchestration),
src/report/ (md, html, json), src/safety/ (redact, neverPress guard), src/ui/ (dashboard server + static page),
templates/ (init files), examples/settings/ (config + journeys for the Settings app), test/ (vitest, hermetic),
docs/ (index.html project site for GitHub Pages, guides).
```

Requirements: Node >= 22.13, macOS with Xcode and at least one iOS simulator runtime, Claude Code CLI logged in
(subscription or `ANTHROPIC_API_KEY`). License MIT.

## Implementation notes (decisions made while building 0.1.0)

- SimLock 0.8.0 and agent-device 0.21.41 are exact npm dependencies of Diemon, run from its own `node_modules/.bin`.
- Extra config keys: `runsDir` (default `runs`, relative to the config), `app.urlSchemes` (the only schemes the
  `open_deep_link` tool opens; default none), `agent.judgeModel` (model for `judged` checks; default `agent.model`).
- No `appPath` and no `build`: a system app (nothing is installed), as in `examples/settings`.
- Element matcher semantics: `label`/`labelPattern` look at the accessibility label only; `text` matches label, value or
  identifier (never the value of a field the agent typed into); `role` matches the element type (`StaticText`), its
  kind (`text`) or its UIKit class, ignoring case. `absent` needs a complete full snapshot.
- When checks run: `element`, `log` and `judged` checks when the agent calls `check` (judged ones are then reviewed after
  the session, from the screenshot taken at that moment). `command` checks run on the host after the session; a `log`
  check the agent never called is also evaluated then, over everything the journey wrote. Latest result per check wins.
- `run` runs `active` journeys; `draft`/`quarantined` only when named with `--journey`. A failed hook, build, lease,
  install, launch or `signIn` macro is BLOCKED. Run exit code = worst journey, blocked (3) > fail (1) > inconclusive (5)
  > pass (0); usage/config errors exit 2.
- `run --dry-run` validates the config and journeys, builds every prompt, prints the plan, and leases/installs/calls nothing.
- One simulator lease per run; the app is relaunched for each journey. `--keep-sim` keeps the lease (`diemon clean`
  releases it, and any lease a crashed run left, from `.diemon/leases.json`).
- Agent tools: snapshot, screenshot, press, type, scroll, swipe, back, wait, relaunch_app, open_deep_link, check,
  note_finding, note_ux, finish.

## Decisions: Diemon as a QA engineer (0.1.0)

- The project is named **Diemon** ("your AI QA engineer"; tagline "The agent taps. Your checks decide."): npm
  package `diemon`, CLI `diemon`, config `diemon.config.yaml`, state `.diemon/`, variables `DIEMON_*`, toolkit MCP
  server `diemon-toolkit` (tools `mcp__diemon-toolkit__<tool>`).
- Diemon covers the QA loop, not only the run: explore -> author -> run -> bug drafts -> sync. Everything the model
  writes is a draft or a proposal; only a person makes a journey `active` or accepts an edit.
- `diemon author "<description>" [--id <id>] [--force]`: ONE `claude -p --output-format json` call with the same
  isolation as every headless call and `--tools ""` (no tool at all: no device, no files, no shell). The answer
  must be `{"journey": {...}, "notes": [...]}`; Diemon forces `status: draft` (and `--id` when given), repairs a bad
  id into a slug, then validates: the journey schema, the config (log sources, `signIn` for `signed-in`), every
  check id named in the intent, an intent that ends with STOP, and no `command` checks (they run shell commands
  on the host, so a person adds them by hand). An invalid answer gets ONE retry with the problems listed; a second
  invalid answer writes nothing (exit 1). It refuses to overwrite an existing journey without `--force`. The file
  starts with the schema line and `# Review:` comments carrying the model's notes. It imports nothing that can
  reach a device (a unit test asserts this).
- `diemon sync [--repo <path>] [--since <ref>] [--run]`: the base is `--since`, else the last synced commit for
  that repo in `.diemon/state.json`, else 20 commits back (the empty tree for a shorter history). Diemon collects
  `git log --no-merges`, `git diff --stat` and per-file unified diffs (6 KB per file, 60 KB in all; lock files,
  binaries and `.pbxproj` only in the stat), redacted, plus the existing journeys, and makes ONE tool-less
  `claude -p` call for `{summary, affected, edits, newJourneys, notes}`. Unknown affected ids are dropped with a
  note; edits must name an existing journey and keep its id and status; new journeys (at most 3) are drafts with
  free ids. Same validation and single retry as `author`. New journeys go to `journeys/<id>.yaml` (`status:
  draft`), edits to `journeys/<id>.proposed.yaml` (never over the original; `loadJourneys` skips `*.proposed.yaml`
  and `diemon list` shows them), and a report to `.diemon/sync/<timestamp>.md`. The sync point moves only after all
  of that succeeded; with no new commits it makes no model call. `--run` then runs the affected journeys that are
  `active`, exactly like `diemon run --journey ...`, and exits with the run's code.
- `diemon explore [--minutes 10] [--focus "<area>"]`: one lease, install and launch like a run, then ONE live agent
  session with the same toolkit, `neverPress`, own-scheme deep links and no shell, under a synthetic journey whose
  single check is never called. The prompt asks for breadth-first exploration, no purchases or irreversible
  actions, fake data only, and a `finish` summary listing SCREENS and FLOWS with exact labels. Evidence goes to
  `.diemon/explore/<timestamp>/`. Then ONE tool-less `claude -p` call turns the summary, the findings and the labels
  actually seen in the snapshots (most frequent first, at most 400) into `{appMap, journeys, notes}`: at most 6
  draft journeys with the same validation as `author` (ids may not clash with existing ones), one retry. Writes
  `.diemon/app-map.md` and `journeys/<id>.yaml` (`status: draft`, never over an existing file). The lease is
  released whatever happens.
- JSON Schemas (`schemas/diemon.config.schema.json`, `schemas/journey.schema.json`) are generated from the zod
  schemas with `z.toJSONSchema` (draft-07, input side, so defaults are optional) by `npm run schemas`; a unit
  test fails when the committed files are stale. They are published in the npm package and referenced as
  `https://unpkg.com/diemon/schemas/<file>` from the `# yaml-language-server: $schema=...` first line of every
  template, example and generated journey. Refinements that JSON Schema cannot express stay in code.

## Decisions: faster and cheaper runs (0.2.0)

Four features ported from the internal tool this project was extracted from, made generic.

- **Replay without a model.** The toolkit records every served device action and check in `toolkit-state.json`
  (`actions`): a press or type target as selector alternatives built from the element the ref named in the
  latest snapshot (`id="…"`, `role="<kind>" label="…"`, `label="…"`; an agent's own selector is kept if the
  replay can verify it), never a ref or a point; typed text only as a span of the journey's `intent` (a typed
  string that is not in the intent makes the step unstorable, so secrets never reach a script); scroll, swipe,
  back, wait, relaunch, deep links (only if redaction leaves them unchanged) and `check` ids. A labelled element
  whose label redaction would rewrite is unstorable too.
  After a PASS that the agent drove (`live` or `replay+fallback`) with `run.record: true` (default), Diemon
  compiles `.diemon/replays/<id>.json` (`diemon-replay-v1`) when the session called `finish`, no call was
  refused or failed, every recorded check result passed (judged: pending), every required non-command,
  non-log check was checked, and every action is storable. The script carries a digest of the journey's id,
  intent, start and checks (any edit makes it stale), its source run, and a `baseline`: the usage and duration
  of the last fully live pass it descends from (kept across `replay+fallback` recompiles).
  With `run.replay: auto` (default) a journey with a current script is replayed in-process through
  `createToolkit` on the run's device, with the same guards: press/type poll snapshots for up to 10 s until
  exactly one element with a ref matches the first decisive alternative (ambiguity fails closed), then act on
  that ref; `check` steps first call `toolkit.preview` (a code evaluation that records nothing: no result, no
  budget) up to 3 times, 2 s and 4 s apart, and call `check` only when it would pass; when every step is done the
  replay calls `finish`. At the first step it cannot do, the replay's state is left in the session directory and
  the agent session starts with `resume: true` in its toolkit config (the MCP toolkit continues that state:
  checks, actions, call count, typed texts) and a `CONTINUE FROM HERE` block in the prompt (steps replayed, the
  stale step and why, checks recorded so far, as escaped JSON data). Verdicts are computed exactly as for a live
  session (`finalizeChecks` from evidence, command checks and judged reviews after the session). A check that
  never matches during replay is never recorded as a failure by the replay. `run.replay: only` never calls the
  agent: no current script is BLOCKED ("replay only: …"), a stale step is INCONCLUSIVE. `off` runs live. CLI:
  `--replay`, `--replay-only`, `--no-replay`. The replay toolkit's call budget is the agent's plus 12 per step,
  and a resumed agent gets its full budget on top of the calls the replay made.
  Deviation from the internal tool: there, a stale replay made the attempt inconclusive and a rerun started live
  from scratch; here the agent continues from the stale step in the same attempt. Scripts are built from the
  toolkit's own records instead of agent-device's `.ad` recordings, and judged checks replay (they are still
  reviewed by the judge model).
- **Slim simulators and the warm pool.** `simulator.mode` (`slim` | `full`): unset resolves to slim when
  `xcrun simctl list runtimes --json` shows an available iOS runtime at or above SimLock's 18.5 floor (the
  configured `runtime`, or any), else full; it is passed as `simlock lease --mode`. On every slim lease, before
  the app is installed or opened, Diemon runs `simlock simctl spawn <udid> defaults import
  com.apple.assistant.support assets/simulator/com.apple.assistant.support.plist`: SimLock erases devices between
  leases, and an erased slim device lacks "Offline Dictation Status", which makes keyboards loop (thousands of
  dictation errors a second, typing freezes). Keeping SimLock's siri slim category enabled did not fix that in the
  internal tool; importing the plist did. A failed import is a run note, not a BLOCK. Nothing runs `killall`
  inside a simulator (the iOS 26.4 runtime has none). `simulator.warmPool` (0-8, default 1): Diemon never edits
  SimLock's config. 1 relies on SimLock's learned target; 0 runs `simlock warm forget ios <model> [<os>] --mode
  <mode>` after the lease is released; more than 1 is checked against `simlock status --json` and, when no
  configured target is big enough, a note and `diemon doctor` print the `simlock config set warmPool.targets`
  line. `diemon doctor` (with a config) adds `sim mode` and `warm pool` lines; a daemon that is not running is a
  warning.
- **Native build cache.** For `app.build.command` only. Key: sha256 of canonical JSON over the schema version,
  `[path, blob id]` of every file `git ls-files --cached --others --exclude-standard` lists for
  `app.build.cache.inputs` (git `:(glob)` pathspecs relative to the config; default `ios/**`, `**/Podfile.lock`,
  `Gemfile.lock`, `package-lock.json`, `patches/**`) hashed from the work tree with `git hash-object
  --stdin-paths`, `xcodebuild -version`, `node --version`, `ruby --version`, the bundle id, the build command and
  the output path. Entries: `.diemon/build-cache/<key>/<App>.app` + `meta.json`; a hit is verified (key, schema,
  bundle id, the `CFBundleExecutable`'s sha256) and restored with `cp -cR` (falling back to `cp -R`); a miss
  builds, then stores only a build whose `CFBundleIdentifier` is the configured bundle id (temporary directory,
  then rename) and prunes to the 3 most recently used. Not a git work tree, no matching input, or any read error:
  off for that build with a note. Never fatal; only the build command itself can fail the run. Reported as
  `app.buildCache` (`hit` | `miss` | `off`, key prefix, notes); `--no-build-cache` and
  `app.build.cache.enabled: false` turn it off. Simpler than the internal cache (no per-key lock, no
  node_modules state, no Xcode-project outside references): widen `inputs` for a project that needs it.
- **Cost.** `usageFromResult` reads `total_cost_usd`, `usage.{input,output,cache_creation_input,
  cache_read_input}_tokens` and `num_turns` from the `result` event of both `stream-json` (agent sessions,
  `SessionResult.usage`) and `json` (one-shot calls, `onUsage` callback, also called when the answer is then
  refused). A journey's `usage` is its agent session plus its judged reviews; the run's is the sum. Reports
  (md/html/json) and `diemon ui` show both; replayed journeys show `saved` tokens and USD against the script's
  baseline (negative when the fallback cost more). `author`, `sync` and `explore` print their cost, and every
  command that called a model appends one line to `.diemon/costs.jsonl` (the dashboard's Costs tab and
  `/api/costs`). `--max-cost <usd>`: after each journey the run's spent USD is compared, and once it is greater,
  every journey not yet started is BLOCKED with `budget: not started, …` (exit 3). The figure is what claude
  reports; with a subscription login it is the API-equivalent cost, not money charged.

