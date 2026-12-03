# Writing journeys

A journey is a YAML file in `journeys/` with two halves:

- **`intent`**: the steps, in plain language, that the agent follows.
- **`checks`**: what must be true, evaluated by code.

The agent is good at getting through an app. It is not the judge. Write the intent so the agent reaches the
right screens at the right moments, and write the checks so they would catch a real bug.

```yaml
id: settings-about
title: Settings shows the device's About page
status: active
start: fresh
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

Start a new one with `diemon new <id>`, or let Diemon draft it from a sentence:

```bash
diemon author "From Settings, open General > About and see the iOS version" --id settings-about
```

`diemon author` writes `journeys/<id>.yaml` with `status: draft` and `# Review:` comments for anything it had to
guess (usually exact labels). Read it, run it with `diemon run --journey <id>`, and set `status: active` once it
passes for the right reason. `diemon explore` drafts journeys from a live look at the app, and `diemon sync`
proposes edits (`journeys/<id>.proposed.yaml`) when your code changes a label or a step.

Every journey file starts with `# yaml-language-server: $schema=https://unpkg.com/diemon/schemas/journey.schema.json`,
so editors with YAML support autocomplete the keys and flag mistakes as you type.

## The fields

| Key | Values | Notes |
|---|---|---|
| `id` | lowercase letters, digits, `-` | Matches the file name. Used by `diemon run --journey`. |
| `title` | one line | What a person would call this flow. |
| `status` | `draft`, `active`, `quarantined` | `draft` while you write it, `active` when it's trusted, `quarantined` while a known problem is being fixed. |
| `start` | `fresh`, `signed-in` | `signed-in` replays the config's `signIn` macro first, without a model. |
| `tags` | list | `diemon run --tag smoke` runs every journey tagged `smoke`. |
| `intent` | numbered steps | See below. |
| `checks` | list | `id`, `required`, `description`, `expect`. |

## Writing intent the agent follows

The agent reads the intent once and works through it with the toolkit: `snapshot`, `tap`/`press`, `type`,
`scroll`, `swipe`, `back`, `screenshot`, `check`, plus `note_finding` and `note_ux` to report things it noticed
on the way. Good intents read like instructions to a careful new tester.

**Number the steps, one screen per step.** Each step should end on a screen you can describe.

**Use the exact labels on screen, in quotes.** `Tap "Continue"` beats `go to the next page`. The agent matches
what it sees in the UI snapshot; quoted labels remove the guessing.

**Say when to take a snapshot, and name the checks to call there.** An `element` check is evaluated against the
snapshot the agent took when it called `check`, so put the check right after the snapshot of the screen it is
about: `Take a snapshot; check cart-total.`

**Say how to get past things that vary.** Permission prompts, onboarding tips, a list that needs scrolling:
`If a notifications prompt appears, tap "Don't Allow".` `Scroll down until you see "Privacy".`

**End with `STOP.`** Without it, a helpful agent keeps exploring and burns turns.

**Keep it short.** Three to eight steps. A long flow is usually two journeys; split it and use a hook or
`start: signed-in` to begin the second one in the right state.

| Weak | Better |
|---|---|
| `Log in and check the home screen works.` | Set `start: signed-in`, then: `1. Take a snapshot; check home-tab.` |
| `Go to settings.` | `Tap the "Profile" tab, then tap "Settings". Take a snapshot.` |
| `Add something to the cart.` | `Tap the first item in the "Popular" list. Tap "Add to cart". Take a snapshot; check cart-badge.` |
| `Make sure everything looks right.` | Name the specific checks to call, and write one check per fact. |

Don't put secrets in the intent. If the agent has to type a value, prefer the `signIn` macro (which reads
`${VAR}` from the environment) or test data your `beforeJourney` hook creates.

## Writing checks that can fail

A check is only useful if it would fail when the feature breaks. Before you trust one, ask: *if this flow were
broken, would this check notice?*

### Pick the strongest kind you can

1. **`command`**: the strongest. Ask your test database or backend directly whether the thing happened.
2. **`log`**: the backend received the right request and answered with the right status.
3. **`element`**: the screen shows the right thing.
4. **`judged`**: a model looks at the screenshot. Use it only for what code can't see (layout, formatting,
   "does this look like an error state"), and usually as `required: false`.

A checkout journey might use all three of the first kinds: the confirmation screen shows (`element`), the API
logged `POST /v1/orders 201` (`log`), and the order row exists (`command`).

### Element checks

Match on what makes the screen unique, not on what is always there.

| Weak | Why | Better |
|---|---|---|
| `{ element: { role: Button }, state: present }` | There is always a button. | `{ element: { label: "Place order", enabled: true }, state: present }` |
| `{ element: { text: "Total" }, state: present }` | The label is there even when the total is wrong. | `{ element: { labelPattern: "^Total \\$24\\.50$" }, state: present }` |
| `{ element: { text: "Home" }, state: present }` | "Home" may be on the tab bar of every screen. | `{ element: { label: "Home", role: Button, selected: true }, state: present }` |
| `{ element: { text: "Saved" }, state: present }` after a save | Proves the toast, not the save. | Add a `command` or `log` check that the data was stored. |

Use `state: absent` to prove something went away: an error banner after a retry, an item after you deleted it,
the sign-in button after signing in.

Prefer `identifier` (the accessibility identifier) when your app sets one: it doesn't change with copy edits or
translations. `labelPattern` is a regular expression; anchor it (`^…$`) so it can't match a longer, wrong label.

### Log checks

```yaml
expect: { log: { source: api, pattern: "POST /v1/orders 201", minCount: 1 } }
```

`source` names a file under `logs:` in the config. Only lines written during this journey are searched, so an
earlier journey's request can't make this one pass. Include the status code in the pattern: `POST /v1/orders`
alone passes when the server answered 500.

### Command checks

```yaml
expect: { command: { run: "./scripts/assert-order-exists.sh", timeoutSeconds: 30 } }
```

Exit 0 passes, anything else fails. Diemon runs the command on your machine; the agent can't. Make the script
specific (look for the order from *this* journey, for example the newest one for the test user), and print why
it failed so the report explains itself.

### Judged checks

```yaml
expect: { judged: { question: "Is the price formatted as currency?" } }
```

Ask one yes/no question about one screenshot. Avoid "does the screen look good?": it almost always passes. The
report marks these results as *judged*, with the model's reason.

### Required or not

`required: true` checks decide the verdict. `required: false` checks are reported but never fail the journey;
use them for nice-to-haves and for new checks you are still tuning.

## Reading the verdict

| Verdict | What happened | What to do |
|---|---|---|
| PASS | Every required check passed. | Nothing. |
| FAIL | A required check failed. | Look at the snapshot or screenshot behind the check, and the bug draft in `bugs/`. |
| INCONCLUSIVE | A required check was never reached, or the agent stopped early. | The intent likely didn't match the app. Check the last screenshots and `audit.jsonl`, then tighten the steps. |
| BLOCKED | Setup failed: no simulator, the app didn't launch, or a hook failed. | Fix the setup; see [Getting started](getting-started.md#troubleshooting). |

## Before you mark a journey `active`

- [ ] Run it three times. Same verdict each time?
- [ ] Break it on purpose (comment out a line, point at a wrong label, stop the backend). Does it FAIL?
- [ ] Every required check is about *this* journey's outcome, not something always on screen.
- [ ] No secrets in the YAML; anything that spends money or deletes data is in `safety.neverPress`.
- [ ] The intent ends with `STOP.`
