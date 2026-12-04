/**
 * Pipeline run commands — phase 1 of the v2 orchestrator.
 *
 *   aidlcNative.startPipelineRun  — pick a pipeline, prompt for a run id, scaffold
 *                             the run JSON, and open step 0 in awaiting_work.
 *   aidlcNative.markStepDone      — validate the current step's `produces` exist,
 *                             then transition to awaiting_review (or auto-
 *                             approve when human_review=false).
 *   aidlcNative.rerunStep         — redo a step that already passed, keeping
 *                                   what was built on top of it
 *   aidlcNative.undoStepDone      — take that mark-done back, when nothing it
 *                             opened has been worked yet.
 *   aidlcNative.approveStep       — human approves the awaiting_review step.
 *   aidlcNative.rejectStep        — human rejects with optional reason.
 *   aidlcNative.rerunStep         — retry a rejected step (revision++).
 *   aidlcNative.openRunState      — open the run JSON in the editor.
 *   aidlcNative.deleteRun         — remove the run file (confirms first).
 *
 * All run-mutating commands resolve the active runId via:
 *   1. explicit argument from the sidebar click
 *   2. otherwise, quick-pick over runs in `.aidlc/runs/` filtered by relevance
 *
 * The state machine itself lives in @aidlc/core/runs — these wrappers
 * only do VS Code-flavored UX (pickers, prompts, toasts) and persist the
 * resulting state.
 */

import * as fs from 'fs';
import * as path from 'path';

import * as vscode from 'vscode';

import {
  RunStateStore,
  RUN_ID_PATTERN,
  startRun,
  canStartStep,
  markStepDone,
  canUndoStepDone,
  undoStepDone,
  canRerunApprovedStep,
  rerunApprovedStep,
  approveStep,
  rejectStep,
  rerunStep,
  requestStepUpdate,
  chooseStepSkill,
  chooseStepModel,
  recordLaunchFeedback,
  pickAgentModel,
  parseModelChoice,
  normalizeStep,
  submitAutoReviewVerdict,
  retryAutoReview,
  runAutoReview,
  commitApprovedArtifacts,
  verifyRun,
  renderRunReport,
  PipelineRunError,
  AutoReviewerError,
  claudeModelArg,
  providerAliases,
  stepLabel as stepDisplayName,
} from '@aidlc/core';
import type { PipelineConfig, ProviderConfig, RunState } from '@aidlc/core';

import { agentModelOptions, readYaml, type YamlDocument } from './yamlIO';
import { mirrorRunStateToEpic, epicsRoot } from './epicsList';
import { agentActivity } from './agentActivity';

const runSaved = new vscode.EventEmitter<string>();
/**
 * Fires with the run id once a transition is on disk. Panels that show the run
 * redraw from this instead of waiting for a file watcher to notice the write —
 * the toast announcing the move goes up the moment the save returns, and the
 * card it talks about should move with it.
 */
export const onDidSaveRun = runSaved.event;

/**
 * Save the runtime RunState file AND mirror its display fields + per-step
 * history into the epic's docs/epics/<id>/state.json so the on-disk record
 * stays in sync. Mirror failures don't block the save — runs/ is the
 * authoritative source for the live machine; state.json is a snapshot for
 * git / offline review.
 *
 * When `prev` is supplied — every transition site passes it — the epic's
 * artifacts are also committed to its own branch for each step that just
 * reached `approved`, provided `artifact_commit.mode` is `on_approve`. The
 * mirror runs first on purpose: state.json has to carry the approval before it
 * goes into the commit beside the artifact it approves.
 */
/**
 * Indices of the steps this transition changed — status or revision, the two
 * things a dispatched agent is answering. Without a `prev` to compare against
 * the caller has told us nothing about what moved, so every step counts: the
 * old whole-run clear is the safe reading when the shape of the change is
 * unknown.
 */
function movedSteps(prev: RunState | undefined, next: RunState): number[] {
  if (!prev) { return next.steps.map((s) => s.stepIdx); }
  const before = new Map(prev.steps.map((s) => [s.stepIdx, s]));
  return next.steps
    .filter((s) => {
      const was = before.get(s.stepIdx);
      return !was || was.status !== s.status || was.revision !== s.revision;
    })
    .map((s) => s.stepIdx);
}

function saveRun(workspaceRoot: string, next: RunState, prev?: RunState): void {
  RunStateStore.save(workspaceRoot, next);
  // Every transition settles a question: whatever agent we dispatched for the
  // steps it moved, the run has gone on without waiting. Marking a step done
  // while Claude is still typing is the user's call to make — but once made,
  // the "agent running" flag it overrode is stale and must not keep buttons
  // disabled.
  //
  // Only the steps that actually moved, though. A DAG opens parallel steps
  // together, and clearing the whole run here meant approving `spec` also
  // erased the banner for the agent still working `test-plan` beside it. The
  // unattributed entry always goes: a dispatch we could not pin to a step is
  // no longer identifiable once the run has changed shape.
  agentActivity.end(next.runId, null);
  for (const idx of movedSteps(prev, next)) {
    agentActivity.end(next.runId, idx);
  }
  const doc = readYaml(workspaceRoot);
  try {
    mirrorRunStateToEpic(workspaceRoot, next, doc);
  } catch (err) {
    void vscode.window.showWarningMessage(
      `AIDLC: failed to mirror run state into epic state.json — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  runSaved.fire(next.runId);
  if (!prev) { return; }

  const result = commitApprovedArtifacts({ workspaceRoot, before: prev, after: next, doc });
  if (result.committed) {
    void vscode.window.setStatusBarMessage(
      `AIDLC: artifacts committed to ${result.ref?.replace('refs/heads/', '')}`,
      4000,
    );
  } else if (isArtifactCommitFailure(result.reason)) {
    void vscode.window.showWarningMessage(
      `AIDLC: could not commit epic artifacts — ${result.reason}`,
    );
  }
}

/**
 * True when a non-commit is worth telling the user about. The helper reports
 * the ordinary skips (feature off, nothing approved, nothing changed) through
 * the same `reason` field as real failures, and a toast for those would fire on
 * every reject and rerun in a workspace that never enabled the feature.
 */
function isArtifactCommitFailure(reason: string | undefined): boolean {
  if (!reason) { return false; }
  return !(
    reason.startsWith('artifact_commit is off') ||
    reason.startsWith('no step reached approved') ||
    reason.startsWith('artifacts already committed')
  );
}

function getRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function requireRoot(action: string): string | undefined {
  const root = getRoot();
  if (!root) {
    void vscode.window.showWarningMessage(
      `AIDLC: Open a project first — ${action} targets the active workspace folder.`,
    );
    return undefined;
  }
  return root;
}

/** Find a pipeline definition by id in the current workspace.yaml. */
function loadPipeline(root: string, pipelineId: string): PipelineConfig | undefined {
  const doc = readYaml(root);
  if (!doc) { return undefined; }
  const found = (doc.pipelines as PipelineConfig[] | undefined)?.find((p) => p.id === pipelineId);
  return found;
}

/**
 * The slash command wired to `agent` in `slash_commands`, leading `/` included.
 * Null when nothing targets that agent.
 *
 * These notifications used to print `/${agent}` unconditionally, which is only
 * correct when a command happens to be named after the agent it targets.
 * `slash_commands` names are free text, so that guess sends people to a command
 * that does not exist — worse than not naming one at all.
 */
function slashCommandForAgent(root: string, agent: string): string | null {
  if (!agent) { return null; }
  const doc = readYaml(root);
  if (!doc) { return null; }
  for (const c of doc.slash_commands) {
    const target = (c as { agent?: unknown }).agent;
    if (target !== agent || typeof c.name !== 'string' || !c.name) { continue; }
    return c.name.startsWith('/') ? c.name : `/${c.name}`;
  }
  return null;
}

/**
 * How to actually work a step that is now `awaiting_work`.
 *
 * Both halves of the old sentence were unreliable: the command was guessed from
 * the agent id, and "Mark step done" was pointed at a sidebar section. The
 * section exists now (Active Runs), so that half stands; the command is
 * resolved rather than assumed.
 */
function howToWorkStep(root: string, agent: string, runId: string): string {
  const cmd = slashCommandForAgent(root, agent);
  return cmd
    ? `Run ${cmd} ${runId} in Claude, then open the epic and click "Mark step done".`
    : `No slash command targets "${agent}" — invoke that agent yourself, then open the epic and click "Mark step done".`;
}

/**
 * Resolve a runId to an active run. If `explicit` is supplied (from a
 * sidebar click), use that. Otherwise show a quick-pick of active runs.
 */
async function resolveRunId(
  root: string,
  explicit: string | undefined,
  filter: (s: RunState) => boolean = () => true,
): Promise<string | undefined> {
  if (explicit) { return explicit; }
  const runs = RunStateStore.list(root).filter(filter);
  if (runs.length === 0) {
    void vscode.window.showInformationMessage('AIDLC: no matching pipeline runs.');
    return undefined;
  }
  if (runs.length === 1) { return runs[0].runId; }
  const picked = await vscode.window.showQuickPick(
    runs.map((r) => ({
      label: r.runId,
      description: `${r.pipelineId} · ${r.status} · step ${r.currentStepIdx + 1}/${r.steps.length}`,
      runId: r.runId,
    })),
    { placeHolder: 'Pick a pipeline run', ignoreFocusOut: true },
  );
  return picked?.runId;
}

// ── start ────────────────────────────────────────────────────────────────

/**
 * Webview-driven start: caller (the React StartRunModal) supplies pipelineId
 * and runId directly so we skip showQuickPick + showInputBox. The validations
 * the input box did (RUN_ID_PATTERN, no duplicate) also run inside the modal,
 * so the only re-checks here are server-side safety nets — invalid inputs
 * just fall through to a warning toast.
 */
export async function startPipelineRunInlineCommand(
  pipelineId: string,
  runId: string,
): Promise<void> {
  const root = requireRoot('Start Pipeline Run');
  if (!root) { return; }

  const id = pipelineId.trim();
  const rid = runId.trim();
  if (!id || !rid) { return; }
  if (!RUN_ID_PATTERN.test(rid)) {
    void vscode.window.showWarningMessage(
      `Invalid run id "${rid}" — must match ${RUN_ID_PATTERN}.`,
    );
    return;
  }

  const doc = readYaml(root);
  if (!doc || !Array.isArray(doc.pipelines)) {
    void vscode.window.showWarningMessage('AIDLC: no workspace.yaml or no pipelines defined.');
    return;
  }
  const pipeline = (doc.pipelines as PipelineConfig[]).find((p) => p.id === id);
  if (!pipeline) {
    void vscode.window.showWarningMessage(`Pipeline "${id}" not found in workspace.yaml.`);
    return;
  }
  if (RunStateStore.load(root, rid)) {
    void vscode.window.showWarningMessage(`Run "${rid}" already exists.`);
    return;
  }

  const state = startRun({
    runId: rid,
    pipeline,
    context: { work: rid },
  });
  saveRun(root, state);

  const firstStep = pipeline.steps[0];
  const firstAgent = typeof firstStep === 'string' ? firstStep : firstStep.agent;
  void vscode.window.showInformationMessage(
    `Started run "${rid}" — first step: ${firstAgent}. ${howToWorkStep(root, firstAgent, rid)}`,
  );
}

export async function startPipelineRunCommand(pipelineIdArg?: string): Promise<void> {
  const root = requireRoot('Start Pipeline Run');
  if (!root) { return; }

  const doc = readYaml(root);
  if (!doc || !doc.pipelines || doc.pipelines.length === 0) {
    void vscode.window.showWarningMessage(
      'AIDLC: no pipelines defined in workspace.yaml. Add one with id + steps[] first.',
    );
    return;
  }

  let pickedPipeline: { pipeline: PipelineConfig } | undefined;
  if (pipelineIdArg) {
    const found = (doc.pipelines as PipelineConfig[]).find((p) => p.id === pipelineIdArg);
    if (!found) {
      void vscode.window.showWarningMessage(
        `AIDLC: pipeline "${pipelineIdArg}" not found in workspace.yaml.`,
      );
      return;
    }
    pickedPipeline = { pipeline: found };
  } else {
    pickedPipeline = await vscode.window.showQuickPick(
      (doc.pipelines as PipelineConfig[]).map((p) => ({
        label: p.id,
        description: `${p.steps.length} step${p.steps.length === 1 ? '' : 's'} · on_failure: ${p.on_failure}`,
        pipeline: p,
      })),
      { placeHolder: 'Pick a pipeline to run', ignoreFocusOut: true },
    );
  }
  if (!pickedPipeline) { return; }

  const runId = await vscode.window.showInputBox({
    prompt: 'Run id (typically the epic key — e.g. EPIC-2100)',
    placeHolder: 'EPIC-2100',
    ignoreFocusOut: true,
    validateInput: (v) => {
      const t = v.trim();
      if (!t) { return 'Required'; }
      if (!RUN_ID_PATTERN.test(t)) {
        return 'Letters, digits, dot, dash, underscore only — must start with letter/digit';
      }
      const existing = RunStateStore.load(root, t);
      if (existing) {
        return `Run "${t}" already exists (status: ${existing.status})`;
      }
      return null;
    },
  });
  if (!runId) { return; }

  // The run is created under the trimmed id, so the message has to quote that
  // one — otherwise a stray space makes the id it tells you to type wrong.
  const rid = runId.trim();
  const state = startRun({
    runId: rid,
    pipeline: pickedPipeline.pipeline,
    context: { epic: rid },
  });
  saveRun(root, state);

  const firstStep = pickedPipeline.pipeline.steps[0];
  const firstAgent = typeof firstStep === 'string' ? firstStep : firstStep.agent;
  void vscode.window.showInformationMessage(
    `Started run "${rid}" — first step: ${firstAgent}. ${howToWorkStep(root, firstAgent, rid)}`,
  );
}

// ── markStepDone ─────────────────────────────────────────────────────────

export async function markStepDoneCommand(runIdArg?: string, stepIdxArg?: number): Promise<void> {
  const root = requireRoot('Mark Step Done');
  if (!root) { return; }

  const runId = await resolveRunId(
    root,
    runIdArg,
    (s) => s.status === 'running' && currentStepStatus(s) === 'awaiting_work',
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { void vscode.window.showWarningMessage(`Run "${runId}" not found.`); return; }

  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Run "${runId}" references pipeline "${state.pipelineId}" which is no longer in workspace.yaml.`,
    );
    return;
  }

  const stepIdx = resolveStepIdx(state, stepIdxArg, 'awaiting_work');

  // Soft gate-check: surface missing requires as a warning before we attempt
  // markStepDone. The user can still proceed (they may know the requires
  // path is wrong / outdated); we just don't want them to be surprised.
  const gate = canStartStep({ state, pipeline, workspaceRoot: root, stepIdx });
  if (!gate.ok) {
    const choice = await vscode.window.showWarningMessage(
      `Step "${stepDisplayName(state.steps[stepIdx])}" is missing required upstream artifacts:\n${gate.missing.join(', ')}`,
      { modal: false },
      'Mark done anyway',
      'Cancel',
    );
    if (choice !== 'Mark done anyway') { return; }
  }

  try {
    const next = markStepDone({ state, pipeline, workspaceRoot: root, stepIdx });
    saveRun(root, next, state);
    notifyStepTransition(root, next, stepIdx);
  } catch (err) {
    surfaceRunError(err);
  }
}

// ── undoStepDone ─────────────────────────────────────────────────────────

/**
 * Take back a "Mark step done" that was clicked by mistake.
 *
 * Confirms first, because the run cursor moves and a DAG can close a sibling
 * the user is looking at. The prompt names what closes rather than asking a
 * bare "are you sure" — the whole reason this command exists is that a button
 * did something the user did not expect.
 */
export async function undoStepDoneCommand(runIdArg?: string, stepIdxArg?: number): Promise<void> {
  const root = requireRoot('Undo Mark Step Done');
  if (!root) { return; }

  const runId = await resolveRunId(
    root,
    runIdArg,
    (s) => {
      const p = loadPipeline(root, s.pipelineId);
      return !!p && canUndoStepDone({ state: s, pipeline: p }).ok;
    },
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { void vscode.window.showWarningMessage(`Run "${runId}" not found.`); return; }

  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Run "${runId}" references pipeline "${state.pipelineId}" which is no longer in workspace.yaml.`,
    );
    return;
  }

  // No single expected status here — mark-done leaves a step in one of three,
  // depending on the gates the pipeline declares.
  const stepIdx = typeof stepIdxArg === 'number' && Number.isInteger(stepIdxArg)
    && stepIdxArg >= 0 && stepIdxArg < state.steps.length
    ? stepIdxArg
    : state.currentStepIdx;

  const gate = canUndoStepDone({ state, pipeline, stepIdx });
  if (!gate.ok) { void vscode.window.showWarningMessage(gate.reason); return; }

  const step = state.steps[stepIdx];
  const was = step.status === 'approved'
    ? 'approved and advanced the run'
    : `moved it to "${step.status}"`;
  const choice = await vscode.window.showWarningMessage(
    `Undo "Mark step done" on "${stepDisplayName(step)}"? Marking it done ${was}. ` +
    'The step reopens at the same revision — no artifact is touched and no rework is recorded.',
    { modal: true },
    'Undo mark done',
  );
  if (choice !== 'Undo mark done') { return; }

  try {
    const next = undoStepDone({ state, pipeline, stepIdx });
    saveRun(root, next, state);
    void vscode.window.showInformationMessage(
      `Step "${stepDisplayName(step)}" reopened (revision ${next.steps[stepIdx].revision}, unchanged). ` +
      'Mark it done again when it really is.',
    );
  } catch (err) {
    surfaceRunError(err);
  }
}

// ── rerunApprovedStep ────────────────────────────────────────────────────

/**
 * Redo a step that already passed, keeping what was built on top of it.
 *
 * The sibling of "Request update", and the confirmation is where the two have
 * to be told apart: both reopen an approved step, and the only difference the
 * user can see afterwards is whether the downstream work is still there. So
 * the prompt names the steps that will be kept, by name, rather than saying
 * "downstream steps are preserved" and leaving the user to guess which.
 */
export async function rerunApprovedStepCommand(
  runIdArg?: string,
  stepIdxArg?: number,
  feedbackArg?: string,
): Promise<void> {
  const root = requireRoot('Rerun Step');
  if (!root) { return; }

  const runId = await resolveRunId(
    root,
    runIdArg,
    (s) => {
      const p = loadPipeline(root, s.pipelineId);
      return !!p && s.steps.some((_, i) => canRerunApprovedStep({ state: s, pipeline: p, stepIdx: i }).ok);
    },
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { void vscode.window.showWarningMessage(`Run "${runId}" not found.`); return; }

  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Run "${runId}" references pipeline "${state.pipelineId}" which is no longer in workspace.yaml.`,
    );
    return;
  }

  const stepIdx = typeof stepIdxArg === 'number' && Number.isInteger(stepIdxArg)
    && stepIdxArg >= 0 && stepIdxArg < state.steps.length
    ? stepIdxArg
    : await pickRerunTarget(state, pipeline);
  if (stepIdx === undefined) { return; }

  const gate = canRerunApprovedStep({ state, pipeline, stepIdx });
  if (!gate.ok) { void vscode.window.showWarningMessage(gate.reason); return; }

  const step = state.steps[stepIdx];
  // Computed before the transition so the prompt can name them; the real list
  // comes back off the new state below.
  const willMark = previewDirtyTargets(state, pipeline, stepIdx);
  const kept = willMark.length > 0
    ? `\n\nThese finished steps are kept and marked dirty — still done, but built ` +
      `on output that is about to change:\n${willMark.map((n) => `  • ${n}`).join('\n')}`
    : '';
  const choice = await vscode.window.showWarningMessage(
    `Rerun "${stepIdentityOf(step)}"? It reopens at revision ${step.revision + 1} and its ` +
    `artifacts are regenerated.${kept}`,
    { modal: true },
    'Rerun step',
  );
  if (choice !== 'Rerun step') { return; }

  try {
    const next = rerunApprovedStep({
      state,
      pipeline,
      stepIdx,
      feedback: feedbackArg?.trim() || undefined,
    });
    saveRun(root, next, state);
    const marked = next.steps.filter((st) => st.dirty?.byStepIdx === stepIdx);
    void vscode.window.showInformationMessage(
      `Step "${stepIdentityOf(step)}" reopened (revision ${next.steps[stepIdx].revision}).` +
      (marked.length > 0
        ? ` ${marked.length} finished step(s) downstream kept, marked dirty.`
        : ''),
    );
  } catch (err) {
    surfaceRunError(err);
  }
}

/**
 * Inline variant driven from the epic card — same transition, no run picker
 * and no modal, because the card already asked.
 */
/**
 * Which passed step to rerun, when the caller did not say.
 *
 * Not the current step: the cursor never parks on an approved step, so
 * defaulting to it made the palette command refuse every time. A single
 * candidate is taken without asking.
 */
async function pickRerunTarget(state: RunState, pipeline: PipelineConfig): Promise<number | undefined> {
  const candidates = state.steps
    .map((step, i) => ({ step, i }))
    .filter(({ i }) => canRerunApprovedStep({ state, pipeline, stepIdx: i }).ok);
  if (candidates.length === 0) { return state.currentStepIdx; }
  if (candidates.length === 1) { return candidates[0].i; }
  const picked = await vscode.window.showQuickPick(
    candidates.map(({ step, i }) => ({
      label: `Step ${i + 1} — ${stepIdentityOf(step)}`,
      description: `revision ${step.revision}`,
      stepIdx: i,
    })),
    { placeHolder: 'Rerun which passed step?', ignoreFocusOut: true },
  );
  return picked?.stepIdx;
}

/** Resolves true when the step was reopened, so a caller can go on to run it. */
export async function rerunApprovedStepInlineCommand(
  runId: string,
  stepIdx: number,
  feedback: string,
): Promise<boolean> {
  const root = requireRoot('Rerun Step');
  if (!root) { return false; }
  const state = RunStateStore.load(root, runId);
  if (!state) { return false; }
  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Run "${runId}" references pipeline "${state.pipelineId}" which is no longer in workspace.yaml.`,
    );
    return false;
  }
  try {
    const next = rerunApprovedStep({
      state,
      pipeline,
      stepIdx,
      feedback: feedback.trim() || undefined,
    });
    saveRun(root, next, state);
    const target = next.steps[stepIdx];
    const marked = next.steps.filter((st) => st.dirty?.byStepIdx === stepIdx);
    void vscode.window.showInformationMessage(
      `Step "${stepIdentityOf(target)}" reopened (revision ${target.revision}).` +
      (marked.length > 0
        ? ` Kept ${marked.length} finished step(s) downstream — they are marked dirty until redone.`
        : ''),
    );
    return true;
  } catch (err) {
    surfaceRunError(err);
    return false;
  }
}

/** A step's display identity — its pipeline `name`, else its agent id. */
function stepIdentityOf(step: { agent: string; name?: string }): string {
  return step.name ?? step.agent;
}

/**
 * The steps a rerun of `stepIdx` would mark dirty, as labels for the prompt.
 *
 * Deliberately re-derived from a dry transition rather than re-implementing
 * the descendant walk here: the prompt promises what the transition does, and
 * two separate answers to that would eventually disagree.
 */
function previewDirtyTargets(
  state: Parameters<typeof rerunApprovedStep>[0]['state'],
  pipeline: Parameters<typeof rerunApprovedStep>[0]['pipeline'],
  stepIdx: number,
): string[] {
  try {
    const preview = rerunApprovedStep({ state, pipeline, stepIdx });
    return preview.steps
      .filter((st) => st.dirty?.byStepIdx === stepIdx)
      .map((st) => `${st.stepIdx + 1}. ${stepIdentityOf(st)}`);
  } catch {
    return [];
  }
}

// ── runAutoReview ────────────────────────────────────────────────────────

export async function runAutoReviewCommand(runIdArg?: string, stepIdxArg?: number): Promise<void> {
  const root = requireRoot('Run Auto-Review');
  if (!root) { return; }
  const runId = await resolveRunId(
    root,
    runIdArg,
    (s) => currentStepStatus(s) === 'awaiting_auto_review',
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Pipeline "${state.pipelineId}" missing from workspace.yaml.`,
    );
    return;
  }

  const stepIdx = resolveStepIdx(state, stepIdxArg, 'awaiting_auto_review');
  await executeAutoReview(root, state, pipeline, stepIdx);
}

/**
 * Run the validator for one `awaiting_auto_review` step and apply its verdict.
 *
 * Shared by the first-time gate and by {@link retryAutoReviewCommand}, which
 * only differs in how the step gets back to `awaiting_auto_review`.
 */
async function executeAutoReview(
  root: string,
  state: RunState,
  pipeline: PipelineConfig,
  stepIdx: number,
): Promise<void> {
  const step = state.steps[stepIdx];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Auto-reviewing "${stepDisplayName(step)}"…`, cancellable: false },
    async () => {
      try {
        const verdict = await runAutoReview({ workspaceRoot: root, state, pipeline, stepIdx });
        const next = submitAutoReviewVerdict({ state, pipeline, verdict, stepIdx });
        saveRun(root, next, state);

        const tag = verdict.decision === 'pass' ? '✅ pass' : '❌ reject';
        const followUp = next.steps[next.currentStepIdx];
        const action =
          next.status === 'completed'        ? 'Pipeline completed.' :
          followUp.status === 'awaiting_review' ? 'Awaiting your review — open the epic to approve or reject.' :
          followUp.status === 'rejected'     ? 'Step rejected — fix the artifact and click "Re-verify", or rerun the step.' :
          followUp.status === 'awaiting_work' ? `Advanced to "${stepDisplayName(followUp)}".` :
          'Run state updated.';
        void vscode.window.showInformationMessage(
          `Auto-review ${tag}: ${verdict.reason}\n${action}`,
        );
      } catch (err) {
        if (err instanceof AutoReviewerError) {
          void vscode.window.showErrorMessage(`Auto-review failed: ${err.message}`);
          return;
        }
        surfaceRunError(err);
      }
    },
  );
}

// ── retryAutoReview ──────────────────────────────────────────────────────

/**
 * Re-run the validator on a step its auto-reviewer rejected, without
 * redoing the work.
 *
 * `rerunStep` throws away the artifacts and bumps the revision, which is the
 * wrong move when the artifact was fixed in place (by hand, or by an agent
 * still writing it) and only the verdict is stale. This rewinds the single
 * transition the verdict caused and immediately re-validates.
 */
export async function retryAutoReviewCommand(runIdArg?: string, stepIdxArg?: number): Promise<void> {
  const root = requireRoot('Re-verify Step');
  if (!root) { return; }
  const runId = await resolveRunId(root, runIdArg, (s) =>
    s.steps.some((st) => st.status === 'rejected' && st.autoReviewVerdict?.decision === 'reject'),
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Pipeline "${state.pipelineId}" missing from workspace.yaml.`,
    );
    return;
  }

  // Not `resolveStepIdx(…, 'rejected')`: that matches on status alone, and
  // from the command palette — where no stepIdx is passed — it would happily
  // land on a step a human rejected while the auto-rejected one sits further
  // down. Only a validator's own rejection is re-verifiable.
  const stepIdx =
    typeof stepIdxArg === 'number' && Number.isInteger(stepIdxArg)
      && stepIdxArg >= 0 && stepIdxArg < state.steps.length
      ? stepIdxArg
      : state.steps.findIndex(
          (s) => s.status === 'rejected' && s.autoReviewVerdict?.decision === 'reject',
        );
  if (stepIdx < 0) {
    void vscode.window.showInformationMessage(
      `Run "${runId}" has no step waiting on a second auto-review.`,
    );
    return;
  }
  let reset: RunState;
  try {
    reset = retryAutoReview({ state, pipeline, stepIdx });
  } catch (err) {
    surfaceRunError(err);
    return;
  }
  // Persisted before the validator runs so a crash mid-validation leaves the
  // step visibly awaiting its auto-review rather than silently rejected.
  saveRun(root, reset, state);
  await executeAutoReview(root, reset, pipeline, stepIdx);
}

// ── approveStep ──────────────────────────────────────────────────────────

export async function approveStepCommand(runIdArg?: string, stepIdxArg?: number): Promise<void> {
  const root = requireRoot('Approve Step');
  if (!root) { return; }
  const runId = await resolveRunId(
    root,
    runIdArg,
    (s) => currentStepStatus(s) === 'awaiting_review',
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Pipeline "${state.pipelineId}" missing from workspace.yaml.`,
    );
    return;
  }

  const stepIdx = resolveStepIdx(state, stepIdxArg, 'awaiting_review');
  try {
    const next = approveStep({ state, pipeline, stepIdx });
    saveRun(root, next, state);
    notifyStepTransition(root, next, stepIdx);
  } catch (err) {
    surfaceRunError(err);
  }
}

// ── rejectStep ───────────────────────────────────────────────────────────

export async function rejectStepCommand(runIdArg?: string, stepIdxArg?: number): Promise<void> {
  const root = requireRoot('Reject Step');
  if (!root) { return; }
  const runId = await resolveRunId(
    root,
    runIdArg,
    (s) => currentStepStatus(s) === 'awaiting_review',
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { return; }

  const reason = await vscode.window.showInputBox({
    prompt: 'Why is this step rejected? (optional — saved on the run for the rerun)',
    placeHolder: 'e.g. PRD missing performance acceptance criteria',
    ignoreFocusOut: true,
  });
  if (reason === undefined) { return; }

  // Ask which step to send work back to. The default is "stay on this step"
  // (in-place rerun); upstream choices cascade-reset intermediate steps to
  // pending so the user redoes the chain after fixing the upstream cause.
  const idx = resolveStepIdx(state, stepIdxArg, 'awaiting_review');
  const currentStep = state.steps[idx];
  const targetIdx = await pickRejectTarget(state, idx);
  if (targetIdx === undefined) { return; }

  try {
    const pipeline = loadPipeline(root, state.pipelineId);
    const next = rejectStep({
      state,
      reason: reason.trim() || undefined,
      stepIdx: idx,
      targetIdx: targetIdx === idx ? undefined : targetIdx,
      pipeline: pipeline ?? undefined,
    });
    saveRun(root, next, state);
    if (targetIdx === idx) {
      void vscode.window.showInformationMessage(
        `Rejected step "${stepDisplayName(currentStep)}". Open the epic and click "Rerun" when ready.`,
      );
    } else {
      const target = state.steps[targetIdx];
      void vscode.window.showInformationMessage(
        `Rejected step "${stepDisplayName(currentStep)}" → sent back to step ${targetIdx + 1} "${stepDisplayName(target)}". Intermediate steps reset to pending.`,
      );
    }
  } catch (err) {
    surfaceRunError(err);
  }
}

/**
 * Webview-driven reject: caller (the React modal) supplies reason and
 * targetIdx directly so we skip the VS Code showInputBox + showQuickPick
 * dialogs that `rejectStepCommand` would normally pop. Same downstream
 * state transition + toast.
 */
export async function rejectStepInlineCommand(
  runId: string,
  reason: string,
  targetIdx: number,
  stepIdxArg?: number,
): Promise<void> {
  const root = requireRoot('Reject Step');
  if (!root) { return; }
  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const idx = resolveStepIdx(state, stepIdxArg, 'awaiting_review');
  const currentStep = state.steps[idx];
  if (!currentStep) { return; }
  if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx > idx) { return; }

  try {
    const pipeline = loadPipeline(root, state.pipelineId);
    const next = rejectStep({
      state,
      reason: reason.trim() || undefined,
      stepIdx: idx,
      targetIdx: targetIdx === idx ? undefined : targetIdx,
      pipeline: pipeline ?? undefined,
    });
    saveRun(root, next, state);
    if (targetIdx === idx) {
      void vscode.window.showInformationMessage(
        `Rejected step "${stepDisplayName(currentStep)}". Open the epic and click "Rerun" when ready.`,
      );
    } else {
      const target = state.steps[targetIdx];
      void vscode.window.showInformationMessage(
        `Rejected step "${stepDisplayName(currentStep)}" → sent back to step ${targetIdx + 1} "${stepDisplayName(target)}". Intermediate steps reset to pending.`,
      );
    }
  } catch (err) {
    surfaceRunError(err);
  }
}

/**
 * Quickpick for "send the rejected work back to which step?".
 * Returns the chosen step index, or undefined if the user dismissed the
 * picker. The first item is the current step (in-place rerun) — that's the
 * default behavior and stays prominent so the user doesn't have to navigate
 * to keep the existing flow.
 */
async function pickRejectTarget(state: RunState, fromIdx?: number): Promise<number | undefined> {
  const idx = fromIdx ?? state.currentStepIdx;
  // Steps can share an agent, so the step name is what tells them apart.
  const stepLabel = (i: number) => {
    const s = state.steps[i];
    return s.name ?? s.agent;
  };
  const items: Array<vscode.QuickPickItem & { stepIdx: number }> = [
    {
      label: `$(refresh) Stay on step ${idx + 1} — ${stepLabel(idx)}`,
      description: 'Rerun in place',
      detail: 'Mark current step rejected; user fixes and reruns same step. Default.',
      stepIdx: idx,
    },
  ];
  // Upstream candidates: any earlier step. Most recent first so step N-1 is
  // the next item the user sees (most common cascade target).
  for (let i = idx - 1; i >= 0; i--) {
    items.push({
      label: `$(arrow-up) Send back to step ${i + 1} — ${stepLabel(i)}`,
      description: 'Cascade reject',
      detail: `${i + 1 === idx ? `Resets step ${idx + 1}` : `Resets steps ${i + 2}–${idx + 1}`} to pending; revision++ on step ${i + 1}.`,
      stepIdx: i,
    });
  }

  // No upstream choices → don't bother asking.
  if (items.length === 1) { return idx; }

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Send rejected work back to which step?',
    ignoreFocusOut: true,
  });
  return picked ? picked.stepIdx : undefined;
}

// ── rerunStep ────────────────────────────────────────────────────────────

export async function rerunStepCommand(runIdArg?: string, stepIdxArg?: number): Promise<void> {
  const root = requireRoot('Rerun Step');
  if (!root) { return; }
  const runId = await resolveRunId(
    root,
    runIdArg,
    (s) => currentStepStatus(s) === 'rejected',
  );
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const stepIdx = resolveStepIdx(state, stepIdxArg, 'rejected');
  const step = state.steps[stepIdx];

  const feedback = await vscode.window.showInputBox({
    prompt: 'Feedback for the rerun (optional — kept on the step for context)',
    placeHolder: step.feedback ?? step.rejectReason ?? 'e.g. address reviewer concern about test coverage',
    value: step.feedback ?? '',
    ignoreFocusOut: true,
  });
  if (feedback === undefined) { return; }

  try {
    const next = rerunStep({ state, feedback: feedback.trim() || undefined, stepIdx });
    saveRun(root, next, state);
    void vscode.window.showInformationMessage(
      `Step "${stepDisplayName(step)}" reset (revision ${next.steps[stepIdx].revision}). Run the slash command again, then "Mark step done".`,
    );
  } catch (err) {
    surfaceRunError(err);
  }
}

/**
 * Webview-driven rerun: caller (the React RerunModal) supplies the optional
 * feedback string directly so we skip the showInputBox dialog.
 */
export async function rerunStepInlineCommand(
  runId: string,
  feedback: string,
  stepIdxArg?: number,
): Promise<void> {
  const root = requireRoot('Rerun Step');
  if (!root) { return; }
  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const stepIdx = resolveStepIdx(state, stepIdxArg, 'rejected');
  const step = state.steps[stepIdx];
  if (!step) { return; }

  try {
    const next = rerunStep({ state, feedback: feedback.trim() || undefined, stepIdx });
    saveRun(root, next, state);
    void vscode.window.showInformationMessage(
      `Step "${stepDisplayName(step)}" reset (revision ${next.steps[stepIdx].revision}). Run the slash command again, then "Mark step done".`,
    );
  } catch (err) {
    surfaceRunError(err);
  }
}

/**
 * Webview-driven update request: rewind an already-approved step (and
 * downstream steps) so the user can re-do them after a requirement change.
 * Carries the supplied feedback to the rewound step. Mirrors run state
 * into the epic's state.json via `saveRun`.
 */
export async function requestStepUpdateInlineCommand(
  runId: string,
  stepIdx: number,
  feedback: string,
): Promise<void> {
  const root = requireRoot('Request Step Update');
  if (!root) { return; }
  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Run "${runId}" references pipeline "${state.pipelineId}" which is no longer in workspace.yaml.`,
    );
    return;
  }
  try {
    const next = requestStepUpdate({
      state,
      pipeline,
      stepIdx,
      feedback: feedback.trim() || undefined,
    });
    saveRun(root, next, state);
    const target = next.steps[stepIdx];
    void vscode.window.showInformationMessage(
      `Step "${stepDisplayName(target)}" reopened (revision ${target.revision}). Downstream steps reset to pending — work them again after this one.`,
    );
  } catch (err) {
    surfaceRunError(err);
  }
}

// ── chooseStepSkill ──────────────────────────────────────────────────────

/**
 * Remember which alternative skill a step runs next — picked on the epic card,
 * read back by Run with Claude and by the unattended runner alike.
 */
export async function chooseStepSkillInlineCommand(
  runId: string,
  stepIdx: number,
  skill: string,
): Promise<void> {
  const root = requireRoot('Choose Step Skill');
  if (!root) { return; }
  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Run "${runId}" references pipeline "${state.pipelineId}" which is no longer in workspace.yaml.`,
    );
    return;
  }
  try {
    saveRun(root, chooseStepSkill({ state, pipeline, stepIdx, skill }), state);
  } catch (err) {
    surfaceRunError(err);
  }
}

/**
 * What step `idx` of a run offers: its agent's `model` / `models`, with the
 * pipeline step's own `model` as the default over them.
 */
export function stepModelOptionsFor(
  doc: YamlDocument | null,
  state: RunState,
  idx: number,
): { model?: string; models?: string[] } {
  const rec = state.steps[idx];
  const pipeline = (doc?.pipelines as PipelineConfig[] | undefined)?.find((p) => p.id === state.pipelineId);
  const cfg = rec ? pipeline?.steps[rec.stepIdx] : undefined;
  return agentModelOptions(doc, rec?.agent, cfg ? normalizeStep(cfg).model : undefined);
}

/**
 * Remember which of the agent's `models` a step runs on next — picked on the
 * epic card, read back by Run with Claude and by the unattended runner alike.
 */
export async function chooseStepModelInlineCommand(
  runId: string,
  stepIdx: number,
  model: string,
): Promise<void> {
  const root = requireRoot('Choose Step Model');
  if (!root) { return; }
  const state = RunStateStore.load(root, runId);
  if (!state) { return; }
  const { models } = stepModelOptionsFor(readYaml(root), state, stepIdx);
  try {
    saveRun(root, chooseStepModel({ state, stepIdx, models, model }), state);
  } catch (err) {
    surfaceRunError(err);
  }
}

/**
 * Note which alternative a Run with Claude launch is about to run, so the step
 * records the skill even when the card's default was never touched — the
 * history stamps it on the verdict, and without it a default run is
 * indistinguishable from one that predates the choice. Quiet: a launch is not
 * the place to report on bookkeeping, and anything off here just records
 * nothing.
 */
export function recordLaunchedSkill(root: string, runId: string, stepIdx: number | null, slash: string): void {
  if (stepIdx === null || !slash.startsWith('/')) { return; }
  try {
    const state = RunStateStore.load(root, runId);
    const pipeline = state ? loadPipeline(root, state.pipelineId) : undefined;
    if (!state || !pipeline) { return; }
    const skill = slash.slice(1);
    if (state.steps[stepIdx]?.skill === skill) { return; }
    saveRun(root, chooseStepSkill({ state, pipeline, stepIdx, skill }), state);
  } catch {
    // Not a step with alternatives, or not one of them: nothing to record.
  }
}

/**
 * {@link recordLaunchedSkill} for the model: stamp the one a launch runs on, so
 * a default run is recorded in history too, not only a picked one.
 */
export function recordLaunchedModel(root: string, runId: string, stepIdx: number | null): void {
  if (stepIdx === null) { return; }
  try {
    const state = RunStateStore.load(root, runId);
    const rec = state?.steps[stepIdx];
    if (!state || !rec) { return; }
    const opts = stepModelOptionsFor(readYaml(root), state, stepIdx);
    const model = pickAgentModel(opts, rec.chosenModel);
    if (!opts.models || !model || rec.chosenModel === model) { return; }
    saveRun(root, chooseStepModel({ state, stepIdx, models: opts.models, model }), state);
  } catch {
    // Not an agent with models, or its default is not among them: nothing to record.
  }
}

/**
 * Put a launch's feedback on the step it runs, for the prompt to point at:
 * the text the agent gets is the step's `feedback` in the run file, and the
 * history says what it was. Returns where to read it, or `null` when the run
 * or step cannot be found — the caller must not launch without the feedback.
 *
 * Replaces `.aidlc/runs/<id>.feedback.md`, a file outside the run state that
 * lingered untracked (or was swept into a feature commit) after the run; an
 * old one is removed here.
 */
export function recordLaunchedFeedback(
  root: string, runId: string, stepIdx: number | null, feedback: string,
): { file: string; stepIdx: number; step: string } | null {
  try {
    fs.rmSync(path.join(RunStateStore.dir(root), `${runId}.feedback.md`), { force: true });
    const state = RunStateStore.load(root, runId);
    if (!state) { return null; }
    const idx = stepIdx ?? state.currentStepIdx;
    const rec = state.steps[idx];
    if (!rec) { return null; }
    const next = recordLaunchFeedback({ state, stepIdx: idx, feedback });
    if (next !== state) { saveRun(root, next, state); }
    const file = path.relative(root, RunStateStore.file(root, runId)).split(path.sep).join('/');
    return { file, stepIdx: idx, step: rec.name ?? rec.agent };
  } catch {
    return null;
  }
}

/**
 * The runner a launch of this step runs on: the agent's own, unless the model
 * picked on the card names another (`copilot:mai-code-2`). `default` (Claude)
 * when the step cannot be found — the launch it guards was Claude-only before.
 */
export function launchRunnerFor(root: string, runId: string, stepIdx: number | null): string {
  try {
    const state = RunStateStore.load(root, runId);
    if (!state) { return 'default'; }
    const idx = stepIdx ?? state.currentStepIdx;
    const rec = state.steps[idx];
    const doc = readYaml(root);
    const agent = doc?.agents.find((a) => a.id === rec?.agent);
    if (!agent) { return 'default'; }
    const agentRunner = typeof agent.runner === 'string' && agent.runner.trim() ? agent.runner.trim() : 'default';
    const choice = pickAgentModel(stepModelOptionsFor(doc, state, idx), rec?.chosenModel);
    return parseModelChoice(choice, agentRunner).runner;
  } catch {
    return 'default';
  }
}

/**
 * The `--model` a Run with Claude launch passes, taken from the agent that owns
 * the step — the same model the unattended runner uses. Without it the
 * terminal runs the user's session default, so a `sonnet` step ran on Opus.
 * `undefined` (no flag)
 * for an agent that names no model, a choice on another runner, or a launch
 * we cannot pin to a step.
 */
export function launchModelFor(root: string, runId: string, stepIdx: number | null): string | undefined {
  try {
    const state = RunStateStore.load(root, runId);
    if (!state) { return undefined; }
    const rec = state.steps[stepIdx ?? state.currentStepIdx];
    const agentId = rec?.agent;
    const doc = readYaml(root);
    const agent = doc?.agents.find((a) => a.id === agentId);
    if (!agent) { return undefined; }
    const agentRunner = typeof agent.runner === 'string' && agent.runner.trim() ? agent.runner.trim() : 'default';
    const choice = pickAgentModel(stepModelOptionsFor(doc, state, stepIdx ?? state.currentStepIdx), rec?.chosenModel);
    const { runner, model } = parseModelChoice(choice, agentRunner);
    if (runner !== 'default') { return undefined; }
    const providers = doc?.providers as Record<string, ProviderConfig> | undefined;
    return claudeModelArg(model, providerAliases(providers, 'default'));
  } catch {
    return undefined;
  }
}

// ── openRunState ─────────────────────────────────────────────────────────

export async function openRunStateCommand(runIdArg?: string): Promise<void> {
  const root = requireRoot('Open Run State');
  if (!root) { return; }
  const runId = await resolveRunId(root, runIdArg);
  if (!runId) { return; }
  const file = RunStateStore.file(root, runId);
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc, { preview: false });
}

// ── deleteRun ────────────────────────────────────────────────────────────

export async function deleteRunCommand(
  runIdArg?: string,
  /** When true, skip the VS Code confirm dialog (the webview already showed an
   * inline ConfirmModal). Always false for command-palette invocations. */
  skipConfirm = false,
): Promise<void> {
  const root = requireRoot('Delete Run');
  if (!root) { return; }
  const runId = await resolveRunId(root, runIdArg);
  if (!runId) { return; }
  if (!skipConfirm) {
    const choice = await vscode.window.showWarningMessage(
      `Delete run "${runId}"? The state JSON is removed; produced artifacts on disk are kept.`,
      { modal: false },
      'Delete', 'Cancel',
    );
    if (choice !== 'Delete') { return; }
  }
  RunStateStore.delete(root, runId);
  void vscode.window.showInformationMessage(`Deleted run "${runId}".`);
}

// ── deleteEpic ───────────────────────────────────────────────────────────

/**
 * Delete an epic. Always removes the live run-state JSON
 * (`.aidlc/runs/<runId>.json`) when the epic has one. When `deleteFolder` is
 * true, ALSO removes the epic's on-disk folder `<state.root>/<epicId>`
 * (state.json, inputs.json, and every reviewed artifact) — irreversible, so
 * the webview gates that flag behind a type-to-confirm dialog.
 *
 * `epicId` is the folder name (equals the runId for pipeline-scaffolded
 * epics). We recompute the folder from `state.root` on the host rather than
 * trusting a webview-supplied path, and refuse anything that isn't a direct
 * child of the epics root.
 */
export async function deleteEpicCommand(
  epicId: string,
  runId?: string,
  deleteFolder = false,
  /** Webview already showed its own confirm dialog — skip the VS Code one. */
  skipConfirm = false,
): Promise<void> {
  const root = requireRoot('Delete Epic');
  if (!root) { return; }
  if (!epicId) { return; }

  const epicsBase = path.resolve(root, epicsRoot(root, readYaml(root)));
  const epicDir = path.resolve(epicsBase, epicId);
  if (path.dirname(epicDir) !== epicsBase) {
    void vscode.window.showErrorMessage(
      `AIDLC: refusing to delete "${epicId}" — not a valid epic folder under ${path.relative(root, epicsBase) || epicsBase}.`,
    );
    return;
  }
  const rel = path.relative(root, epicDir) || epicDir;

  if (!skipConfirm) {
    const detail = deleteFolder
      ? `Delete epic "${epicId}"? This removes the run state AND permanently deletes the folder ${rel} (state, inputs, and all artifacts). This cannot be undone.`
      : `Delete epic "${epicId}"? The run state is removed; the folder ${rel} and its artifacts are kept.`;
    const choice = await vscode.window.showWarningMessage(detail, { modal: true }, 'Delete');
    if (choice !== 'Delete') { return; }
  }

  if (runId) { RunStateStore.delete(root, runId); }
  if (deleteFolder) {
    try {
      fs.rmSync(epicDir, { recursive: true, force: true });
    } catch (err) {
      void vscode.window.showErrorMessage(
        `AIDLC: removed run state but failed to delete folder ${rel} — ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }
  void vscode.window.showInformationMessage(
    deleteFolder
      ? `Deleted epic "${epicId}" and its folder.`
      : `Deleted epic "${epicId}" (folder kept).`,
  );
}

// ── verifyRun ────────────────────────────────────────────────────────────

/**
 * Read-only drift check: re-validate every step's recorded `artifactsProduced`
 * against the current filesystem (existence + the same `produces_contains`
 * markers the gate applied). Surfaces drift as a warning toast listing the
 * affected steps; reports a clean bill of health otherwise.
 */
export async function verifyRunCommand(runIdArg?: string): Promise<void> {
  const root = requireRoot('Verify Run');
  if (!root) { return; }
  const runId = await resolveRunId(root, runIdArg);
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { void vscode.window.showWarningMessage(`Run "${runId}" not found.`); return; }
  const pipeline = loadPipeline(root, state.pipelineId);
  if (!pipeline) {
    void vscode.window.showErrorMessage(
      `Run "${runId}" references pipeline "${state.pipelineId}" which is no longer in workspace.yaml.`,
    );
    return;
  }

  const report = verifyRun({ state, pipeline, workspaceRoot: root });
  if (report.ok) {
    void vscode.window.showInformationMessage(
      `✅ No drift — ${report.checked} step(s) with artifacts verified for run "${runId}".`,
    );
    return;
  }

  const lines = report.drift.map((d) => {
    const parts: string[] = [];
    if (d.missing.length > 0) { parts.push(`missing: ${d.missing.join(', ')}`); }
    if (d.missingMarkers.length > 0) { parts.push(`content: ${d.missingMarkers.join(', ')}`); }
    return `• step ${d.stepIdx} (${d.label}) — ${parts.join('; ')}`;
  });
  void vscode.window.showWarningMessage(
    `⚠ Drift in ${report.drift.length} of ${report.checked} step(s) for run "${runId}".`,
    { modal: true, detail: lines.join('\n') },
  );
}

// ── runReport ────────────────────────────────────────────────────────────

/**
 * Render the run history as Markdown and open it in a new editor tab (with a
 * side-by-side preview when the Markdown preview command is available). A PO
 * can copy it straight into a PR description or status update.
 */
export async function runReportCommand(runIdArg?: string): Promise<void> {
  const root = requireRoot('Run Report');
  if (!root) { return; }
  const runId = await resolveRunId(root, runIdArg);
  if (!runId) { return; }

  const state = RunStateStore.load(root, runId);
  if (!state) { void vscode.window.showWarningMessage(`Run "${runId}" not found.`); return; }
  const pipeline = loadPipeline(root, state.pipelineId);

  const md = renderRunReport({ state, pipeline: pipeline ?? undefined });
  const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
  await vscode.window.showTextDocument(doc, { preview: false });
  // Best-effort: open the rendered preview beside the source. Ignored when the
  // built-in markdown preview extension isn't present.
  try {
    await vscode.commands.executeCommand('markdown.showPreviewToSide', doc.uri);
  } catch {
    // no-op — the raw markdown editor is enough on its own.
  }
}

// ── shared helpers ───────────────────────────────────────────────────────

function currentStepStatus(s: RunState): string {
  return s.steps[s.currentStepIdx]?.status ?? 'unknown';
}

/**
 * Pick the step index a gate command should operate on. DAG pipelines may
 * have several active steps at once, so the webview / status-bar caller
 * passes an explicit stepIdx; sequential callers (command palette) leave it
 * undefined and we fall back to `state.currentStepIdx`, or to the first
 * step matching the expected status when that primary cursor doesn't.
 */
function resolveStepIdx(
  state: RunState,
  explicit: number | undefined,
  expectedStatus: string,
): number {
  if (typeof explicit === 'number' && Number.isInteger(explicit)
    && explicit >= 0 && explicit < state.steps.length) {
    return explicit;
  }
  if (state.steps[state.currentStepIdx]?.status === expectedStatus) {
    return state.currentStepIdx;
  }
  const match = state.steps.findIndex((s) => s.status === expectedStatus);
  return match >= 0 ? match : state.currentStepIdx;
}

function notifyStepTransition(root: string, next: RunState, prevIdx: number): void {
  if (next.status === 'completed') {
    void vscode.window.showInformationMessage(
      `Pipeline "${next.pipelineId}" completed for run "${next.runId}". 🎉`,
    );
    return;
  }
  const step = next.steps[next.currentStepIdx];
  if (next.currentStepIdx === prevIdx) {
    // Same step — must be awaiting_review
    void vscode.window.showInformationMessage(
      `Step "${stepDisplayName(step)}" produced its artifacts. Awaiting your review — open the epic to approve or reject.`,
    );
    return;
  }
  // Advanced
  void vscode.window.showInformationMessage(
    `Advanced to step "${stepDisplayName(step)}". ${howToWorkStep(root, step.agent, next.runId)}`,
  );
}

function surfaceRunError(err: unknown): void {
  if (err instanceof PipelineRunError) {
    if (err.missing && err.missing.length > 0) {
      void vscode.window.showErrorMessage(
        `${err.message}\nMissing: ${err.missing.join(', ')}`,
      );
      return;
    }
    void vscode.window.showErrorMessage(err.message);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  void vscode.window.showErrorMessage(`AIDLC: ${msg}`);
}
