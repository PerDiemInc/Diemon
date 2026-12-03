# Changelog

All notable changes to Diemon are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Diemon uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### 0.2.0 (unreleased): faster and cheaper runs

#### Added

- Replay without a model: a clean live PASS records `.diemon/replays/<journey>.json` (`run.record`, default
  on). `diemon run` replays journeys that have a current script through the same toolkit and guards, and falls
  back to a live agent session that continues from the first stale step (`run.replay: auto`, the default).
  `run.replay: only` / `--replay-only` never calls the agent; `off` / `--no-replay` always runs live. Checks are
  evaluated by code from evidence exactly as in a live run. Reports mark each journey `replay`,
  `replay+fallback` or `live`, with timings, the stale step and the tokens saved against the last live pass.
- Slim simulators: `simulator.mode: slim | full` (default slim when an iOS 18.5+ runtime is installed). Every
  slim lease imports the offline dictation preferences, without which keyboards freeze on an erased slim
  simulator.
- `simulator.warmPool` (default 1) for SimLock's warm pool; 0 forgets the kind after a run. `diemon doctor`
  reports the simulator mode and the pool.
- Native build cache for `app.build.command` (`.diemon/build-cache`, `app.build.cache.enabled`,
  `app.build.cache.inputs`, `--no-build-cache`): a verified earlier build is restored with `cp -cR` when the hash of
  the native inputs and the toolchain is unchanged. The report says `hit`, `miss` or `off`.
- Cost per journey and per run (cost, tokens and turns as `claude -p` reports them) in `report.md`,
  `report.html`, `run-report.json` and `diemon ui`, plus a Costs tab for `author`, `sync` and `explore`
  (`.diemon/costs.jsonl`). `--max-cost <usd>` stops starting journeys once a run has spent more (the rest are
  BLOCKED "budget").

## [0.1.0] - 2026-12-03

The first public release: your AI QA engineer for iOS apps. The agent taps. Your checks decide.

### Added

- `diemon run`: a headless Claude Code agent (`claude -p`) taps through your app in a leased iOS simulator using
  only the Diemon toolkit (snapshot, screenshot, press, type, scroll, swipe, back, wait, relaunch_app,
  open_deep_link, check, note_finding, note_ux, finish). No shell.
- Journeys in YAML: plain-English `intent` plus `checks` evaluated by code: `element` (UI snapshot), `log` (regex
  over a configured log), `command` (host script, run by Diemon) and `judged` (a separate model looks at the
  screenshot; marked "judged" in reports).
- Verdicts PASS, FAIL, BLOCKED and INCONCLUSIVE with exit codes 0, 1, 3 and 5; `--dry-run` validates everything
  without a simulator or model.
- Evidence for every run: `report.md`, `report.html`, `run-report.json`, screenshots, snapshots, `audit.jsonl` and
  bug drafts in `runs/<run id>/`.
- `diemon author "<what to test>"`: drafts a journey (`status: draft`) from plain English with one tool-less model
  call, validated against the journey schema, with one retry.
- `diemon sync`: reads the app repo's git changes since the last sync, flags affected journeys, drafts new ones and
  writes proposed edits as `journeys/<id>.proposed.yaml`; `--run` runs the affected active journeys.
- `diemon explore`: a live agent session maps the app and drafts journeys for its main flows, plus
  `.diemon/app-map.md`.
- `diemon init` (with the built-in Settings example), `doctor`, `report`, `list`, `new`, `ui` (local dashboard) and
  `clean`.
- JSON Schemas for `diemon.config.yaml` and journeys (`schemas/`), referenced from every template for editor
  autocomplete.
- Safety by default: `neverPress` deny-list, secret redaction in every log and report, deep links only to the
  app's own schemes, an allowlisted environment for every `claude` child.
- Hooks (`beforeRun`, `beforeJourney`, `afterRun`) and a `signIn` macro replayed without a model.

[Unreleased]: https://github.com/PerDiemInc/Diemon/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/PerDiemInc/Diemon/releases/tag/v0.1.0
