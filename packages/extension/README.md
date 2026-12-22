# AIDLC Native

**Drive Claude through the six stages of the AI-Native SDLC Playbook — Plan → Design → Build → Test → Deploy → Maintain — from VS Code or the terminal, and see every step, artifact and token on the way.**

[![License: MIT](https://img.shields.io/badge/license-MIT-97ca00)](https://github.com/delete101020/ai-native-sdlc/blob/main/LICENSE)
[![npm CLI](https://img.shields.io/npm/v/@delete101020/aidlc?label=CLI)](https://www.npmjs.com/package/@delete101020/aidlc)

> **A fork.** AIDLC Native is built from
> [`delete101020/ai-native-sdlc`](https://github.com/delete101020/ai-native-sdlc), a fork of
> [`aidlc-io/aidlc`](https://github.com/aidlc-io/aidlc) by hueanmy (`hueanmy.aidlc`). It is not
> affiliated with or endorsed by the upstream author. Its commands and settings live under
> `aidlcNative.*`, so the two extensions can be installed side by side.

You declare agents, skills and pipelines once in `.aidlc/workspace.yaml`. Each piece of work is an
**epic** that owns its pipeline: Claude runs a step, writes the step's artifact, and the pipeline
waits at the review gates you set. The extension and the [`aidlc` CLI](https://www.npmjs.com/package/@delete101020/aidlc)
read and write the same files, so you can start an epic in one and finish it in the other.

## The six stages

The **AI-Native SDLC** workflow follows the
[AI-Native SDLC Playbook](https://claude.com/blog/the-ai-native-sdlc-playbook). Each stage is run by
its own agent and leaves a file under `docs/epics/<epic>/artifacts/`:

| # | Stage | Phase | Agent | Artifact |
|---|---|---|---|---|
| 1 | Plan | `intent` | Originator | `intent.md` — the problem, who it hurts, what done means |
| 2 | Design | `spec` | Product Owner | `spec.md` — requirements and design in one document |
| 3 | Build | `build-plan` → `implement` | Engineer | `plan.md`, then the code and `implement.md` |
| 4 | Test | `verify` | Verifier | `verify.md` — an independent verdict against the spec |
| 5 | Deploy | `review` | Reviewer | `review.md` — the diff checked against policy |
| 6 | Maintain | `maintain` | Operator | `incident.md` — a production signal, diagnosed |

Verify and review are run by fresh-context agents, not by the session that wrote the code. Stage 6
closes the loop: a production signal becomes an incident epic, and the fix it needs opens as a new
epic at stage 1 with its `intent.md` already written.

Not every change needs all six. **Start Epic** reads a one-line brief and picks a recipe, which you
can override:

| Recipe | Steps | For |
|---|---|---|
| `native-full` | intent → spec → build-plan → implement → verify → review | New behaviour |
| `native-fix` | intent → build-plan → implement → verify → review | Bugs, refactors, tech debt |
| `native-lite` | intent → build-plan → implement → review | Small changes with a precedent in the code |
| `native-quick` | intent → build-plan → implement → verify | Small, well-understood changes |
| `native-align` | intent → spec | Agreeing on scope before any code |
| `native-hotfix` | build-plan → implement → review | Production is down and the cause is known |

Every recipe gates its steps. Before you can approve `intent`, `spec` or
`build-plan`, the Definition of Ready check `dor.mjs` reads the artifact and
rejects placeholders and TBD/TODO, empty sections, open questions with no
owner, missing or vague acceptance criteria, plan files that don't exist,
proofs with no method, and spec criteria the plan never covers. `verify` and
`review` must end in `Verdict: pass`; `verdict.mjs` rejects `fail`, `hold` or
no verdict. A step whose check rejects it cannot be approved. A workspace set
up before 4.0.60 gets the gates by running `aidlc preset apply ai-native` again.

## Getting started

1. Make sure the [Claude Code](https://claude.com/claude-code) CLI is installed and signed in
   (`claude --version`).
2. Open a project folder and click the **AIDLC** icon in the activity bar.
3. Apply the **AI-Native SDLC** workflow from the sidebar's workflow list, or run
   `aidlc preset apply ai-native` in a terminal. This writes the six agents, their skills, the
   `ai-native-full` pipeline and the `native-*` recipes into `.aidlc/workspace.yaml`.
4. **Start Epic**, describe the work in a line, and accept or change the suggested recipe.
5. Work each step: run its slash command in Claude (for example `/ai-native-full-intent EPIC-1`),
   read the artifact, then **Approve**, **Reject** with feedback, or **Rerun**. Or use
   **Run to completion** to execute the remaining steps back to back, pausing at the gates you keep.

The same epic from a terminal:

```sh
npm install -g @delete101020/aidlc
aidlc preset apply ai-native
aidlc epic start EPIC-1 --brief "fix the login redirect loop"   # → recipe native-fix
aidlc run exec EPIC-1                                            # runs steps, stops at review gates
```

Every release's changes are on the **Changelog** tab.

Just exploring? **AIDLC Native: Load Demo Project** drops a finished example (the classic workflow and
six sample epics) into the open folder.

## Features

- **Epics that own their pipeline** — an epic's assembled pipeline lives in
  `docs/epics/<id>/pipeline.yaml`, its depth (`strict_mode`) in its own `state.json`, and its step list
  and gates stay editable while it runs.
- **Review gates** — `human_review` pauses for you; `auto_review` runs a validator headlessly.
  **Reject** either keeps the work on this step (then **Rerun**) or sends it back to an earlier step with
  your reason as that step's feedback, resetting the steps in between — see [ONBOARDING.md §7](https://github.com/delete101020/ai-native-sdlc/blob/main/ONBOARDING.md#7-working-a-step--and-sending-work-back).
- **Run to completion** — one button, the same engine as `aidlc run exec`. Cancelling takes effect at
  the next step boundary, so a half-written artifact never passes a gate. Steps cleared by its
  auto-approve are marked as such, so you can tell them from a person's approval. Progress reads
  `loop 5 · step 4/7 · cr-review · rev 3 (rejected 2×)`: steps started, which step of how many, and on a
  rerun its revision. A status bar item follows the run — close the notification and reopen it from
  there, open the log, or stop. `aidlcNative.autopilot.progressLocation: statusBar` skips the notification.
  On a pipeline without `autopilot: true` it asks first — **Make it autopilot** sets the flag in the
  epic's `pipeline.yaml` so its agents know nobody is watching, **Run anyway** goes on without it.
- **Autopilot** — once a person has approved intent and build-plan, a run carries on to review
  unattended (`autopilot: true` on a pipeline, the `native-autopilot` recipe, or the Builder's loop
  settings). The reviewer's findings become the next revision's feedback (`on_reject.send_back_to`,
  `max_send_backs`), long steps run in `batches`, and each step can have `timeout_minutes`. It refuses
  to start on `main` or a dirty tree, stops cleanly before a step that needs a person, and a run cut
  short — out of usage, timed out, **Stop now** — picks up from the code it left behind.
- **Pick the model and the runner** — list `models` on an agent and choose one per step on the epic card.
  An entry may name its runner, as in `[sonnet, "copilot:mai-code-2", "codex:gpt-5-codex"]`, so one picker
  offers Claude and another provider side by side; a pick on another provider runs that step headless.
- **Switch a step off** — a step with `enabled: false` is skipped (shown as *SKIPPED*) and what depends
  on it moves on without it; `aidlc epic step disable|enable <epic> <step>` does it on a running epic.
- **Start Epic inputs** — a field per capability, or the whole `inputs.json` as free JSON for values no
  single field holds, such as `{"legacy_source": {"kind": "none"}}`. Switching views keeps what you typed.
- **Follow-up epics** — **New follow-up epic** parks work found mid-epic as `<parent>-F<n>`, and one
  follow-up can follow several epics (**Also follows**); its agents read each parent's `intent.md` and
  `spec.md` first. A step's `followups.json` opens a batch of them at once.
- **An Epics panel that scales** — search by ID or name, a flat or grouped view, tags and filters
  (tags fold to two rows, **+N more** shows the rest), **Go to Epic** (`Ctrl+Alt+E`), an active epic that follows your git branch, and **My epics**, which
  says which agent just stopped and is waiting on you.
- **Saved Epics views** — save the current filters, search and sort under a name (`epic_views` in
  `.aidlc/user.yaml`); each view is a chip above the filters and its own section in the sidebar.
  Filter by last activity too: today, 7 or 30 days.
- **Epic ids your way** — `epic_id_prefix` files epics under your initials and a date, or set it to `false`
  in `.aidlc/user.yaml` to decline one and stop the sidebar warning. `epic_id_label` in `workspace.yaml`
  replaces the `EPIC` word, as in `TASK-001`.
- **An epic folder of your choice** — set `state.root` in `workspace.yaml`, and the bundled personas, skills
  and built-in `produces` gates follow it. `{epic_root}` names it in `produces` and `requires` paths.
- **Incident loop** — **Report a Signal** turns a production signal into an incident epic;
  `aidlc maintain --signal` does the same from a webhook or a cron job.
- **Artifact review in the browser** — open any artifact in the bundled
  [annotron](https://www.npmjs.com/package/annotron), point and click your feedback, and Claude applies it
  back to the Markdown with an attributed revision history.
- **Epic memory** — a short per-epic digest of decisions and constraints that any agent can load cheaply.
- **Code graph for Claude** — an [ast-graph](https://github.com/emtyty/ast-graph) (default) or
  [CodeGraph](https://github.com/colbymchenry/codegraph) MCP server, registered for the project so Claude
  answers structural questions without grepping. CodeGraph suits large repos;
  when an update brings a new CodeGraph engine, the project's index is rebuilt once in the background.
- **AIDLC Monitor** — token usage and cost, session insights from Claude Code transcripts, and live agent
  sessions through [agents-observe](https://github.com/simple10/agents-observe). Its **Efficiency
  Suggestions** flag workflow habits (`runaway-agent-turns`, `mega-session`, `repeated-prompts`,
  `instruction-bloat`, `premium-model-routine`, `cache-churn`) and epic trouble spots
  (`phase-cost-outlier`, `phase-rework`, `unverified-epics`, `phase-compaction`), each with why it
  matters and how to improve.
- **One window, one Claude account** — pin a Claude config dir per workspace
  (`aidlcNative.claude.configDir`) or switch with **AIDLC Native: Switch Claude Account**. The status
  bar shows how much of each plan window is used (`5h 2% · 1w 38% · Fable 61%`), the way `/usage` does.
- **One environment for every `claude`** — `environment` in `workspace.yaml` (and per-agent `env`) is
  passed to each `claude` AIDLC starts: pipeline steps and the **Ask AIDLC** panel. Use it for Claude Code
  flags such as `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1"`, which Claude Code ignores in a project's
  `.claude/settings.json`.
- **Workspace Builder** — a visual editor for agents, skills, pipelines and recipes.
- **Requirements import** — pull requirements from Jira, GitHub Issues, Linear, Redmine or a file into
  `requirements.md` (Builder → Analyze, or `aidlc analyze`).

The extension also ships the upstream workflows: the classic **AIDLC SDLC** pipeline
(Plan → (Design ∥ Test Plan) → Implement ∥ Generate Test Cases → Execute Test), **Spec Kit**, and the single-agent
`code-review` and `release-notes` presets.

## Network and privacy

AIDLC Native sends no telemetry of its own. Two things reach the network:

- **Claude** — every agent run shells out to your installed `claude` CLI, under your account.
- **The code-graph binary** — on first use the extension downloads the ast-graph or CodeGraph release
  for your platform from GitHub, checks it against a pinned SHA-256, and keeps it in the extension's
  storage. CodeGraph's own telemetry stays off unless you enable
  `aidlcNative.astGraph.codegraphTelemetry`. Set `aidlcNative.astGraph.enabled` to `false` to skip the
  download altogether.

## Commands

Everything is in the Command Palette under **AIDLC Native**. The ones you will use most:

| Command | What it does |
|---|---|
| `AIDLC Native: Start Epic` | Describe the work, pick a recipe, get a pipeline |
| `AIDLC Native: Open Epics List` | Every epic, its steps, artifacts and gates |
| `AIDLC Native: Report a Signal (open incident epic)` | Stage 6: turn a production signal into an incident epic |
| `AIDLC Native: Load Template` | Apply a workflow such as AI-Native SDLC |
| `AIDLC Native: Open Workspace Builder` | Edit agents, skills, pipelines and recipes |
| `AIDLC Native: Open Claude CLI Terminal` | A terminal with `claude` already running |
| `AIDLC Native: Open AIDLC Monitor (Token Usage + Insights + Agents)` | Tokens, cost and live sessions |
| `AIDLC Native: Analyze Requirements → Create Tasks` | Import requirements from a tracker or a file |
| `AIDLC Native: Switch Claude Account` | Choose which Claude config dir this window uses |
| `AIDLC Native: Load Demo Project (full pipeline + 6 epics)` | A worked example to explore |

## Requirements

- VS Code 1.85+, or an editor that installs from Open VSX (Antigravity, Cursor, VSCodium, Windsurf)
- The [Claude Code](https://claude.com/claude-code) CLI on `PATH`, signed in
- A folder open (single-file mode is not supported)
- For the CLI: Node.js 20+

Upgrading from a build before 4.0? Settings under `aidlc.*` are copied to `aidlcNative.*` the first time
the extension starts. Keybindings are yours to update: change `aidlc.` to `aidlcNative.` in
`keybindings.json`.

## Credit

Built on [`aidlc-io/aidlc`](https://github.com/aidlc-io/aidlc) by
[hueanmy](https://github.com/hueanmy). If it saves you time,
[sponsor the original author](https://github.com/sponsors/hueanmy) ❤️.

## License

MIT — the original copyright line is kept; this fork's changes are added under
the same terms.
