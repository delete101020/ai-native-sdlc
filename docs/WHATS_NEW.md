# What's new in AIDLC Native

Release highlights, newest first. The per-release record is in
[`packages/extension/CHANGELOG.md`](../packages/extension/CHANGELOG.md).

## v4.0.62 – v4.0.63 — a tidier Epics panel (this fork)

- **🧹 Fix (Windows)** — steps no longer report that the `codegraph` MCP server cannot connect after an extension update: a stale entry is replaced even when Claude lists the project under both `C:` and `c:`.
- **🏷️ Tag filter in two rows** — a workspace with many tags no longer pushes the Epics list off the screen: tags stop at two rows, **+N more** shows the rest, and tags you are filtering by stay in view.

---

## v4.0.61 — pick the provider, not just the model (this fork)

- **🔀 Runner in the model picker** — a `models` entry can name its runner (`copilot:mai-code-2`, `codex:gpt-5-codex`, `claude:opus`), so one picker on the epic card offers Claude and another provider side by side.
- **🕸️ CodeGraph 1.6.7** — the opt-in code-graph engine is updated, and an index built by an older engine is rebuilt once in the background. Unused CodeGraph versions are cleaned up.

---

## v4.0.60 — gates that actually block (this fork)

- **🚦 Definition of Ready gate** — every `native-*` recipe now checks `intent`, `spec` and `build-plan` with `dor.mjs` before you can approve them: no placeholders, no empty sections, testable acceptance criteria, real files in the plan, and a proof for every criterion.
- **⚖️ Verdicts everywhere** — `verify` and `review` must end in `Verdict: pass` in every recipe; `Verdict: fail` or `Verdict: hold` blocks approval. Re-run `aidlc preset apply ai-native` in an existing workspace to pick both up.

---

## v4.0.59 — one environment for every claude (this fork)

- **🌱 Ask gets the workspace environment** — the **Ask AIDLC** panel and `aidlc ask` now run `claude` with `environment` from `workspace.yaml`, like pipeline steps already did. Set Claude Code flags such as `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1"` once, there.

---

## v4.0.54 – v4.0.55 — suggestions that coach (this fork)

- **🧭 Efficiency Suggestions rework** — the Usage Report now flags how you work, not just what you spent: runaway agent turns, mega sessions, repeated prompts, bloated CLAUDE.md, premium models on routine work, cache churn, and AIDLC phases that cost outliers, get rejected often, compact repeatedly or ship unverified. Each says why it matters and how to improve. Rules adapted from Microsoft's [AI Engineering Coach](https://github.com/microsoft/AI-Engineering-Coach).
- **⚡ Faster Epics panel** — transcripts are indexed incrementally and the epic listing stays cached until a file it depends on changes.
- **🧹 Fix** — a hand-written run file missing `artifactsProduced` no longer stops the extension from activating.

---

## v4.0.52 – v4.0.53 — saved Epics views (this fork)

- **🔖 Saved views** — save the Epics list's filters, search and sort under a name (`epic_views` in `.aidlc/user.yaml`); each view is a chip above the filters and its own sidebar section.
- **🕒 Last-activity filter** — show epics touched today, in the last 7 days or the last 30.
- **🧹 Fixes** — setting up an autopilot workflow installs and registers the approval gate hook, so the pipeline starts without a manual step; a running epic no longer shows twice in the sidebar when a saved view lists it; autopilot step and batch messages name the step, not the agent.

---

## v4.0.51 — your epic ids, your epic folder (this fork)

- **🏷️ Epic ids your way** — `epic_id_prefix: false` in `.aidlc/user.yaml` declines the prefix and stops the sidebar warning; `epic_id_label` in `workspace.yaml` replaces the `EPIC` word, as in `TASK-001`.
- **📁 `state.root` that holds** — bundled personas and skills, and the `produces` gates of built-in pipelines, follow a moved epic folder. `{epic_root}` names it in `produces` and `requires`; existing `docs/epics/{epic}/` paths follow it too, and `aidlc dashboard` watches it.
- **⚡ Much lighter in the background** — the token status bar reads only what was appended to a transcript, and a hidden panel or sidebar waits until it is shown.
- **🧹 Fixes** — template placeholders such as `{{EPIC_ID}}` no longer reach agents as literal text, and the month's token total leaves out messages from before the 1st.

---

## v4.0.35 – v4.0.50 — autopilot (this fork)

- **🤖 Autopilot** — once a person has approved intent and build-plan, a run carries on to review unattended (`autopilot: true`, the `native-autopilot` recipe, or the Builder's loop settings). A reviewer's rejection goes back to `on_reject.send_back_to` with its findings as the feedback, up to `max_send_backs`; long steps run in `batches`, every step can have `timeout_minutes`, and the run stops cleanly before a step that needs a person. It refuses `main` and a dirty tree, except to resume a run cut short (out of usage, timed out, **Stop now**) from the code it left behind. Steps approved by auto-approve are marked as such.
- **📊 Progress you can put away** — Run to completion reads `loop 5 · step 4/7 · cr-review · rev 3 (rejected 2×)`, and a status bar item follows the run: close the notification and reopen it there, read the log, or stop. `aidlcNative.autopilot.progressLocation: statusBar` keeps it to the status bar. On a pipeline without `autopilot: true` it asks first, and **Make it autopilot** sets the flag on the epic's `pipeline.yaml`. A batch ending on `Status: blocked` stops to ask instead of failing.
- **↩️ Send work back** — `aidlc run reject <run> --to <step>`, and from the panel for a step its validator rejected. Pickers name steps, not agents, so two steps on one agent are told apart. Long rerun feedback reaches the agent in full, through a file.
- **⏭️ Switch a step off** — `enabled: false`, or `aidlc epic step disable|enable` on a running epic: the step is skipped and what depends on it moves on. `aidlc doctor` lists them.
- **🧾 Free JSON inputs** — Start Epic's Inputs can be edited as the whole `inputs.json`, for keys such as `legacy_source` that no field holds; `aidlc epic start --inputs-json` does the same.
- **🔗 Follow-ups of several epics** — one follow-up can follow two or more epics (`--also`, **Also follows**), with an id that names them, and its agents read each parent's `intent.md` and `spec.md`.
- **🗂️ Epics panel** — **My epics** names the agent that just stopped and is waiting on you, and a step's upstream inputs show before you finish it.

---

## v4.0 — AIDLC Native on the Marketplace (this fork)

Covers 4.0.0 – 4.0.34. The full, per-release record is in [`packages/extension/CHANGELOG.md`](../packages/extension/CHANGELOG.md).

- **🏷️ Published as AIDLC Native** — extension `delete101020.aidlc-native` on the VS Code Marketplace and Open VSX, CLI `@delete101020/aidlc` on npm (the command is still `aidlc`). Commands and settings moved from `aidlc.*` to `aidlcNative.*`, so it installs side by side with upstream `hueanmy.aidlc`. Your `aidlc.*` settings are copied over on first activation; keybindings have to be renamed by hand.
- **🔁 Rerun without throwing work away** — **Rerun with Claude** on a step that already passed reopens that step alone: approved steps downstream keep their artifacts and history and get a `dirty` mark until they are approved again. **Re-verify** runs a step's auto-review again on the artifact as it stands.
- **🔀 Pick one skill of several** — a step can list interchangeable skills and run exactly one: `skills: [cr-review, cr-review-ocr]` with `default_skill: cr-review`. The epic card gets a Skill picker, default preselected, that **Run / Update / Rerun with Claude** follow; the pick is saved on the step's run state, and approve / reject history records which skill produced the revision, so two skills can be compared in `aidlc run report`. `aidlc run exec --skill <id>` overrides the pick headlessly. Without `default_skill`, a step's `skills` still all apply at once. **Behavior change:** autopilot now loads a step's own `skills:` rather than every skill its agent declares; a step with no `skills:` still gets the agent's full set.
- **🎯 Each step runs on its agent's model** — **Run / Update / Rerun with Claude** and `aidlc run exec` pass the agent's `model:` to Claude Code as `--model`, so a `sonnet` step no longer runs on your session's default (often Opus). Aliases pass through and follow each new generation; `providers.default.model_aliases` (e.g. `opus: claude-opus-5-5`) pins a tier to one model. The model pickers offer only `sonnet` / `opus` / `haiku`, and the Monitor's cost figures carry Claude 5 generation prices (Opus 5.5, Opus 5, Sonnet 5, Fable 5.1).
- **🧩 Pipelines can say more** — `optional: true` on a step (rejecting it never fails the epic), `on_failure: continue` honoured by `aidlc run exec`, optional `produces` entries (`{ path, optional: true }`, which needs 4.0.19+ everywhere the workspace is used), and a step `description` shown on the step card.
- **📊 Progress counts in stages** — steps are ranked through `depends_on`, so a fan-out round counts as one unit of work and one finished peer completes it. A run whose leftover parallel peers lead nowhere now finishes instead of sitting at 100% *in progress*.
- **⚡ Plan usage in the status bar** — how much of each Claude plan window is used (`5h 2% · 1w 38% · Fable 61%`, read the way `/usage` reads), with a reset countdown, a burn rate and amber/red thresholds. **Switch Claude Account** shows the same figure for every saved account.
- **🗂️ A tidier Epics panel** — **Go to Epic** (`Ctrl+Alt+E`) to search every epic, an **active epic** that follows your git branch, pinned and recent epics in the sidebar (`aidlc epic use | pin`), tags on epics (`aidlc epic tag`, filter chips), a sort picker (needs attention, last activity, created, my epics, name), incident families folded into one row, an editable description (`aidlc epic describe`), **New follow-up epic** to park work found mid-epic as `<parent>-F<n>` (`aidlc epic follow-up`), **Change workflow** until the first step moves (`aidlc epic workflow`), every file a step writes listed under **Also produced**, and `.html` artifacts rendered instead of opened as markup.
- **🔧 Fewer ways to break a workspace** — renaming an agent or a skill updates every reference to it, `aidlc validate` checks slash commands, parallel steps each track their own running agent, and popups close only from X, *Cancel* or Esc.

---

## v3.14 — CodeGraph engine (this fork)

- **🕸️ No scan on open** — ast-graph now scans only when there is no graph yet or HEAD has moved. Large repos can opt into **CodeGraph** (`aidlcNative.astGraph.engine`: `codegraph`), which indexes once in the background and keeps itself up to date through its own MCP server.
- **🪟 Windows fixes** — npm-installed `claude` / `codex` `.cmd` shims are resolved, so MCP registration, Ask and both runners stop reporting "`claude` not found on PATH".

---

## v3.12 – v3.13 — follow-up epics (this fork)

- **➡️ A finished epic can hand its work forward** — any step can write `followups.json` (one item per piece of work, with `intent`, `recipe`, `blockedBy`, `dependsOn`). **Open follow-up epics** scaffolds each pick as `<parent>-<key>` with `intent.md` already written, grouped under its parent the way an incident groups its fix.
- **🪝 Follow-up hooks** — `on_followups_opened` and `on_followup_done` run a command of your own when children open and as each one finishes, to keep a handoff document or a tracker in step. **Sync follow-ups** re-runs the open hook.
- **🩹 `aidlc epic step add`** on a run already past the gate that would have opened the new step now opens it.

---

## v3.10 – v3.11 — Run to completion (this fork)

- **▶️ Run to completion from the panel** — one button runs every remaining step back to back (spawn, check `produces`, auto-review, advance) with the same engine as `aidlc run exec`, pausing at `human_review` gates unless you say otherwise.
- **🧹 Epic pipelines stop cluttering the pickers** — an epic's own pipeline is no longer offered as a workflow. **Show epic pipelines** in Builder › Workflows and **Edit workflow** on the epic card are the way back to one; **Reload** re-reads the epics from disk.
- **🩹 Fixes** — *Start pipeline run* no longer resets a finished epic, and a deleted epic no longer keeps its card.

---

## v3.9 — an epic owns its pipeline (this fork)

- **📁 `docs/epics/<id>/pipeline.yaml`** — an epic's pipeline lives beside its `state.json` instead of being appended to `.aidlc/workspace.yaml`, so concurrent epics stop conflicting in one shared file. Move older ones with `aidlc epic pipeline extract`.
- **📏 `strict_mode`** — how deep an epic's phases go (`aidlc epic start --no-strict`, `aidlc epic strict <id> [on|off]`, or the **Depth** badge). Every template heading survives; only breadth shrinks.
- **🌿 `artifact_commit: on_approve`** — approving a step commits its artifact to an `epic/<id>` branch with git plumbing, never touching HEAD, the index or the working tree.
- **🚦 Per-recipe `gates:`**, the **`native-lite`** recipe (intent → build-plan → implement → review), and **`epic_id_prefix`** for ids that carry your initials and a date.
- **🚨 Report a signal** — stage 6 gets a form in the UI, and the incident → follow-up link is drawn on the epic list. **Active Runs** shows in the sidebar.

---

## v3.7 – v3.8 — right-sized workflows, reshapable epics (this fork)

- **🧾 The prompt carries what a phase needs** — the persona and the repo's conventions are inlined into the prompt instead of passed as paths to read. Runners declare what their harness already supplies, so Claude is not handed `CLAUDE.md` twice.
- **✂️ Reshape a running epic** — `aidlc epic step add|remove <epic>` updates the pipeline, run state and `state.json` together and keeps the history pointing at the right step. `aidlc epic step set <epic> <step>` (3.8) changes a step's review gates while it runs.
- **🎯 Start epic right-sizes the work** — pick a recipe by hand, four more recipes for the AI-Native workflow (eight in all), and `artifact_language:` to keep a pipeline writing in one language.
- **🤝 Beyond Claude** — a bundled `runner: codex`, `aidlc mcp status` / `aidlc mcp register` to give another CLI the same MCP servers, and a `providers:` block in `workspace.yaml`.

---

## v3.6 — multi-account Claude, living model defaults (this fork)

- **👥 One window, one Claude account** — on a machine with a personal and a work account, the two are separated by *config dir*, and AIDLC used to hardcode `~/.claude` in ~18 places: `aidlc globals install` wrote files the running session could not see, and the token monitor read an empty `projects/`, both without an error. Every global path now resolves through one function. Pin an account per workspace with `aidlcNative.claude.configDir`, switch it from **AIDLC Native: Switch Claude Account** (a quick pick that shows each account's signed-in email) or the status bar item, and `aidlc doctor` prints the config dir in use.
- **🧠 Model defaults stop aging out** — built-in phases and agent templates now ask for Claude Code's aliases (`opus` · `sonnet` · `haiku`) instead of pinned ids, and the three defaults live in one module (`@aidlc/core` → `PLANNING_MODEL` / `CODING_MODEL` / `FAST_MODEL`). A workspace created today needs no editing after the next model release; tests fail if a pinned `claude-*` id reappears in a preset.
- **🔢 Sidebar counts match the Builder** — a preset installs each asset twice by design (a `workspace.yaml` declaration *and* a `.md` file under `~/.claude/`), and the sidebar added the two lists instead of merging them, advertising 12 agents for 6. Both surfaces now count distinct ids across all three scopes.

---

## v3.5 — the AI-Native SDLC Playbook (this fork)

- **🧭 A third built-in workflow, `ai-native-pipeline`** — the playbook's six stages as one pipeline: **Intent → Spec → Plan → Build → Test → Deploy → Maintain** (`intent.md` · `spec.md` · `plan.md` · diffs & PRs · `verify.md` · `review.md` · `incident.md`). Apply it with `aidlc preset apply ai-native`. The existing `aidlc-workflow` and `speckit-pipeline` are untouched.
- **🛡️ The stage-5 gate lives in the tooling** — a `PreToolUse` hook (`.claude/hooks/aidlc-approval-gate.py`) blocks force-pushes to protected branches, staging credential-shaped files, and hand-edits of pipeline-owned run state. A checklist you can skip is not a gate.
- **🔁 Stage 6 closes the loop back to stage 1** — a production signal opens an incident epic, and the diagnosis opens the follow-up epic with its `intent.md` already written:

  ```sh
  aidlc maintain --signal signal.json        # register the signal → INC-… epic
  aidlc maintain follow-up INC-… --problem … # open the work it turned out to need
  ```

  `maintain` is the only phase with no human gate — a signal does not wait for
  office hours. The gate moved to stage 1 of the epic it opens.
- **⌨️ CLI first, by rule** — every new phase is runnable from a terminal, a cron job or a webhook forwarder before it gets a button. `@aidlc/core` is the API; the extension and the CLI are both callers.

---

## v3.4

- **📊 Mermaid renders for every diagram type** — Sequence, state, and mindmap diagrams (and any newer mermaid type) now render as real diagrams in the review/preview, not a dark ASCII box. Common types stay zero-runtime SVG; the rest fall back to a lazily-loaded mermaid runtime.
- **🖼️ Feedback & Preview render the Markdown natively** — the Feedback button and the new **Preview** action open the artifact in annotron itself (diagrams included); revision history is still logged per round.
- **✍️ Inline text edit** — in Annotate mode, selecting plain text offers **Edit** beside Comment to retype/delete it straight into the `.md` (only when it maps to an exact spot in the source).
- **🩹 Sturdier annotron server** — starts reliably from VS Code terminals and stays up after Done.
- **🧭 Autopilot core (experimental)** — unattended run engine + LLM pipeline adapter land in `@aidlc/core`, dormant behind `aidlcNative.autopilot.enabled`.

---

## v3.3

- **🛠️ Custom pipelines now runnable end-to-end** — Building a pipeline in the Builder now wires each named step as a real Claude Code slash command (`.claude/commands/<pipeline>-<step>.md` + a `slash_commands` entry). "Run step" no longer fails with *command not found* on custom pipelines. (Re-save an older custom pipeline once to backfill its commands.)
- **🧭 aidlc-autopilot** — *Experimental, coming soon.* Opt-in scaffolding that collects epic context and drafts a recommended plan (`autopilot-plan.md`) at epic start. Off by default; enable with the `aidlcNative.autopilot.enabled` setting once you're ready to try it.
- **🔤 Workflow rename** — The default pipeline is now `aidlc-workflow` / `aidlc-workflow-full` (formerly `sdlc-parallel-pipeline` / `sdlc-parallel-full`), aligning naming with the AIDLC brand.

---

## v3.2

- **🧠 Agent Skills Management** — Project-level agent configuration without workspace.yaml dependency. Agent files (`.claude/agents/*.md`) now define skills directly in frontmatter: `skills: [skill1, skill2]`. Auto-reload notifications keep UI in sync.
- **🔄 One-Click Reload** — When creating agents/skills, see "Reload VS Code" popup with actionable [Reload] button. No more manual window reloading.
- **✅ Better UI Feedback** — Edit modal now shows checkmarks for selected skills. Changes to skills are reflected in agent file immediately.

---

## v3.1

- **📝 Annotron 1.0 — Markdown Editing in Review** — Annotation editor now renders Markdown with inline diagrams (Mermaid: flowchart, sequence, UML, C4, architecture, Gantt). Edit `.md` source directly, press Save to re-render. Auto-apply feedback loop: send annotations → watch Claude apply changes live.
- **🗂️ Outline Navigation** — Long Markdown docs now show an auto-generated sidebar with h1–h4 headings. One-click jump to sections, persist state across sessions.
- **📸 Image Attachments** — Paste/upload images into annotations. Agent reads them by path.
- **⚡ Live Activity Mirror** — Watch Claude's tool calls (Read/Edit/Bash) stream into the annotation editor in real-time. Know exactly what the agent is doing.
- **🔄 Improved Skill Discovery** — Skills created mid-session now immediately visible in agent picker. Fixed deduplication when skills exist in both workspace.yaml and discovered locations.
- **🎙️ Better File Watching** — Manual refresh button (🔄) in sidebar + CLI command for instant discovery without VSCode restart.

---

## v3.0

- **🎨 Prototype Phase** — Designers propose multiple UI options (HTML, Figma, lo-fi) before tech design. Users pick a preferred approach, which feeds into Design.
- **🚪 Discovery Gate** — Human-in-the-loop questionnaire for open decisions. When a phase has unresolved questions, it opens a point-and-click form, confirms choices, and resumes.
- **📋 Spec Kit Workflow** — Spec-driven development pipeline (GitHub Spec Kit): Specify → Clarify → Plan → Tasks → Analyze → Implement.
- **🎯 Recipe System** — Pre-built recipes (bugfix, ui-feature, feature-parallel, large-feature, spike) with auto-classifier for task type.
- **🔧 Configurable Git Behavior** — Per-step branch naming, push, auto-PR settings. Survives re-apply.
