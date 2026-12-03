## What and why

<!-- What does this change, and what problem does it solve? Link the issue if there is one. -->

## How it was tested

- [ ] `npm run typecheck`
- [ ] `npm test` (hermetic: no simulator, no model calls)
- [ ] `npm run build`
- [ ] `npm run schemas` if a zod schema changed (the committed `schemas/` must match)
- [ ] Tried end to end on a Mac (say which command and journey), or not needed

## Checklist

- [ ] Verdicts still come from code-evaluated checks; nothing lets the model decide PASS or FAIL
- [ ] The agent gets no new tool that reaches the shell, files or network; `neverPress` and redaction still apply
- [ ] Docs updated (README, docs/, DESIGN.md decisions) and a CHANGELOG entry under "Unreleased"
- [ ] No secrets, private app names or real user data in code, fixtures or screenshots
