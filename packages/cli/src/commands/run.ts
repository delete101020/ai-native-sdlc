import * as fs from 'fs';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  WorkspaceLoader,
  RunStateStore,
  startRun,
  markStepDone,
  approveStep,
  rejectStep,
  rerunStep,
  rerunApprovedStep,
  dirtyUpstreamOf,
  requestStepUpdate,
  checkBudget,
  verifyRun,
  renderRunReport,
  runAutoReview,
  submitAutoReviewVerdict,
  PipelineRunError,
  RUN_ID_PATTERN,
  runExecLoop,
  type ExecOutcome,
  type ExecHooks,
  type RunState,
  type PipelineConfig,
  CODING_MODEL,
  stepLabel,
} from '@aidlc/core';
import { resolveWorkspaceRoot } from '../workspaceRoot';
import { info, setQuiet } from '../output';
import {
  requireRun,
  requirePipeline,
  requirePipelineForRun,
  requireStepIdx,
  printRunSummary,
  saveRunState,
  resolveContext,
  collectOption,
  loadAgentSkills,
  formatSkillsList,
} from '../runHelpers';

export function registerRun(program: Command): void {
  const cmd = program
    .command('run')
    .description('Manage pipeline runs');

  // ── start ──────────────────────────────────────────────────────────────────
  cmd
    .command('start <pipelineId>')
    .description('Start a new pipeline run')
    .option('--id <runId>',          'run id (default: <pipeline>-<timestamp>)')
    .option('--context <pairs>',     'context key=value pairs (repeatable; each may be comma-separated)', collectOption, [])
    .option('--context-file <path>', 'read context from a JSON object or key=value lines file')
    .action((pipelineId: string, opts: { id?: string; context?: string[]; contextFile?: string }, actionCmd: Command) => {
      const root     = resolveWorkspaceRoot(actionCmd);
      const runId    = opts.id ?? `${pipelineId}-${Date.now()}`;
      const context  = resolveContext(opts);

      if (!RUN_ID_PATTERN.test(runId)) {
        console.error(chalk.red(`Invalid run id "${runId}" — use letters, digits, dots, dashes, underscores.`));
        process.exit(1);
      }

      if (RunStateStore.load(root, runId)) {
        console.error(chalk.red(`Run "${runId}" already exists. Use a different --id.`));
        process.exit(1);
      }

      const { pipeline } = requirePipeline(root, pipelineId);

      let state;
      try {
        state = startRun({ runId, pipeline, context });
      } catch (err) {
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }

      RunStateStore.save(root, state);
      console.log(chalk.green('✔') + ` Started run ${chalk.bold(runId)}`);
      printRunSummary(state);
      const first = state.steps[0];
      if (first) {
        console.log(chalk.dim(`  Current step: ${chalk.bold(stepLabel(first))} — awaiting_work`));
        console.log(chalk.dim(`  When done: aidlc run mark-done ${runId}`));
      }
    });

  // ── mark-done ──────────────────────────────────────────────────────────────
  cmd
    .command('mark-done <runId>')
    .description('Mark the current step done (validates produces paths, runs auto-review, then advances or awaits review)')
    .action(async (runId: string, _opts: unknown, actionCmd: Command) => {
      const root     = resolveWorkspaceRoot(actionCmd);
      const state    = requireRun(root, runId);
      const pipeline = requirePipelineForRun(root, state);

      let next;
      try {
        next = markStepDone({ state, pipeline, workspaceRoot: root });
      } catch (err) {
        if (err instanceof PipelineRunError && err.missing?.length) {
          console.error(chalk.red('Missing artifacts — step not marked done:'));
          for (const m of err.missing) { console.error(chalk.dim(`  ✘ ${m}`)); }
          console.error(chalk.dim('\nProduce the files above, then retry: aidlc run mark-done ' + runId));
        } else {
          console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        }
        process.exit(1);
      }

      const stale = dirtyUpstreamOf({ state, pipeline, stepIdx: state.currentStepIdx });
      for (const d of stale) {
        console.log(chalk.yellow(
          `⚠ upstream step ${d.stepIdx} ("${d.step}") is dirty — "${d.dirty.byStep}" ` +
          'was rerun after it finished. This step\'s input may be out of date.',
        ));
      }

      saveRunState(root, next, state);
      const prevStatus = state.steps[state.currentStepIdx].status;
      const step = next.steps[state.currentStepIdx];

      // An `auto_review` step lands here, not on a verdict: markStepDone only
      // moves it to awaiting_auto_review. Nothing else in the CLI drives the
      // validator, so mark-done runs it — otherwise a hand-driven run parks
      // there forever while the message claims it advanced.
      if (step.status === 'awaiting_auto_review') {
        await driveAutoReview(root, runId, next);
        return;
      }

      if (step.status === prevStatus) {
        // Idempotent no-op: step was already marked done in this revision.
        console.log(chalk.dim(`• Step "${stepLabel(step)}" is already ${step.status} — nothing to do.`));
      } else if (step.status === 'awaiting_review') {
        console.log(chalk.cyan('✔') + ` Step "${stepLabel(step)}" is now ${chalk.cyan('awaiting_review')}`);
        console.log(chalk.dim(`  Approve: aidlc run approve ${runId}`));
        console.log(chalk.dim(`  Reject:  aidlc run reject ${runId} --reason "..."`));
      } else {
        console.log(chalk.green('✔') + ` Step "${stepLabel(step)}" approved, advancing…`);
        printRunSummary(next);
      }
    });

  // ── approve ────────────────────────────────────────────────────────────────
  cmd
    .command('approve <runId>')
    .description('Approve the current awaiting_review step')
    .option('--comment <text>', 'Optional comment recorded on the step')
    .action((runId: string, opts: { comment?: string }, actionCmd: Command) => {
      const root     = resolveWorkspaceRoot(actionCmd);
      const state    = requireRun(root, runId);
      const pipeline = requirePipelineForRun(root, state);

      let next;
      try {
        next = approveStep({ state, pipeline });
      } catch (err) {
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }

      // Attach comment to the approved step record if supplied
      if (opts.comment) {
        next.steps[state.currentStepIdx].feedback = opts.comment;
      }

      saveRunState(root, next, state);
      const approvedStep = state.steps[state.currentStepIdx];
      console.log(chalk.green('✔') + ` Approved "${stepLabel(approvedStep)}"`);
      printRunSummary(next);

      if (next.status === 'completed') {
        console.log(chalk.green('🎉 Run completed — all steps approved.'));
      }
    });

  // ── reject ─────────────────────────────────────────────────────────────────
  cmd
    .command('reject <runId>')
    .description(
      'Reject the current awaiting_review step.\n' +
      '  Without --to the work stays on this step (then `run rerun`). With --to it goes\n' +
      '  back to an earlier step: that step reopens with the reason as its feedback and\n' +
      '  the steps after it reset to pending. Mirrors the extension\'s "Send back to step N".',
    )
    .requiredOption('--reason <text>', 'Why the step was rejected')
    .option('--to <step>', 'Earlier step to send the work back to (0-based index, step name or agent id)')
    .action((runId: string, opts: { reason: string; to?: string }, actionCmd: Command) => {
      const root  = resolveWorkspaceRoot(actionCmd);
      const state = requireRun(root, runId);
      // Passed so an `optional` step's rejection settles instead of parking
      // the run on it, and so a send-back on a DAG resets only descendants.
      const pipeline = requirePipelineForRun(root, state);
      const idx = state.currentStepIdx;

      // rejectStep quietly treats a target at or after the rejected step as
      // in place; refuse it here so a typo doesn't drop the send-back.
      let targetIdx: number | undefined;
      if (opts.to !== undefined) {
        targetIdx = requireStepIdx(state, opts.to);
        if (targetIdx >= idx) {
          console.error(chalk.red(
            `--to must name a step before the rejected one (${idx}:${stepLabel(state.steps[idx])}), got ${targetIdx}:${stepLabel(state.steps[targetIdx])}.`,
          ));
          process.exit(1);
        }
      }

      let next;
      try {
        next = rejectStep({ state, reason: opts.reason, targetIdx, pipeline });
      } catch (err) {
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }

      saveRunState(root, next, state);
      const step = state.steps[idx];
      if (targetIdx !== undefined) {
        const target = next.steps[targetIdx];
        console.log(chalk.red('✘') + ` Rejected "${stepLabel(step)}" — sent back to "${stepLabel(target)}" (rev ${target.revision})`);
        console.log(chalk.dim(`  Reason: ${opts.reason}`));
        console.log(chalk.dim(`  When done: aidlc run mark-done ${runId}`));
        printRunSummary(next);
        return;
      }
      console.log(chalk.red('✘') + ` Rejected "${stepLabel(step)}"`);
      console.log(chalk.dim(`  Reason: ${opts.reason}`));
      console.log(chalk.dim(`  Rerun:  aidlc run rerun ${runId} [--feedback "..."]`));
    });

  // ── rerun ──────────────────────────────────────────────────────────────────
  cmd
    .command('rerun <runId>')
    .description('Retry a rejected step (bumps revision, resets to awaiting_work)')
    .option('--feedback <text>', 'Notes for the next attempt (stored on the step)')
    .option('--step <idx>', '0-based step index (default: the run\'s current step)')
    .action((runId: string, opts: { feedback?: string; step?: string }, actionCmd: Command) => {
      const root  = resolveWorkspaceRoot(actionCmd);
      const state = requireRun(root, runId);
      // The cursor is not always on the rejection any more: a run that walked
      // past an `optional` step's rejection points at the work it moved on to,
      // so redoing that step has to name it.
      const stepIdx = opts.step === undefined ? undefined : Number(opts.step);
      if (stepIdx !== undefined && !Number.isInteger(stepIdx)) {
        console.error(chalk.red(`--step must be an integer, got "${opts.step}"`));
        process.exit(1);
      }

      let next;
      try {
        next = rerunStep({ state, feedback: opts.feedback, stepIdx });
      } catch (err) {
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }

      saveRunState(root, next, state);
      const step = next.steps[stepIdx ?? next.currentStepIdx];
      console.log(chalk.yellow('↺') + ` Rerunning "${stepLabel(step)}" (rev ${step.revision})`);
      if (opts.feedback) { console.log(chalk.dim(`  Feedback: ${opts.feedback}`)); }
      console.log(chalk.dim(`  When done: aidlc run mark-done ${runId}`));
    });

  // ── request-update ───────────────────────────────────────────────────────────
  cmd
    .command('request-update <runId> <step>')
    .description(
      'Reopen an already-approved step for changes (bumps revision, resets downstream).\n' +
      '  <step> can be a 0-based index or an agent id. Mirrors the extension\'s "Request update".',
    )
    .option('--feedback <text>', 'Notes for the next attempt (stored on the step)')
    .action((runId: string, step: string, opts: { feedback?: string }, actionCmd: Command) => {
      const root     = resolveWorkspaceRoot(actionCmd);
      const state    = requireRun(root, runId);
      const pipeline = requirePipelineForRun(root, state);
      const stepIdx  = requireStepIdx(state, step);

      let next;
      try {
        next = requestStepUpdate({ state, pipeline, stepIdx, feedback: opts.feedback });
      } catch (err) {
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }

      saveRunState(root, next, state);
      const target = next.steps[stepIdx];
      console.log(chalk.yellow('↻') + ` Reopened "${stepLabel(target)}" for update (rev ${target.revision})`);
      if (opts.feedback) { console.log(chalk.dim(`  Feedback: ${opts.feedback}`)); }
      console.log(chalk.dim(`  When done: aidlc run mark-done ${runId}`));
      printRunSummary(next);
    });

  // ── redo ───────────────────────────────────────────────────────────────────
  cmd
    .command('redo <runId> <step>')
    .description(
      'Rerun an already-approved step, KEEPING what was built on top of it.\n' +
      '  Approved steps downstream stay approved and are marked dirty — still done,\n' +
      '  but done against an input that has since changed. Use request-update instead\n' +
      '  when the change invalidates them and they must be redone from scratch.\n' +
      '  <step> can be a 0-based index or an agent id.',
    )
    .option('--feedback <text>', 'Notes for the next attempt (stored on the step)')
    .action((runId: string, step: string, opts: { feedback?: string }, actionCmd: Command) => {
      const root     = resolveWorkspaceRoot(actionCmd);
      const state    = requireRun(root, runId);
      const pipeline = requirePipelineForRun(root, state);
      const stepIdx  = requireStepIdx(state, step);

      let next;
      try {
        next = rerunApprovedStep({ state, pipeline, stepIdx, feedback: opts.feedback });
      } catch (err) {
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }

      saveRunState(root, next, state);
      const target = next.steps[stepIdx];
      console.log(chalk.yellow('↺') + ` Rerunning "${stepLabel(target)}" (rev ${target.revision})`);
      if (opts.feedback) { console.log(chalk.dim(`  Feedback: ${opts.feedback}`)); }

      const marked = next.steps.filter((st) => st.dirty?.byStepIdx === stepIdx);
      if (marked.length > 0) {
        console.log(chalk.yellow(`  ⚠ ${marked.length} approved step(s) downstream kept and marked dirty:`));
        for (const m of marked) {
          console.log(chalk.dim(`      ${m.stepIdx}. ${stepLabel(m)}`));
        }
        console.log(chalk.dim('    They still count as done. Redo each one to clear its mark.'));
      }
      console.log(chalk.dim(`  When done: aidlc run mark-done ${runId}`));
      printRunSummary(next);
    });

  // ── delete ─────────────────────────────────────────────────────────────────
  cmd
    .command('delete <runId>')
    .description('Delete a run state file')
    .option('--force', 'Skip confirmation for running/active runs')
    .action((runId: string, opts: { force?: boolean }, actionCmd: Command) => {
      const root  = resolveWorkspaceRoot(actionCmd);
      const state = requireRun(root, runId);

      if (state.status === 'running' && !opts.force) {
        console.error(chalk.yellow(`Run "${runId}" is still running. Use --force to delete anyway.`));
        process.exit(1);
      }

      RunStateStore.delete(root, runId);
      console.log(chalk.green('✔') + ` Deleted run ${chalk.bold(runId)}`);
    });

  // ── open ───────────────────────────────────────────────────────────────────
  cmd
    .command('open <runId>')
    .description('Print the run state JSON (pipe into jq, open in editor, etc.)')
    .option('--path', 'Print the file path only instead of the JSON content')
    .action((runId: string, opts: { path?: boolean }, actionCmd: Command) => {
      const root  = resolveWorkspaceRoot(actionCmd);
      const state = requireRun(root, runId);

      if (opts.path) {
        console.log(RunStateStore.file(root, runId));
        return;
      }
      console.log(JSON.stringify(state, null, 2));
    });

  // ── exec ───────────────────────────────────────────────────────────────────
  cmd
    .command('exec <runId>')
    .description(
      'Execute the current step by spawning the claude CLI, then auto-advance.\n' +
      '  Streams output live. Stops at human_review steps unless --auto-approve.\n' +
      '  Exit codes: 0 completed (or stopped at --until), 2 paused on a gate\n' +
      '  (awaiting review / rejected / sent back max_send_backs times / no code\n' +
      '  change after a send-back or a batch / max_batches / pause_between_batches /\n' +
      '  budget / stopped), 1 error (a step that ran\n' +
      '  past its timeout_minutes included). --require-complete maps any\n' +
      '  non-completed outcome to 1 for CI gating.\n' +
      '  Ctrl+C once: stop after the running step. Twice: stop it now.',
    )
    .option('--until <step>',     'Stop after this step completes (index or agent id)')
    .option('--auto-approve',     'Also auto-approve human_review steps without pausing')
    .option('--require-complete', 'Exit 1 unless the run reaches completed (for CI gating)')
    .option('--json',             'Suppress decorative output; print a final JSON summary to stdout (claude stream goes to stderr)')
    .option('--message <text>',   'Override the user message sent to claude (default: context pairs)')
    .option('--dry-run',          'Print the assembled prompt without spawning claude')
    .option('--skill <id>',       'On steps that offer alternative skills (default_skill), run this one')
    .option('--allow-dirty',      'Autopilot: start on top of uncommitted changes (e.g. a step killed mid-run)')
    .action(async (runId: string, opts: {
      until?: string; autoApprove?: boolean; requireComplete?: boolean; json?: boolean; message?: string; dryRun?: boolean;
      skill?: string; allowDirty?: boolean;
    }, actionCmd: Command) => {
      const root = resolveWorkspaceRoot(actionCmd);
      // In --json mode decorative stdout is silenced so the only thing on stdout
      // is the final summary object — pipe it straight into jq.
      if (opts.json) { setQuiet(true); }
      const outcome = await execLoop(root, runId, opts);
      const code = execExitCode(outcome, !!opts.requireComplete);
      if (opts.json) {
        const final = RunStateStore.load(root, runId);
        process.stdout.write(JSON.stringify(execSummary(runId, outcome, code, final), null, 2) + '\n');
      }
      process.exit(code);
    });

  // ── verify ─────────────────────────────────────────────────────────────────
  cmd
    .command('verify <runId>')
    .description('Re-check each step\'s recorded artifacts still exist (and pass produces_contains). Read-only drift check.')
    .option('--json', 'Output the drift report as JSON (exit 1 still signals drift)')
    .action((runId: string, opts: { json?: boolean }, actionCmd: Command) => {
      const root     = resolveWorkspaceRoot(actionCmd);
      const state    = requireRun(root, runId);
      const pipeline = requirePipelineForRun(root, state);

      const report = verifyRun({ state, pipeline, workspaceRoot: root });

      if (opts.json) {
        console.log(JSON.stringify({ runId, ...report }, null, 2));
        if (!report.ok) { process.exit(1); }
        return;
      }

      if (report.ok) {
        console.log(chalk.green('✔') + ` No drift — ${report.checked} step(s) with artifacts verified.`);
        return;
      }

      console.error(chalk.red('✘') + ` Drift detected in ${report.drift.length} of ${report.checked} step(s):`);
      for (const d of report.drift) {
        console.error(chalk.yellow(`\n  Step ${d.stepIdx} (${stepLabel(state.steps[d.stepIdx] ?? d)}) — ${d.status}`));
        for (const m of d.missing)        { console.error(chalk.dim(`    ✘ missing file:   ${m}`)); }
        for (const m of d.missingMarkers) { console.error(chalk.dim(`    ✘ missing content: ${m}`)); }
      }
      process.exit(1);
    });

  // ── report ─────────────────────────────────────────────────────────────────
  cmd
    .command('report <runId>')
    .description('Render the run history as Markdown (steps, revisions, durations, reject reasons, cost).')
    .option('--format <fmt>', 'Output format: md (default) | json', 'md')
    .option('--output <file>', 'Write to a file instead of stdout')
    .action((runId: string, opts: { format?: string; output?: string }, actionCmd: Command) => {
      const root     = resolveWorkspaceRoot(actionCmd);
      const state    = requireRun(root, runId);
      const pipeline = requirePipelineForRun(root, state);

      const fmt = (opts.format ?? 'md').toLowerCase();
      let out: string;
      if (fmt === 'json') {
        out = JSON.stringify(state, null, 2);
      } else if (fmt === 'md' || fmt === 'markdown') {
        out = renderRunReport({ state, pipeline });
      } else {
        console.error(chalk.red(`Unknown --format "${opts.format}". Use "md" or "json".`));
        process.exit(1);
        return;
      }

      if (opts.output) {
        fs.writeFileSync(opts.output, out, 'utf8');
        console.log(chalk.green('✔') + ` Wrote report to ${opts.output}`);
      } else {
        console.log(out);
      }
    });
}

// ── Exec internals ────────────────────────────────────────────────────────────

// The exec loop itself now lives in @aidlc/core (`runExecLoop`) so the VS Code
// extension can drive runs too. This file only maps the engine's I/O hooks
// back to the CLI's chalk output + exit codes.

/**
 * 0 = run completed (or deliberately stopped at --until, or before an
 * `attended` step); 2 = paused on a gate
 * (awaiting human review / rejected / budget); 1 = error. --require-complete
 * collapses every non-`completed` outcome to 1 so naive `cmd && next` chains
 * fail when the pipeline didn't finish.
 */
function execExitCode(outcome: ExecOutcome, requireComplete: boolean): number {
  if (outcome.kind === 'error') { return 1; }
  if (outcome.kind === 'completed') { return 0; }
  if (outcome.kind === 'dry_run') { return 0; } // a preview, never a CI failure
  if (requireComplete) { return 1; }
  if (outcome.kind === 'until' || outcome.kind === 'attended') { return 0; }
  return 2; // awaiting_review | rejected | stalled | budget_pause | batch_pause | cancelled
}

/** Machine-readable result of an exec run, printed under `--json`. */
function execSummary(runId: string, outcome: ExecOutcome, exitCode: number, state: RunState | null) {
  const steps = (state?.steps ?? []).map((s, idx) => ({
    idx,
    agent: s.agent,
    status: s.status,
    revision: s.revision,
    costUsd: s.costUsd ?? null,
  }));
  const totalCostUsd = steps.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
  return {
    runId,
    outcome: outcome.kind,
    exitCode,
    runStatus: state?.status ?? null,
    currentStepIdx: state?.currentStepIdx ?? null,
    totalCostUsd: totalCostUsd || null,
    steps,
  };
}

async function execLoop(
  root: string,
  runId: string,
  opts: {
    until?: string; autoApprove?: boolean; json?: boolean; message?: string; dryRun?: boolean; skill?: string;
    allowDirty?: boolean;
  },
): Promise<ExecOutcome> {
  // Resolve --until against the initial state (keeps the CLI's nice not-found
  // error + exit). The engine reloads state each iteration on its own.
  const initialState = requireRun(root, runId);
  const untilIdx = opts.until !== undefined ? requireStepIdx(initialState, opts.until) : -1;

  // In --json mode claude's stream goes to stderr so stdout stays clean for
  // the final summary object.
  const claudeOut = opts.json ? process.stderr : process.stdout;

  // Ctrl+C is ours while the loop runs: the agent is spawned in a process
  // group of its own, so the terminal's SIGINT reaches only this process. The
  // first one lets the running step finish; the second stops it now.
  let cancelRequested = false;
  const stopNow = new AbortController();
  const onSigint = (): void => {
    if (!cancelRequested) {
      cancelRequested = true;
      console.error(chalk.yellow('\n⏹  Stopping after the running step finishes. Press Ctrl+C again to stop it now.'));
    } else if (!stopNow.signal.aborted) {
      console.error(chalk.yellow('\n⏹  Stopping the running step now…'));
      stopNow.abort();
    } else {
      process.exit(130);
    }
  };
  process.on('SIGINT', onSigint);
  try {
    return await runExecLoop(
      root,
      runId,
      {
        untilIdx, autoApprove: opts.autoApprove, message: opts.message, dryRun: opts.dryRun, skill: opts.skill,
        allowDirty: opts.allowDirty,
        shouldCancel: () => cancelRequested,
        signal: stopNow.signal,
      },
      cliExecHooks(runId, claudeOut),
    );
  } finally {
    process.off('SIGINT', onSigint);
  }
}

/**
 * Run the current step's `auto_review` validator and submit its verdict.
 *
 * {@link markStepDone} decides *that* a validator is due and stops at
 * `awaiting_auto_review`; it never runs one. The exec loop drives that half
 * from core, but a hand-driven run had nothing to — so the step sat there
 * while mark-done printed "auto-approved, advancing…". This is the missing
 * half, and it is why mark-done is idempotent on `awaiting_auto_review`:
 * running it again retries a validator that failed to load.
 *
 * Exit codes mirror `run exec`: 2 when the verdict parks the run on a gate,
 * 1 when the validator itself could not run, so CI reads a rejected artifact
 * as a failure rather than a success.
 */
async function driveAutoReview(root: string, runId: string, state: RunState): Promise<void> {
  const pipeline = requirePipelineForRun(root, state);
  const step = state.steps[state.currentStepIdx];
  console.log(chalk.bold(`
🔍 Auto-review: "${stepLabel(step)}"`));

  let verdict;
  try {
    verdict = await runAutoReview({ workspaceRoot: root, state, pipeline });
  } catch (err) {
    // Config-level failure — a missing or unloadable runner. Validator-internal
    // errors never land here; runAutoReview turns those into a reject verdict.
    console.error(chalk.red(`Auto-review could not run — ${err instanceof Error ? err.message : String(err)}`));
    console.error(chalk.dim(`  Fix the runner, then retry: aidlc run mark-done ${runId}`));
    process.exit(1);
  }

  let next: RunState;
  try {
    next = submitAutoReviewVerdict({ state, pipeline, verdict });
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
  saveRunState(root, next, state);

  if (verdict.decision === 'reject') {
    console.log(chalk.red('✘') + ' Auto-review rejected' + chalk.dim(` — ${verdict.reason}`));
    console.log(chalk.dim(`  Fix the issue, then: aidlc run rerun ${runId} [--feedback "..."]`));
    printRunSummary(next);
    process.exit(2);
  }

  console.log(chalk.green('✔') + ' Auto-review passed' + chalk.dim(` — ${verdict.reason}`));
  const after = next.steps[state.currentStepIdx];
  if (after.status === 'awaiting_review') {
    console.log(chalk.cyan('✔') + ` Step "${stepLabel(after)}" is now ${chalk.cyan('awaiting_review')}`);
    console.log(chalk.dim(`  Approve: aidlc run approve ${runId}`));
    console.log(chalk.dim(`  Reject:  aidlc run reject ${runId} --reason "..."`));
  }
  printRunSummary(next);
}

/**
 * Map the core engine's I/O hooks back to the CLI's chalk output — the exact
 * lines the inline loop printed before `runExecLoop` was extracted into core.
 */
function cliExecHooks(runId: string, claudeOut: NodeJS.WriteStream): ExecHooks {
  const sep = (): void => info(chalk.dim('─'.repeat(60)));
  return {
    onOutput: (chunk) => claudeOut.write(chunk),
    onErrorOutput: (chunk) => process.stderr.write(chalk.dim(chunk)),

    onRunCompleted: () => info(chalk.green('\n🎉 Run completed — all steps approved.')),
    onRunFailed: (reason) => console.error(chalk.red(`\n${reason}`)),
    onPreflightNote: (message) => info(chalk.yellow(`⚠  ${message}`)),

    onStepStart: (e) => {
      info(chalk.bold(`\n▶  Step ${e.stepIdx}: ${e.label}`) + chalk.dim(` (rev ${e.revision})`));
      info(chalk.dim(`   skills: ${e.skills.join(', ')}  model: ${e.model ?? CODING_MODEL}`));
      if (e.context) { info(chalk.dim(`   context: ${e.context}`)); }
      // A dirty upstream does not stop the step — `dirty` means done — so the
      // only thing left to do about it is say so before the work is built.
      for (const d of e.dirtyUpstream ?? []) {
        info(chalk.yellow(
          `   ⚠ upstream step ${d.stepIdx} ("${d.step}") is dirty: ` +
          `"${d.byStep}" was rerun after it finished, so this step may be ` +
          'building on output that is out of date.',
        ));
      }
      sep();
    },
    onStepResult: (e) => {
      sep();
      if (e.status === 'awaiting_auto_review') {
        info(chalk.cyan(`\n✔  Step "${e.label}" done — auto-review pending.`));
      } else if (e.status === 'awaiting_review') {
        info(chalk.cyan(`\n✔  Step "${e.label}" done — awaiting review.`));
      } else {
        info(chalk.green(`\n✔  Step "${e.label}" approved.`));
      }
      if (typeof e.costUsd === 'number') { info(chalk.dim(`   cost: $${e.costUsd.toFixed(4)}`)); }
    },
    onStepFailed: (e) => {
      if (e.missing?.length) {
        console.error(chalk.red('\n✘  Step completed but missing expected artifacts:'));
        for (const m of e.missing) { console.error(chalk.dim(`   ✘ ${m}`)); }
        console.error(chalk.dim('\n   Produce the files above, then: aidlc run mark-done ' + runId));
      } else {
        console.error(chalk.red(`\n✘  ${e.message ?? `Step "${e.label}" failed.`}`));
        console.error(chalk.dim('   Fix the issue then retry: aidlc run exec ' + runId));
      }
    },

    onAwaitingReview: (e) => {
      info(chalk.cyan(`\n⏸  Step "${e.label}" is awaiting human review.`));
      info(chalk.dim(`  Approve: aidlc run approve ${e.runId}`));
      info(chalk.dim(`  Reject:  aidlc run reject ${e.runId} --reason "..."`));
    },
    onRejected: (e) => {
      info(chalk.red(`\n✘  Step "${e.label}" was rejected.`));
      info(chalk.dim(`  Rerun: aidlc run rerun ${e.runId} [--feedback "..."]`));
    },
    onStepStopped: (e) => {
      info(chalk.yellow(`\n⏹  Stopped "${e.label}" mid-step (rev ${e.revision}). It is still awaiting work.`));
      info(chalk.dim('  Anything it half-wrote is still in the working tree — check git status.'));
      info(chalk.dim(`  Resume: aidlc run exec ${e.runId}`));
    },
    onCancelled: () => info(chalk.yellow('\n⏹  Stopped after the step that was running.')),
    onStalled: (e) => {
      info(chalk.yellow(`\n⏸  ${e.reason}`));
      info(chalk.dim(`  What it was asked, and what it did: aidlc run report ${e.runId}`));
      info(chalk.dim(`  Then make the change and: aidlc run mark-done ${e.runId} — or try again: aidlc run exec ${e.runId}`));
    },
    onBatchDone: (e) => {
      sep();
      info(chalk.cyan(`\n↻  Batch ${e.batch} of "${e.label}" done — starting the next in a fresh session.`));
      if (typeof e.costUsd === 'number') { info(chalk.dim(`   cost: $${e.costUsd.toFixed(4)}`)); }
    },
    onBatchPause: (e) => {
      info(chalk.cyan(`\n⏸  Batch ${e.batch} of "${e.label}" done; pausing (pause_between_batches).`));
      if (e.report) { info(chalk.dim(`  Progress: ${e.report}`)); }
      info(chalk.dim(`  Next batch: aidlc run exec ${e.runId}`));
    },
    onStepSkipped: (e) => {
      info(chalk.yellow(`\n⤳  Step "${e.label}" was rejected — carrying on.`) +
        chalk.dim(` ${e.reason}`));
      info(chalk.dim(`  Want it back? aidlc run rerun ${e.runId} --step ${e.stepIdx}`));
    },

    onStepBypassed: (e) => {
      info(chalk.dim(`\n⤳  Not running "${e.label}" — the run does not need it here. Running "${e.nextLabel}" instead.`));
    },
    onAutoReviewStart: (e) => info(chalk.bold(`\n🔍  Auto-review: "${e.label}"`)),
    onAutoReviewResult: (e) => {
      if (e.decision === 'pass') {
        info(chalk.green('✔  Auto-review passed') + chalk.dim(` — ${e.reason}`));
      } else if (e.sentBackTo) {
        const to = e.sentBackTo;
        info(chalk.yellow(`↩  Auto-review rejected — sent back to "${to.label}" (rev ${to.revision}, ` +
          `send-back ${to.count} of ${to.max})`) + chalk.dim(` — ${e.reason}`));
      } else {
        info(chalk.red('✘  Auto-review rejected') + chalk.dim(` — ${e.reason}`));
        info(chalk.dim(`  Fix the issue, then: aidlc run rerun ${e.runId} [--feedback "..."]`));
      }
    },
    onAutoApproved: (e) => info(chalk.green(`✔  Auto-approved "${e.label}" (--auto-approve)`)),

    onBudget: (e) => {
      // A spend figure that mixes measured cost with an estimate, or that is
      // missing steps entirely, has to say so — otherwise the user reads a
      // partial total as the bill (docs/design/MULTI_PROVIDER_ALIGNMENT.md P0/D5).
      const caveats: string[] = [];
      if (e.estimated && e.estimated > 0) { caveats.push(`$${e.estimated.toFixed(4)} estimated`); }
      if (e.blindSteps && e.blindSteps > 0) {
        caveats.push(`${e.blindSteps} step${e.blindSteps !== 1 ? 's' : ''} reported no cost`);
      }
      const note = caveats.length ? ` (${caveats.join('; ')})` : '';
      const approx = caveats.length ? '≥ ' : '';

      if (!e.ok) {
        const scope = e.exceeded === 'step' ? 'per-step' : 'total';
        info(chalk.yellow(`\n⚠  Budget exceeded (${scope}): spent ${approx}$${e.spent.toFixed(4)}, limit $${e.limit.toFixed(2)}.${note}`));
        if (e.onExceed !== 'fail') {
          info(chalk.dim(`  Paused. Raise the budget in workspace.yaml or resume: aidlc run exec ${e.runId}`));
        }
      } else {
        info(chalk.dim(`  budget: ${approx}$${e.spent.toFixed(4)} / $${e.limit.toFixed(2)}${note}`));
      }
    },

    onUntilStop: (e) => info(chalk.dim(`\nStopped at step ${e.untilIdx} as requested.`)),

    onAttendedStep: (e) => info(chalk.dim(`\nStopped before step ${e.stepIdx + 1} · ${e.label} — a person runs it.`)),

    onDryRunPreview: (e) => {
      const layers = [
        e.inlined.persona ? 'persona' : null,
        e.inlined.instructions ? 'project instructions' : null,
        `skills: ${e.skills}`,
      ].filter(Boolean).join(' + ');
      info(chalk.bold(`\n── System prompt (${layers}) ──`));
      info(chalk.dim(e.skillText));
      info(chalk.bold('\n── User message ───────────────────────────────────────'));
      info(e.userMessage || chalk.dim('(empty)'));
      info(chalk.bold('\n── Env vars ───────────────────────────────────────────'));
      for (const [k, v] of Object.entries(e.env)) {
        const masked = k.toLowerCase().includes('key') || k.toLowerCase().includes('token') ? '***' : v;
        info(chalk.dim(`  ${k}=${masked}`));
      }
      info();
    },
  };
}

