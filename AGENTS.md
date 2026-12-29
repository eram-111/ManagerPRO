# Working in this repository

Read README.md, the relevant portion of PLAN.md and the shared contract. Respect the owners' confirmed choices. Keep suggestions marked pending until accepted. Match the brief's anonymous, fictional-data rules. No real records, provider keys, generated secrets, local databases or open-source licence. Do not publish, send mail or contact contractors on the team's behalf.

## Claim one task on a shared remote

Use a separate clone or worktree per agent. Preserve the contributor's Git identity. Never substitute a shared author or placeholder email. For privacy, use the contributor's own GitHub handle and GitHub-provided noreply address as described in README.md. Use a role or alias in handoffs. Only run remote operations when authorized.

1. Fetch with `git fetch origin --prune`. Read [TASKS.md](TASKS.md), `handoffs/<ID>.md` on origin/main and any `origin/work/<ID>` branch. A missing main-branch handoff does not mean a task is free.
2. For an open task, create `git switch -c work/M1 --no-track origin/main`, substituting your ID. Copy [the template](handoffs/TEMPLATE.md) to `handoffs/M1.md`. Record owner alias, status, exact files and next step. Commit just the claim locally.
3. Push the distinct claim with `git push -u origin work/M1` before starting implementation. Two independent claims will diverge. If rejected, fetch and read the other claim. Never force-push over another agent. Without a remote, coordinate ownership directly with your teammate.
4. Work only in the claimed files and matching tests. Agree on any shared file changes with the integration owner. Keep one folder per subsystem, plain names and small commits. Avoid unrelated formatting and new frameworks.
5. Commit the code, run relevant checks below and put the code commit ID, test outcomes, blockers and a concrete next action in your handoff. Push the handoff on the same branch. Use `in progress`, `blocked`, `ready for review` or `done`. Mark done after integration is verified. Merge through review.

## Continue from another PC

Fetch first. For an agreed handoff use `git switch --track origin/work/M1` on a fresh clone. Read the latest task file on that branch and inspect the code commit before changing anything. If already merged, start from updated main. Update the owner and status. Never assume a local change is visible on another PC. A blocked handoff should name the exact missing input.

## Checks from the repo root

- `python3 demo/check.py` for the judging sample.
- `python3 -m unittest server.test_starter -v` for the API and generated data. Run new module tests as well.
- `cd mobile` then `npm run typecheck` for the client. Exercise affected flows and record actual device or browser coverage.
- Review `git diff --check`, `git status --short` and staged files before every handoff. Avoid committing unrelated edits. Treat generated JSON and Excel as outputs. Change the generator and rebuild them together.

The submission repo and video must freeze by noon ET on December 30, 2026. Keep later development in a separate workspace away from the submitted repository.
