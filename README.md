# AIDLC Native

**Run Claude Code through the AI-Native SDLC Playbook: intent → spec → plan → build → verify → review. Between steps sits a gate that a person or a check has to pass, and a production signal loops back into a new epic. You can see what Claude is building, control every step and track every token.**

[![License: MIT](https://img.shields.io/badge/license-MIT-97ca00)](LICENSE)
[![CI](https://github.com/delete101020/ai-native-sdlc/actions/workflows/ci.yml/badge.svg)](https://github.com/delete101020/ai-native-sdlc/actions/workflows/ci.yml)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/delete101020.aidlc-native?label=Marketplace)](https://marketplace.visualstudio.com/items?itemName=delete101020.aidlc-native)
[![Open VSX](https://img.shields.io/open-vsx/v/delete101020/aidlc-native?label=Open%20VSX)](https://open-vsx.org/extension/delete101020/aidlc-native)
[![npm](https://img.shields.io/npm/v/@delete101020/aidlc?label=npm)](https://www.npmjs.com/package/@delete101020/aidlc)

> **This is a fork.** Upstream is [`aidlc-io/aidlc`](https://github.com/aidlc-io/aidlc)
> by [hueanmy](https://github.com/hueanmy), published on the Marketplace as
> `hueanmy.aidlc`. This fork ships separately as **AIDLC Native** (extension
> `delete101020.aidlc-native`, CLI `@delete101020/aidlc`) and is not affiliated
> with or endorsed by the upstream author. What it adds on top of upstream is the
> **AI-Native SDLC Playbook** workflow. The design record is in
> [`docs/design/`](docs/design/AI_NATIVE_SDLC_ALIGNMENT.md).
>
> **Not to be confused with AWS's AI-DLC.** AWS uses "AI-DLC" (AI-Driven
> Development Life Cycle) for its own methodology and workflow rules. AIDLC
> Native is unrelated: it is a VS Code extension and CLI that run Claude Code
> through gated stages, and it shares only the acronym.

![AIDLC Native demo](packages/extension/media/demo.gif)

## What it does

You describe a piece of work. AIDLC Native turns it into an **epic** and runs
Claude through it one stage at a time. Each stage writes one artifact into
`docs/epics/<EPIC-ID>/artifacts/` and then stops:

| Stage | Artifact | What it pins down |
|---|---|---|
| `intent` | `intent.md` | The problem, who it hurts, and what done looks like |
| `spec` | `spec.md` | Testable requirements and acceptance criteria with ids |
| `build-plan` | `plan.md` | Real files, order, risks, and a proof for every criterion |
| `implement` | branch + `implement.md` | The change, with the proofs run |
| `verify` | `verify.md` | A per-criterion verdict, written in a fresh context |
| `review` | `review.md` | The diff checked against your policy |
| `maintain` | `incident.md` | A production signal, diagnosed into the next epic |

- **Gates do real checking.** Before anyone can approve `intent`, `spec` or `plan`, a
  Definition of Ready check reads it. The check rejects placeholders, empty
  sections, vague acceptance criteria, files that don't exist, and criteria with
  no proof. `verify` and `review` must end in a pass verdict. Neither kind of
  step can be approved once its check rejects it.
- **Independent judgment.** `verify` and `review` run in a fresh context, so the
  session that judges the work is not the one that wrote it.
- **Right-sized.** Recipes such as `native-fix`, `native-full`, `native-quick`
  and `native-hotfix` decide which stages an epic runs. A one-line brief can
  pick the recipe for you.
- **Autopilot when you want it.** Once a person approves the intent and the
  plan, `native-autopilot` carries on to review unattended. A rejection goes
  back to `implement` with the findings, and the number of round trips has a cap.
- **One engine, two surfaces.** The VS Code extension and the `aidlc` CLI read
  and write the same files, so you can start an epic in one and finish it in the
  other. The built-in monitor shows token usage and cost for every step.

The upstream `aidlc-workflow` (PRD → design → test plan → …) and GitHub Spec Kit
pipelines ship alongside it. Both come with selectable compliance standards
(`none` · `agile-lite` · `hybrid` · `iso-ieee`) and a traceability validator.

## Quick start

You need Node.js 20+ and the [Claude Code](https://claude.com/claude-code) CLI,
logged in.

```sh
npm install -g @delete101020/aidlc       # the command is `aidlc`

cd my-project
aidlc init                               # scaffolds .aidlc/workspace.yaml
aidlc preset apply ai-native             # agents, skills, pipeline, native-* recipes
aidlc globals install ai-native-pipeline # installs the skills the preset points at
aidlc doctor                             # checks claude, skills, run state

aidlc epic start EPIC-1 --brief "fix the login redirect loop"   # the brief picks a recipe
aidlc run exec EPIC-1                    # Claude works until the next gate (exit 2 = your turn)
aidlc run approve EPIC-1                 # or: aidlc run reject EPIC-1 --reason "…"
aidlc run exec EPIC-1                    # on to the next gate
```

If you'd rather click than type, install the extension (search **AIDLC Native**
in the Extensions view, or `code --install-extension delete101020.aidlc-native`)
and use **Start Epic** in the AIDLC sidebar.

To follow a run as it happens, use `aidlc watch` (a live table), `aidlc tail` (state
transitions) or `aidlc dashboard` (a browser UI on `http://127.0.0.1:8787`).

**Next:** [`ONBOARDING.md`](ONBOARDING.md) covers prerequisites, the approval-gate
hook, every recipe, and how to send work back when a step gets it wrong.
[`PIPELINE_CONFIG.md`](PIPELINE_CONFIG.md) covers gates and step options.
[`docs/WHATS_NEW.md`](docs/WHATS_NEW.md) has the release highlights.

## Limits

- **Claude Code is the default harness.** Codex and GitHub Copilot CLI runners
  exist. Copilot has been run end to end. Codex has not been run live yet.
- **It spends tokens.** A `native-full` epic runs six agent sessions. The monitor
  shows cost per step, and recipes such as `native-quick` exist to keep small work small.
- **Gates check form, not truth.** The Definition of Ready check catches a plan
  that names missing files or skips a criterion. Whether the plan is any good is
  still for a person to judge.

## Review artifacts, keep the memory

Open any epic artifact in a **browser annotation editor** ([annotron](https://www.npmjs.com/package/annotron), vendored — no separate install), point-and-click your feedback, and let Claude apply it **back to the Markdown** (the canonical source) and re-render — with a full **revision history**: who changed what, and a per-revision selector to reopen any past version. Each epic also keeps a compact **memory** (`epic-memory.json`: decisions, constraints, reflections) so picking it back up later — with any agent — costs far fewer tokens. Markdown → HTML uses a zero-dependency Node renderer (no Python). Works in the VS Code extension, and from the terminal via `aidlc globals install` (installs the `/annotate-artifact` and `/epic-context` skills + tools under `~/.claude`).

The mirror image runs at the **start** of a phase: a **discovery gate**. When the **Plan** phase (or **Design**) has open questions before it can write a good artifact — scope, target users, which approach, where a boundary sits — it doesn't ask them one-at-a-time in chat or silently guess. The `discovery-gate` skill turns them into a point-and-click **questionnaire** (each question with options, an "Other / notes" blank, and a pre-ticked "Decide for me" default), opens it in annotron the same way, and resumes the phase from your confirmed choices — which land in the PRD's `## Discovery decisions` section. It's a **gate, not a phase** (the questionnaire is a throwaway working doc, never a pipeline artifact), and it only fires when there are ≥ 3 open questions or a single high-impact one — a small, clear epic writes the PRD directly.

## Packages

| Package | Path | Purpose |
|---|---|---|
| [`aidlc-native`](packages/extension/) (extension) | `packages/extension/` | VS Code extension. Builder UI for `workspace.yaml`, sidebar for active runs, run-state commands, and the **AIDLC Monitor** (token usage + session insights + live agent observability). Published as `delete101020.aidlc-native` (see [Install this build](#install-this-build)). |
| [`@aidlc/core`](packages/core/) | `packages/core/` | Pure-TypeScript engine: Zod schema, workspace loader, runner registry (`DefaultRunner` shells out to `claude`), pipeline state machine. **No `import 'vscode'`** — runs identically in CLI / tests / cloud. |
| [`aidlc`](packages/cli/) (CLI) | `packages/cli/` | Standalone terminal CLI. Manages `workspace.yaml`, drives runs end-to-end via Claude, no VS Code required. See [packages/cli/README.md](packages/cli/README.md). |

This is a **monorepo** managed with [pnpm workspaces](https://pnpm.io/workspaces).

## Repo dev

```sh
pnpm install                            # installs all packages + creates symlinks
pnpm build                              # tsc -r in every package
pnpm test                               # @aidlc/core unit tests
pnpm package:extension                  # build .vsix for the extension
```

## CLI reference (summary)

The full reference lives in [packages/cli/README.md](packages/cli/README.md).

### Workspace bootstrap
```
aidlc init                    # scaffold .aidlc/workspace.yaml + skills/ + runs/
aidlc validate                # parse + Zod-validate workspace.yaml
aidlc doctor                  # workspace + claude binary + auth + env health checks
aidlc list [--json]           # print agents, skills, pipelines
aidlc guide                   # static getting-started reference (no LLM)
aidlc ask "<question>"        # ask Claude about aidlc — setup, concepts, commands
```

### Dynamic config (mirrors the VS Code Builder)
```
aidlc skill    add | list | show | remove           # 5 built-in templates
aidlc agent    add | list | show | remove
aidlc pipeline add | list | show | remove
aidlc preset   apply | save | list                  # built-ins: code-review, release-notes, sdlc
```

### Epic inspection (mirrors the extension's epics panel)
```
aidlc epic list [--status pending|in_progress|done|failed] [--json]
aidlc epic status <id>        # phase-by-phase view of one epic
aidlc epic start <id> --brief "…" [--llm]   # classify the task → recipe → assembled pipeline
```

### Recipes (task-type pipeline assembly)
```
aidlc recipe init                     # back-fill built-in recipes into older workspaces
aidlc pipeline recipes                # list recipes (bugfix, small-feature, refactor, …)
aidlc pipeline classify "<brief>"     # which recipe fits this task
aidlc pipeline generate               # assemble a pipeline from a recipe into workspace.yaml
```

### Monitoring & observability
```
aidlc monitor                 # agents-observe plugin status + pin stable data dir
aidlc monitor --start         # launch the observe server (offers plugin auto-install; Docker or local runtime)
aidlc monitor --open          # open the dashboard in the browser
```

### Workflow globals (built-in agents + skills under ~/.claude/)
```
aidlc globals status [--json]      # which built-in workflows are installed globally
aidlc globals install [ids...]     # install (default: the standard workflows)
aidlc globals uninstall [ids...]   # remove AIDLC-marked global files (run before removing the extension)
```

### Run lifecycle (sequential, mirrors the upstream PipelineRunner)
```
aidlc run start <pipeline> [--id …] [--context epic=ABC-123]
aidlc run mark-done <runId>      # validate produces, advance or await review
aidlc run approve  <runId> [--comment …]
aidlc run reject   <runId> --reason … [--to <step>]   # --to: send the work back to an earlier step
aidlc run rerun    <runId> [--feedback …]
aidlc run request-update <runId> <step> [--feedback …]   # reopen an approved step for changes
aidlc run delete   <runId> [--force]
aidlc run open     <runId> [--path]
aidlc run exec     <runId> [--until …] [--auto-approve] [--require-complete] [--skill <id>] [--json] [--dry-run]
aidlc run verify   <runId> [--json]              # re-check recorded artifacts still exist (drift check)
aidlc run report   <runId> [--format md|json] [--output <file>]
```

`mark-done` validates a step's `produces` (the files exist) and its
`produces_contains` (every listed marker appears in at least one of them —
the only way to require a *section* of an artifact, such as a Mermaid
diagram, rather than just the file). `run verify` re-checks both later.
See [PIPELINE_CONFIG.md](PIPELINE_CONFIG.md#produces_contains--gating-on-what-is-in-the-artifact).

`run exec` runs `auto_review` validators headlessly and exit-codes for CI:
`0` completed, `2` paused on a gate, `1` error (`--require-complete` ⇒ any
non-completed is `1`). See [packages/cli/AUTOMATION.md](packages/cli/AUTOMATION.md) for the
full headless guide + a GitHub Action recipe.

### Step control (jump to any step, any order — bypasses sequential gate)
```
aidlc step start  <runId> <step>          # → awaiting_work, moves pointer
aidlc step done   <runId> <step> [--reason …]
aidlc step skip   <runId> <step>
aidlc step reset  <runId> <step>          # → pending
aidlc step set    <runId> <step> <status> # raw any StepStatus
aidlc step jump   <runId> <step>          # auto-approve earlier pending steps
```

### Live observation
```
aidlc watch [runId]           # cli-table3 view, redraws on any state change
aidlc tail  [runId] [--json]  # streams transitions as one-line events (or NDJSON)
aidlc dashboard [--port …] [--host …]   # browser UI with action buttons
```

### Agent execution (one-shot, no run state)
```
aidlc agent run <agentId> [--message …] [--context epic=ABC-123] [--dry-run]
```

`<step>` accepts a 0-based index or an agent id. Pass `-w <path>` (or
`AIDLC_WORKSPACE=<path>`) to point at a workspace other than `cwd`.

## Architecture

```
                          ┌────────────────────┐
                          │  workspace.yaml    │  ← single source of truth
                          │  (Zod validated)   │
                          └──────────┬─────────┘
                                     │
                  ┌──────────────────┼──────────────────┐
                  │                  │                  │
            ┌─────▼─────┐      ┌─────▼─────┐      ┌─────▼─────┐
            │  CLI      │      │ Extension │      │  Future   │
            │  (Node)   │      │  (VS Code)│      │  cloud    │
            └─────┬─────┘      └─────┬─────┘      └───────────┘
                  │                  │
                  └────────┬─────────┘
                           │
                    ┌──────▼──────┐
                    │ @aidlc/core │  ← shared engine
                    │   (no UI)   │
                    └──────┬──────┘
                           │
                    ┌──────▼──────┐
                    │ DefaultRunner│ → spawns `claude --print --append-system-prompt …`
                    └─────────────┘
                           │
                    ┌──────▼──────┐
                    │.aidlc/runs/ │  ← state, watched by both UIs (live sync)
                    │  *.json     │
                    └─────────────┘
```

Both surfaces read and write the same files; the OS handles atomic renames so
neither side ever sees a half-written run state.

## Run-state backends (local file · git-native)

Run state persists to local `.aidlc/runs/*.json` by default — single machine,
no setup. To share runs across a team **without running a server**, switch to
the git backend in `workspace.yaml`:

```yaml
persistence:
  backend: git          # default: file
  branch: aidlc-state   # branch that holds run state (default)
  remote: origin        # remote to sync with (default)
  auto_sync: true       # pull before reads, rebase + push on writes
```

Run state then lives on a dedicated `aidlc-state` branch, checked out into a
hidden worktree (`.aidlc/.state`, auto-added to `.gitignore`) that never
touches your code branch. Every `run` change is committed and pushed, so
teammates on other machines converge through the git remote you already use.
`git log aidlc-state` is a free, append-only audit trail. With no remote
configured it degrades to local commit-only — still durable, just
single-machine. The default file backend is unchanged; git is fully opt-in.

## Install this build

> **New to this fork, or setting it up for someone else?** Read
> [`ONBOARDING.md`](ONBOARDING.md) instead — it covers prerequisites, both
> installs, registering the approval-gate hook (which a clone does **not**
> get automatically), and how the seven-phase workflow is actually run from
> the extension and the CLI.

**The extension** — search for **AIDLC Native** in the Extensions view, or:

```sh
code --install-extension delete101020.aidlc-native
```

VS Code installs it from the Marketplace; Antigravity, Cursor and VSCodium from
[Open VSX](https://open-vsx.org/extension/delete101020/aidlc-native). Every command and
setting lives under `aidlcNative.*`, so it runs next to the upstream
`hueanmy.aidlc` without either one taking over the other's commands.

**The CLI:**

```sh
npm install -g @delete101020/aidlc      # the command is still `aidlc`
```

If the upstream `aidlc` package is installed globally, remove it first
(`npm uninstall -g aidlc`) — both put an `aidlc` command on your PATH.

### Build from source

To run unreleased changes. **The extension:**

```sh
pnpm install
pnpm package:extension                                  # → packages/extension/aidlc-native-<version>.vsix
code --install-extension packages/extension/aidlc-native-*.vsix
```

Reload the window afterwards. A `.vsix` installs over the Marketplace copy (same
id), and the next Marketplace update replaces it again.

**The CLI:**

```sh
pnpm -r compile
cd packages/cli && pnpm bundle && npm link               # `aidlc` on your PATH
aidlc --version                                          # matches packages/cli/package.json
```

To pick up later changes, re-run the same two commands — `npm link` points at
the working tree, so a rebuild is enough for the CLI; the extension needs a new
`.vsix` and a reinstall.

## Credit

Built on [`aidlc-io/aidlc`](https://github.com/aidlc-io/aidlc) by
[hueanmy](https://github.com/hueanmy) — the extension, the CLI, the monitor and
the annotation loop are all upstream work. If it saves you time,
[sponsor the original author](https://github.com/sponsors/hueanmy) ❤️.

## License

MIT — see [LICENSE](LICENSE). The original copyright line is kept; this fork's
changes are added under the same terms.
