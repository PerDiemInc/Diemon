# Contributing

Thanks for helping. Diemon is a small TypeScript CLI: the agent taps, plain code decides. Changes that keep
it that way are the easiest to merge.

## Set up

1. Fork and clone, then `npm install`. You need Node.js 22.13+.
2. `npm test` runs the test suite (vitest). The tests are hermetic: no simulator, no Xcode and no model calls,
   so they run anywhere, including Linux CI.
3. To try a change end to end on a Mac, run the CLI from your checkout against the Settings example:
   `diemon init --example settings` in a scratch folder, then `diemon doctor` and `diemon run`.

## Where things live

| Path | What it does |
|---|---|
| `src/cli.ts`, `src/cliArgs.ts` | Commands and flags |
| `src/commands/` | `init`, `doctor`, `author`, `sync`, `explore` and run-folder helpers |
| `src/schemas.ts`, `schemas/` | JSON Schemas generated from the zod schemas (`npm run schemas`; a test fails when they are stale) |
| `src/config/`, `src/journey/` | Loading and validating `diemon.config.yaml` and journey files |
| `src/device/` | Simulator leases (SimLock) and device control |
| `src/agent/` | The headless `claude -p` runner and its prompt |
| `src/toolkit/` | The MCP server and the tools the agent may use |
| `src/checks/` | `element`, `log`, `command` and `judged` checks |
| `src/run/` | Orchestration: hooks, journeys, verdicts |
| `src/report/` | `report.md`, `report.html`, `run-report.json` |
| `src/safety/` | Redaction and the `neverPress` guard |
| `src/ui/` | The local dashboard (`diemon ui`) |
| `templates/`, `examples/settings/` | Files `init` writes, and the Settings example |
| `docs/` | The project site (`index.html`, no build step) and guides |

## Ground rules

- **Verdicts come from code.** Don't add a path where the model's opinion decides PASS or FAIL. `judged` checks
  are the one exception, and they are always labelled as judged in reports.
- **The agent gets tools, not a shell.** New toolkit tools need a clear reason, must go through the `neverPress`
  guard and redaction, and need tests.
- **Safety changes need tests.** Anything touching `src/safety/`, the toolkit, hooks or `command` checks needs a
  test that shows the protection still holds.
- **Stay vendor-neutral.** No company, product, backend, payment provider or customer names in code, examples or
  docs. Use generic examples such as `com.example.myapp`.
- **Docs move with the code.** A new flag or config key goes in the README tables in the same pull request.

## Pull requests

Open the pull request as a draft early if you want feedback. Explain what changed and why, and how you tested
it. For larger changes (a new check kind, a new platform), open an issue first so we can agree on the shape.

By contributing you agree that your work is licensed under the [MIT License](LICENSE), and to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).
