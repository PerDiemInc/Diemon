# Security

Please don't open public issues for security problems. Use GitHub's **Report a vulnerability** button
(Security tab, then Advisories) on this repository, with steps to reproduce. We aim to reply within a few
business days.

## What we especially want to hear about

- A way for the agent to run a shell command, read a file, or reach anything beyond the Diemon toolkit.
- A way around the `neverPress` guard (a label, a gesture or a deep link that presses a denied button).
- A secret value from `safety.secrets` or the environment showing up unredacted in a log, snapshot, report,
  bug draft or the dashboard.
- A deep link the agent can open outside the app's own URL scheme.
- The local dashboard (`diemon ui`) exposing run data beyond the machine it runs on.

## Using Diemon safely

- **Journey and config files are code.** Hooks and `command` checks run shell commands on the machine that runs
  Diemon. Review changes to `diemon.config.yaml` and `journeys/` like any other code, and don't run journeys
  from sources you don't trust.
- **Test accounts and test backends only.** Don't point Diemon at production data or real payment methods.
  Keep `safety.neverPress` covering every button that spends money or deletes things.
- **Keep secrets out of YAML.** Use `${VAR}` and the environment or a git-ignored `.env`, and list secret files in
  `safety.secrets` so their values are redacted.
- **In CI**, store `ANTHROPIC_API_KEY` as an encrypted secret, and remember that uploaded `runs/` folders contain
  screenshots of whatever test data the app showed.
