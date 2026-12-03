# Getting started

This guide takes you from nothing to a passing run against the iOS Settings app, then to your first journey on
your own app. Allow about five minutes for the first part, longer for the second.

## 1. Check what you need

| You need | Check it with |
|---|---|
| macOS with Xcode | `xcodebuild -version` |
| At least one iOS simulator runtime | `xcrun simctl list runtimes` |
| Node.js 22.13 or newer | `node --version` |
| Claude Code CLI, logged in | `claude --version`, then `claude` once to log in |

The Claude Code CLI can log in with a Claude subscription, or use an `ANTHROPIC_API_KEY` from the environment.

## 2. Install Diemon

```bash
npm i -g diemon
```

Or skip the global install and prefix every command with `npx`, for example `npx diemon doctor`.

## 3. Try it on the Settings app

The Settings app (`com.apple.Preferences`) is on every simulator, so you don't need an app of your own yet.

```bash
mkdir diemon-try && cd diemon-try
diemon init --example settings
```

`init` writes:

- `diemon.config.yaml`: which app to test, which simulator, which model, and the safety settings.
- `journeys/`: the example journeys for the Settings app.
- a few lines in `.gitignore`, so run output stays out of git.

## 4. Run the doctor

```bash
diemon doctor
```

It checks Node, Xcode, `simctl`, the simulator lease tool (SimLock), the device tool (agent-device), the `claude`
CLI and free disk space, and says what to fix. `diemon doctor --deep` also makes one tiny `claude -p` call, to
prove the model is reachable before you start a long run.

## 5. Run the journeys

```bash
diemon run
```

Diemon leases a simulator, launches Settings, and starts the agent on each journey. You get a verdict per
journey: PASS, FAIL, INCONCLUSIVE or BLOCKED. Run a subset with `--journey settings-about` or `--tag smoke`. Add
`--keep-sim` to leave the simulator running afterwards so you can look at it.

## 6. Read the report

```bash
diemon report --open
```

This opens `report.html` for the latest run: every check with its result, the screenshot and UI snapshot it was
judged against, and the agent's notes. Everything lives in `runs/<run id>/`. `diemon report` without `--open`
prints the report in the terminal, and `diemon ui` starts a local dashboard of all your runs.

## 7. Point it at your app

1. **Build for the simulator.** Diemon installs a simulator `.app`:

   ```bash
   xcodebuild -scheme MyApp -sdk iphonesimulator -configuration Debug -derivedDataPath build
   ```

2. **Set up the config.** In your project root, run `diemon init`. It finds the bundle id from your `.app`
   when it can. Otherwise set them yourself:

   ```yaml
   app:
     bundleId: com.example.myapp
     appPath: ./build/Build/Products/Debug-iphonesimulator/MyApp.app
   ```

   Or let Diemon build it each run with `app.build.command` and `app.build.output`.

3. **Set the safety list.** Add every button label that spends money, sends something real or deletes data to
   `safety.neverPress`, and list files that hold secrets in `safety.secrets`.

4. **Scaffold a journey.**

   ```bash
   diemon new first-launch
   ```

   Edit `journeys/first-launch.yaml`: write the steps in `intent` and what must be true in `checks`. See
   [Writing journeys](writing-journeys.md).

   Or describe it and let Diemon draft it (one `claude -p` call, no simulator; the file is `status: draft`):

   ```bash
   diemon author "The app opens to its home screen with no error" --id first-launch
   ```

   Not sure what to test yet? `diemon explore --minutes 10` maps the app (`.diemon/app-map.md`) and drafts
   journeys for its main flows.

5. **Run it.**

   ```bash
   diemon run --journey first-launch
   diemon report --open
   ```

If your app needs a backend, start it in `hooks.beforeRun`, reset its data in `hooks.beforeJourney`, and stop it
in `hooks.afterRun`. If journeys need a signed-in user, add a `signIn` macro and use `start: signed-in`; keep the
test account's details in environment variables (`${DIEMON_TEST_EMAIL}`), not in the YAML.

## Troubleshooting

### Node.js is too old

Check with `node --version`. Install a current Node 22 or later from nodejs.org or with your version manager
(`nvm install 22`, `fnm install 22`, `volta install node@22`), open a new terminal, and reinstall Diemon
(`npm i -g diemon`) so it is installed for that Node.

### Xcode or the simulator runtime is missing

- `xcodebuild -version` fails: install Xcode from the App Store, open it once to finish setup, then run
  `sudo xcode-select -s /Applications/Xcode.app` so the command-line tools point at it.
- `xcrun simctl list runtimes` shows no iOS runtime: in Xcode open **Settings > Components** (called
  **Platforms** in older versions) and download an iOS simulator runtime, or run `xcodebuild -downloadPlatform iOS`.
- The device in `simulator.device` doesn't exist for your runtime: pick a name from `xcrun simctl list devicetypes`,
  or remove `simulator.runtime` so any installed runtime can match.

### The `claude` CLI is missing or not logged in

Install Claude Code (`npm i -g @anthropic-ai/claude-code`), run `claude` once and log in. On a machine without a
browser, such as CI, set `ANTHROPIC_API_KEY` instead. `diemon doctor --deep` confirms the agent can actually
make a call.

### A simulator lease is stuck

If a run was interrupted (Ctrl-C, a crash, a closed laptop), its simulator lease can stay held and the next run
waits or reports BLOCKED because no simulator is free. Release stale leases with:

```bash
diemon clean
```

### The app doesn't launch (BLOCKED)

Make sure `appPath` points at a **simulator** build (a path containing `iphonesimulator`), not a device build or
an `.ipa`, and that `bundleId` matches the app's `CFBundleIdentifier`. If you use `app.build`, run the
`command` yourself once and check that `output` exists afterwards.

### A journey is INCONCLUSIVE

The agent stopped before it reached a required check, usually because a step was ambiguous or the screen
didn't look the way the intent described. Open the report: the last screenshots and `audit.jsonl` show where it
got stuck. Name exact labels in the steps, split long journeys in two, or raise `agent.maxTurns` if it was
simply out of turns.

### A hook failed (BLOCKED)

Run the hook command by hand from the folder that holds `diemon.config.yaml`. Hooks are ordinary shell
commands; they need to exit 0.
