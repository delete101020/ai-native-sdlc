/**
 * Workspace commands exposed by the extension host:
 *   aidlcNative.showWorkspaceConfig — load .aidlc/workspace.yaml + dump parsed config
 *                               to the Output channel.
 *   aidlcNative.initWorkspace       — scaffold a starter workspace.yaml + sample
 *                               skill so the user has something to load.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { setTimeout } from 'timers';

import {
  claudeConfigEnv,
  WorkspaceLoader,
  WorkspaceNotFoundError,
  WorkspaceParseError,
  WorkspaceValidationError,
  WORKSPACE_DIR,
  WORKSPACE_FILENAME,
  stepAgentId,
  refreshWorkspaceCommands,
  RunStateStore,
} from '@aidlc/core';

import {
  addSkillCommand,
  addAgentCommand,
  addPipelineCommand,
  generateFromRecipeCommand,
} from './wizards';
import { WorkspaceWebview } from './workspaceWebview';
import { PresetStore } from './presetStore';
import {
  savePresetCommand,
  savePresetInlineCommand,
  applyPresetCommand,
  deletePresetCommand,
} from './presetWizards';
import { loadAllBuiltinPresets, BUILTIN_WORKFLOWS } from './builtinPresets';
import { installWorkflowGlobalsCommand } from './installWorkflowGlobalsCommand';
import { uninstallWorkflowGlobalsCommand } from './uninstallWorkflowGlobalsCommand';
import { readYaml } from './yamlIO';
import { execRunToCompletion } from './execRun';
import { agentActivity, type AgentStopReason } from './agentActivity';
import { StandardPickerWebview } from './standardPickerWebview';
import { startEpicCommand, editEpicDescriptionCommand, changeEpicWorkflowCommand } from './epicWizard';
import { analyzeRequirementsCommand } from './requirementWizard';
import { registerAskCommand } from './askCommand';
import { insertDemoEpicCommand } from './demoEpic';
import { loadDemoProjectCommand } from './demoProject';
import { migrateEpicStateFiles } from './epicsList';
import {
  startPipelineRunCommand,
  markStepDoneCommand,
  undoStepDoneCommand,
  rerunApprovedStepCommand,
  approveStepCommand,
  rejectStepCommand,
  rerunStepCommand,
  runAutoReviewCommand,
  retryAutoReviewCommand,
  verifyRunCommand,
  runReportCommand,
  openRunStateCommand,
  deleteRunCommand,
  deleteEpicCommand,
  recordLaunchedSkill,
  recordLaunchedModel,
  recordLaunchedFeedback,
  launchModelFor,
  launchRunnerFor,
} from './runCommands';

/**
 * Sentinel `workflowId` value that `aidlcNative.initWorkspace` accepts to mean
 * "scaffold an empty workspace, no preset". Used by the webview's
 * InitWorkflowModal — it sends this when the user picks the Empty option,
 * so the host knows to skip the native QuickPick (since the React modal
 * already collected the choice).
 */
const EMPTY_WORKSPACE_SENTINEL = '__empty__';

/**
 * Build the starter workspace.yaml. Minimal scaffold — no placeholder agents
 * or skills. The 8 built-in workflows are auto-injected into the panel from
 * the extension's bundled presets; the user applies whichever fits their
 * stack, or adds their own via the wizards.
 */
function sampleWorkspaceYaml(workspaceName: string): string {
  // Quote the name to handle spaces, dashes, and unicode safely. js-yaml
  // would handle this on round-trip but we hand-write the template here.
  const escapedName = workspaceName.replace(/"/g, '\\"');
  return `version: "1.0"
name: "${escapedName}"

agents: []

skills: []

environment: {}

slash_commands: []

sidebar:
  views:
    - type: agents-list
    - type: skills-list
`;
}

/**
 * Follow a dispatched agent terminal for as long as it lives, so the panel can
 * say "agent running" instead of offering *Mark step done* the moment the step
 * opens.
 *
 * Three things end an entry, and none of them is reliable alone:
 *
 *  - the shell reporting that the command finished, which is exact but needs
 *    shell integration;
 *  - the terminal closing, which always fires but only when the user gets
 *    round to closing it;
 *  - the step transitioning (handled in `runCommands.saveRun`) — if the run
 *    moved on, whatever was running is no longer what we are waiting for.
 *
 * The registry's own age limit is the fourth, for the case where none of the
 * above ever happens. Listeners are torn down as soon as they fire, so a long
 * session does not accumulate one pair per launch.
 */
function trackAgentRun(
  terminal: vscode.Terminal,
  runId: string,
  command: string,
  stepIdx: number | null = null,
): void {
  agentActivity.begin({
    runId,
    stepIdx,
    command,
    startedAt: Date.now(),
    tracked: false,
  });

  const subs: vscode.Disposable[] = [];
  const finish = (how: { reason: AgentStopReason; exitCode?: number }) => {
    // Only this dispatch's entry: a parallel sibling may have an agent of its
    // own still working, and this terminal closing says nothing about it.
    // Kept as a stop rather than dropped, so the sidebar can say this step is
    // now waiting on the user.
    agentActivity.stop(runId, stepIdx, how);
    for (const s of subs) { s.dispose(); }
    subs.length = 0;
  };

  // `onDidEndTerminalShellExecution` landed in VS Code 1.93 and the manifest
  // still declares ^1.85 — absent it, the terminal-close signal carries alone.
  const onEnd = vscode.window.onDidEndTerminalShellExecution;
  if (typeof onEnd === 'function') {
    subs.push(
      onEnd((e) => {
        // The terminal is created fresh per dispatch and runs exactly one
        // command, so matching on the terminal is enough to identify it.
        if (e.terminal === terminal) { finish({ reason: 'exited', exitCode: e.exitCode }); }
      }),
    );
  }
  subs.push(
    vscode.window.onDidCloseTerminal((t) => {
      if (t === terminal) { finish({ reason: 'closed' }); }
    }),
  );
}

export function registerV2WorkspaceCommands(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): { disposables: vscode.Disposable[]; presetStore: PresetStore } {
  const showCmd = vscode.commands.registerCommand(
    'aidlcNative.showWorkspaceConfig',
    () => showWorkspaceConfig(output),
  );

  const initCmd = vscode.commands.registerCommand(
    'aidlcNative.initWorkspace',
    (workflowId?: unknown) =>
      initWorkspace(output, context, typeof workflowId === 'string' ? workflowId : undefined),
  );

  const openGettingStartedCmd = vscode.commands.registerCommand(
    'aidlcNative.openGettingStarted',
    () => openGettingStartedGuide(context),
  );

  const askCmd = registerAskCommand(context);

  const addSkillCmd = vscode.commands.registerCommand(
    'aidlcNative.addSkill',
    () => addSkillCommand(),
  );

  const addAgentCmd = vscode.commands.registerCommand(
    'aidlcNative.addAgent',
    () => addAgentCommand(),
  );

  const addPipelineCmd = vscode.commands.registerCommand(
    'aidlcNative.addPipeline',
    () => addPipelineCommand(),
  );

  const generateFromRecipeCmd = vscode.commands.registerCommand(
    'aidlcNative.generateFromRecipe',
    () => generateFromRecipeCommand(),
  );

  const openBuilderCmd = vscode.commands.registerCommand(
    'aidlcNative.openBuilder',
    () => WorkspaceWebview.show(context.extensionUri, 'builder'),
  );

  // Preset library — single store instance shared across all preset commands
  // and the Builder panel. User templates live in `<project>/.aidlc/templates/`
  // (project-scoped, committable). Built-ins are loaded from the extension.
  const presetStore = new PresetStore();
  presetStore.setBuiltinLoader(() => loadAllBuiltinPresets(context.extensionPath));

  const savePresetCmd = vscode.commands.registerCommand(
    'aidlcNative.savePreset',
    () => savePresetCommand(presetStore),
  );

  const savePresetInlineCmd = vscode.commands.registerCommand(
    'aidlcNative.savePresetInline',
    (draft?: unknown) => {
      if (!draft || typeof draft !== 'object') { return; }
      const d = draft as Record<string, unknown>;
      void savePresetInlineCommand(presetStore, {
        id: typeof d.id === 'string' ? d.id : '',
        name: typeof d.name === 'string' ? d.name : '',
        description: typeof d.description === 'string' ? d.description : '',
      });
    },
  );

  const applyPresetCmd = vscode.commands.registerCommand(
    'aidlcNative.applyPreset',
    (presetId?: unknown, skipConfirm?: unknown) =>
      applyPresetCommand(
        presetStore,
        context.extensionPath,
        typeof presetId === 'string' ? presetId : undefined,
        skipConfirm === true,
      ),
  );

  const deletePresetCmd = vscode.commands.registerCommand(
    'aidlcNative.deletePreset',
    () => deletePresetCommand(presetStore),
  );

  const installWorkflowGlobalsCmd = vscode.commands.registerCommand(
    'aidlcNative.installWorkflowGlobals',
    () => installWorkflowGlobalsCommand(context.extensionPath, output),
  );

  const uninstallWorkflowGlobalsCmd = vscode.commands.registerCommand(
    'aidlcNative.uninstallWorkflowGlobals',
    () => uninstallWorkflowGlobalsCommand(context.extensionPath, output),
  );

  const migrateEpicsCmd = vscode.commands.registerCommand(
    'aidlcNative.migrateEpics',
    async () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) {
        void vscode.window.showWarningMessage('AIDLC: open a project folder first.');
        return;
      }
      const report = migrateEpicStateFiles(root);
      const parts: string[] = [];
      if (report.migrated.length > 0) {
        parts.push(`migrated ${report.migrated.length}`);
      }
      if (report.backfilled.length > 0) {
        parts.push(`backfilled ${report.backfilled.length}`);
      }
      if (report.skipped.length > 0) {
        parts.push(`skipped ${report.skipped.length}`);
      }
      if (report.errors.length > 0) {
        parts.push(`${report.errors.length} error(s)`);
      }
      if (parts.length === 0) {
        void vscode.window.showInformationMessage('AIDLC: no epics to migrate.');
        return;
      }
      const summary = `AIDLC migration — ${parts.join(', ')}.`;
      const blockers: string[] = [];
      const skippedByReason = new Map<string, string[]>();
      for (const s of report.skipped) {
        const list = skippedByReason.get(s.reason) ?? [];
        list.push(s.epicId);
        skippedByReason.set(s.reason, list);
      }
      for (const [reason, ids] of skippedByReason) {
        const head = ids.slice(0, 3).join(', ');
        const more = ids.length > 3 ? `, +${ids.length - 3} more` : '';
        blockers.push(`${reason} (${head}${more})`);
      }
      if (report.errors.length > 0) {
        blockers.push(
          `${report.errors[0].epicId}: ${report.errors[0].reason}`,
        );
      }

      if (blockers.length > 0) {
        const detail = blockers.join('\n• ');
        void vscode.window.showWarningMessage(
          `${summary}\n• ${detail}`,
          { modal: false },
        );
      } else {
        void vscode.window.showInformationMessage(summary);
      }
    },
  );

  const startEpicCmd = vscode.commands.registerCommand(
    'aidlcNative.startEpic',
    () => startEpicCommand(),
  );

  // The Epics panel edits a description inline; this is the same edit for when
  // the panel is not open. Takes an optional epic id so a caller that already
  // knows which epic (a tree item, another command) skips the picker.
  const editEpicDescriptionCmd = vscode.commands.registerCommand(
    'aidlcNative.editEpicDescription',
    (epicId?: string) => editEpicDescriptionCommand(typeof epicId === 'string' ? epicId : undefined),
  );

  // Swapping the whole workflow, as opposed to editing one step. Core refuses
  // the moment a step has moved, so this is a no-op on anything but a freshly
  // created epic — which is exactly when the recipe usually turns out wrong.
  const changeEpicWorkflowCmd = vscode.commands.registerCommand(
    'aidlcNative.changeEpicWorkflow',
    (epicId?: string) => changeEpicWorkflowCommand(typeof epicId === 'string' ? epicId : undefined),
  );
  const analyzeRequirementsCmd = vscode.commands.registerCommand(
    'aidlcNative.analyzeRequirements',
    () => analyzeRequirementsCommand(context.extensionPath),
  );

  // GH-69 P3: pick the SDLC compliance standard for this workspace (webview).
  const selectStandardCmd = vscode.commands.registerCommand(
    'aidlcNative.selectStandard',
    () => StandardPickerWebview.show(context.extensionUri),
  );

  const openEpicsListCmd = vscode.commands.registerCommand(
    'aidlcNative.openEpicsList',
    () => WorkspaceWebview.show(context.extensionUri, 'epics'),
  );

  // Stage 6 from the palette. A signal arrives while you are doing something
  // else, which is exactly when hunting for the Epics view is friction.
  const reportSignalCmd = vscode.commands.registerCommand(
    'aidlcNative.reportSignal',
    () => WorkspaceWebview.triggerReportSignal(context.extensionUri),
  );

  const insertDemoEpicCmd = vscode.commands.registerCommand(
    'aidlcNative.insertDemoEpic',
    () => insertDemoEpicCommand(),
  );

  const loadDemoProjectCmd = vscode.commands.registerCommand(
    'aidlcNative.loadDemoProject',
    (mode?: unknown) =>
      loadDemoProjectCommand(
        mode === 'reseed' || mode === 'open-as-is' ? mode : undefined,
      ),
  );

  // Reuses an existing terminal if one is open so the user doesn't end up
  // with a stack of Claude REPLs after multiple clicks.
  //
  // Why we wait for shell integration instead of an immediate sendText:
  // some users have heavy `.zshrc` setups (oh-my-zsh update prompt,
  // direnv, nvm, asdf) that read stdin during init. A naked sendText
  // races those — `claude` lands in the wrong input buffer and never
  // actually runs, leaving the user staring at the rc-script prompt
  // wondering what happened. Shell integration's onDidChange fires
  // exactly when the prompt is ready, so executeCommand lands cleanly.
  /**
   * Ensure .claude/commands/*.md files exist so slash commands don't fail with
   * "command not found". Uses the two-layer command model to generate both the
   * backbone dispatcher and shortcut commands. Idempotent — skips existing files.
   * (GH-73 Problem A)
   */
  /**
   * Make sure every slash command this workspace declares has a file behind it,
   * before we hand one to Claude.
   *
   * This used to write only the canonical two-layer set (`/intent`, `/spec`, …).
   * But the button below sends the name from `slash_commands` in
   * workspace.yaml, which for a built-in workflow is namespaced
   * (`/ai-native-full-intent`) — a name nothing ever wrote a file for unless
   * the preset had been applied from the panel. Launching it printed
   * "Unknown command" and the step could not be started at all.
   *
   * Provisioning from the pipelines actually declared covers both, and heals a
   * workspace set up by an older build or by `aidlc preset apply` on the next
   * click. Idempotent — existing files are never overwritten.
   */
  function ensureCommandFiles(root: string): void {
    try {
      // Always emits the two-layer set, even for a workspace whose pipelines are
      // all hand-authored: the backbone dispatcher is what makes an unknown
      // pipeline runnable at all.
      refreshWorkspaceCommands(context.extensionPath, root, readYaml(root));
    } catch (err) {
      // Log but don't fail — command files might already exist or permission
      // issues are rare in a workspace root.
      console.warn('[ensureCommandFiles]', err);
    }
  }

  /**
   * Send a slash command + carried feedback to the Claude REPL. Used by
   * the "Update with feedback" button on awaiting_work steps that have a
   * non-empty `feedback` field (cascade reject blame OR rerun feedback).
   *
   * Always creates a fresh terminal for the run to ensure a Claude REPL
   * is actually running (GH-73 Problem B). Never reuses an existing terminal
   * because it might be at a shell prompt, causing silent failures. Bakes the
   * prompt into the `claude '<prompt>'` one-shot launch command so it executes
   * immediately on boot. Single-quote-escaped via `'\''` POSIX trick.
   *
   * Before running, ensures .claude/commands/*.md files exist (GH-73 Problem A).
   */
  const runWithFeedbackCmd = vscode.commands.registerCommand(
    'aidlcNative.runStepWithFeedback',
    (slashCommand?: unknown, runId?: unknown, feedback?: unknown, stepIdx?: unknown) => {
      const slash = typeof slashCommand === 'string' ? slashCommand.trim() : '';
      const id = typeof runId === 'string' ? runId.trim() : '';
      const fb = typeof feedback === 'string' ? feedback.trim() : '';
      // Which step the panel launched. A DAG can have several steps open at
      // once, so an entry that names none leaves every sibling looking busy.
      const step = typeof stepIdx === 'number' && Number.isInteger(stepIdx) ? stepIdx : null;
      if (!slash || !id) { return; }

      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) { return; }

      // The feedback goes on the step in the run file, and the prompt points
      // at it — never into the command line, where a long or multi-line text
      // is cut at the first newline (or by the shell's own quoting).
      let prompt = `${slash} ${id}`;
      if (fb) {
        const at = recordLaunchedFeedback(root, id, step, fb);
        if (!at) {
          void vscode.window.showErrorMessage(
            `Could not record the feedback on run "${id}", so the step was not launched. Reload the run and try again.`,
          );
          return;
        }
        prompt += ` — Update the artifact per the feedback of step ${at.stepIdx + 1} ("${at.step}"): ` +
          `the "feedback" field of steps[${at.stepIdx}] in ${at.file}. Read it before anything else.`;
      }

      recordLaunchedSkill(root, id, step, slash);
      recordLaunchedModel(root, id, step);

      // A model picked on another runner (`copilot:mai-code-2`) is not Claude's
      // to run: opening a Claude terminal would quietly put the step on Claude.
      // That runner has no interactive launch here, so the step runs headless
      // through the exec loop, just this one step — the feedback recorded
      // above reaches it the same way a rerun's does. The runs watcher redraws
      // the panel as it goes.
      const runner = launchRunnerFor(root, id, step);
      if (runner !== 'default') {
        const state = RunStateStore.load(root, id);
        const untilIdx = step ?? state?.currentStepIdx;
        void execRunToCompletion(root, id, { autoApprove: false, untilIdx }, () => undefined);
        return;
      }

      ensureCommandFiles(root);

      // GH-73 Problem B: Always create fresh terminal; never reuse existing
      // one since it might be at shell prompt, not Claude REPL.
      const TERMINAL_NAME = 'AIDLC · Claude';
      const cwd = fs.existsSync(root) ? root : undefined;
      const terminal = vscode.window.createTerminal({
        name: TERMINAL_NAME,
        cwd,
        iconPath: new vscode.ThemeIcon('rocket'),
        location: vscode.TerminalLocation.Panel,
        env: {
          DISABLE_AUTO_UPDATE: 'true',
          DISABLE_UPDATE_PROMPT: 'true',
          // Pin the Claude account when the user runs more than one; empty
          // (and so invisible) for a single-account machine.
          ...claudeConfigEnv(),
        },
      });
      terminal.show(false);

      // POSIX single-quote escape: the only risky character in single-
      // quoted strings is the single quote itself, replaced with '\''.
      const escaped = prompt.replace(/'/g, "'\\''");
      // The step's own model, so a `sonnet` step does not run on whatever the
      // session defaults to. Quoted: a pinned id like `claude-opus-5-5[1m]`
      // would otherwise be read as a glob.
      const model = launchModelFor(root, id, step);
      const modelFlag = model ? ` --model '${model.replace(/'/g, "'\\''")}'` : '';
      const oneShot = `claude${modelFlag} '${escaped}'`;

      // From here on the UI knows this step has an agent on it. Registered
      // before the command is sent, so even an immediate failure has an entry
      // to clear rather than leaving a half-started dispatch untracked.
      trackAgentRun(terminal, id, prompt, step);

      let sent = false;
      const integ = vscode.window.onDidChangeTerminalShellIntegration((e) => {
        if (e.terminal === terminal && e.shellIntegration && !sent) {
          sent = true;
          e.shellIntegration.executeCommand(oneShot);
          // Shell integration is up, so the end of this command will be
          // reported — the UI can say "running" and mean it.
          agentActivity.markTracked(id, step);
          integ.dispose();
        }
      });
      // Fallback for shells without integration — same 2s window as
      // openClaudeTerminal. addNewLine=true so claude actually launches.
      setTimeout(() => {
        if (!sent) {
          sent = true;
          terminal.sendText(oneShot, true);
          integ.dispose();
        }
      }, 2000);
    },
  );

  const openClaudeTerminalCmd = vscode.commands.registerCommand(
    'aidlcNative.openClaudeTerminal',
    () => {
      const TERMINAL_NAME = 'AIDLC · Claude';
      const existing = vscode.window.terminals.find((t) => t.name === TERMINAL_NAME);
      if (existing) { existing.show(false); return; }
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const cwd = root && fs.existsSync(root) ? root : undefined;
      const terminal = vscode.window.createTerminal({
        name: TERMINAL_NAME,
        cwd,
        // Inherit user's default shell + their full rc init. Forcing
        // /bin/zsh skipped some users' login shell config (chsh) so we
        // let VS Code pick.
        iconPath: new vscode.ThemeIcon('rocket'),
        location: vscode.TerminalLocation.Panel,
        env: {
          // oh-my-zsh's weekly update check is an INTERACTIVE Y/n
          // prompt. It blocks .zshrc from finishing, which means shell
          // integration never installs, and our sendText fallback
          // ends up answering the prompt instead of running `claude`.
          // Disable update auto-check for this terminal only so init
          // completes cleanly. Users still see updates in their other
          // terminals.
          DISABLE_AUTO_UPDATE: 'true',
          DISABLE_UPDATE_PROMPT: 'true',
          // Same account pin as the run-step terminal above.
          ...claudeConfigEnv(),
        },
      });
      terminal.show(false);

      let sent = false;
      const integ = vscode.window.onDidChangeTerminalShellIntegration((e) => {
        if (e.terminal === terminal && e.shellIntegration && !sent) {
          sent = true;
          e.shellIntegration.executeCommand('claude');
          integ.dispose();
        }
      });
      // Fallback for shells without integration (custom shells, or
      // VS Code shellIntegration disabled in settings). 2s is enough
      // for typical .zshrc init; more than that and the user can run
      // `claude` themselves.
      setTimeout(() => {
        if (!sent) {
          sent = true;
          terminal.sendText('claude', true);
          integ.dispose();
        }
      }, 2000);
    },
  );

  // Pipeline run commands (phase 1 orchestrator).
  const startRunCmd = vscode.commands.registerCommand(
    'aidlcNative.startPipelineRun',
    (pipelineId?: unknown) =>
      startPipelineRunCommand(typeof pipelineId === 'string' ? pipelineId : undefined),
  );
  const toStepIdx = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) ? v : undefined;
  const markStepDoneCmd = vscode.commands.registerCommand(
    'aidlcNative.markStepDone',
    (runId?: unknown, stepIdx?: unknown) =>
      markStepDoneCommand(typeof runId === 'string' ? runId : undefined, toStepIdx(stepIdx)),
  );
  const undoStepDoneCmd = vscode.commands.registerCommand(
    'aidlcNative.undoStepDone',
    (runId?: unknown, stepIdx?: unknown) =>
      undoStepDoneCommand(typeof runId === 'string' ? runId : undefined, toStepIdx(stepIdx)),
  );
  const rerunApprovedStepCmd = vscode.commands.registerCommand(
    'aidlcNative.rerunApprovedStep',
    (runId?: unknown, stepIdx?: unknown, feedback?: unknown) =>
      rerunApprovedStepCommand(
        typeof runId === 'string' ? runId : undefined,
        toStepIdx(stepIdx),
        typeof feedback === 'string' ? feedback : undefined,
      ),
  );
  const approveStepCmd = vscode.commands.registerCommand(
    'aidlcNative.approveStep',
    (runId?: unknown, stepIdx?: unknown) =>
      approveStepCommand(typeof runId === 'string' ? runId : undefined, toStepIdx(stepIdx)),
  );
  const rejectStepCmd = vscode.commands.registerCommand(
    'aidlcNative.rejectStep',
    (runId?: unknown, stepIdx?: unknown) =>
      rejectStepCommand(typeof runId === 'string' ? runId : undefined, toStepIdx(stepIdx)),
  );
  const rerunStepCmd = vscode.commands.registerCommand(
    'aidlcNative.rerunStep',
    (runId?: unknown, stepIdx?: unknown) =>
      rerunStepCommand(typeof runId === 'string' ? runId : undefined, toStepIdx(stepIdx)),
  );
  const runAutoReviewCmd = vscode.commands.registerCommand(
    'aidlcNative.runAutoReview',
    (runId?: unknown, stepIdx?: unknown) =>
      runAutoReviewCommand(typeof runId === 'string' ? runId : undefined, toStepIdx(stepIdx)),
  );
  const retryAutoReviewCmd = vscode.commands.registerCommand(
    'aidlcNative.retryAutoReview',
    (runId?: unknown, stepIdx?: unknown) =>
      retryAutoReviewCommand(typeof runId === 'string' ? runId : undefined, toStepIdx(stepIdx)),
  );
  const verifyRunCmd = vscode.commands.registerCommand(
    'aidlcNative.verifyRun',
    (runId?: unknown) => verifyRunCommand(typeof runId === 'string' ? runId : undefined),
  );
  const runReportCmd = vscode.commands.registerCommand(
    'aidlcNative.runReport',
    (runId?: unknown) => runReportCommand(typeof runId === 'string' ? runId : undefined),
  );
  const openRunStateCmd = vscode.commands.registerCommand(
    'aidlcNative.openRunState',
    (runId?: unknown) => openRunStateCommand(typeof runId === 'string' ? runId : undefined),
  );
  const deleteRunCmd = vscode.commands.registerCommand(
    'aidlcNative.deleteRun',
    (runId?: unknown, skipConfirm?: unknown) =>
      deleteRunCommand(
        typeof runId === 'string' ? runId : undefined,
        skipConfirm === true,
      ),
  );
  const deleteEpicCmd = vscode.commands.registerCommand(
    'aidlcNative.deleteEpic',
    async (epicId?: unknown, runId?: unknown, deleteFolder?: unknown, skipConfirm?: unknown) => {
      await deleteEpicCommand(
        typeof epicId === 'string' ? epicId : '',
        typeof runId === 'string' ? runId : undefined,
        deleteFolder === true,
        skipConfirm === true,
      );
      // Deleting the epic folder removes files the watchers are registered on
      // rather than changing them, and a recursive directory removal does not
      // reliably emit a delete event per file — so the panel kept showing an
      // epic whose folder was already gone. Refresh from the mutation itself
      // instead of waiting for a watcher that may never fire.
      WorkspaceWebview.refreshCurrent();
    },
  );

  return {
    disposables: [
      showCmd,
      initCmd,
      openGettingStartedCmd,
      askCmd,
      addSkillCmd,
      addAgentCmd,
      addPipelineCmd,
      generateFromRecipeCmd,
      openBuilderCmd,
      openClaudeTerminalCmd,
      runWithFeedbackCmd,
      savePresetCmd,
      savePresetInlineCmd,
      applyPresetCmd,
      deletePresetCmd,
      installWorkflowGlobalsCmd,
      uninstallWorkflowGlobalsCmd,
      migrateEpicsCmd,
      startEpicCmd,
      editEpicDescriptionCmd,
      changeEpicWorkflowCmd,
      analyzeRequirementsCmd,
      selectStandardCmd,
      openEpicsListCmd,
      reportSignalCmd,
      insertDemoEpicCmd,
      loadDemoProjectCmd,
      startRunCmd,
      markStepDoneCmd,
      undoStepDoneCmd,
      rerunApprovedStepCmd,
      approveStepCmd,
      rejectStepCmd,
      rerunStepCmd,
      runAutoReviewCmd,
      retryAutoReviewCmd,
      verifyRunCmd,
      runReportCmd,
      openRunStateCmd,
      deleteRunCmd,
      deleteEpicCmd,
    ],
    presetStore,
  };
}

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * Require a workspace folder. If none is open, show a warning that points
 * the user back to the sidebar's Open Project flow. We don't surface a
 * folder picker here because Init / Apply / Save commands are explicitly
 * scoped to the *currently active* project — switching projects is its
 * own action (sidebar ⇄ button or "Switch Project" command).
 */
function requireWorkspaceRoot(): string | undefined {
  const root = getWorkspaceRoot();
  if (!root) {
    void vscode.window.showWarningMessage(
      'AIDLC: Open a project first — this command targets the currently active workspace folder.',
    );
    return undefined;
  }
  return root;
}

async function showWorkspaceConfig(output: vscode.OutputChannel): Promise<void> {
  const root = requireWorkspaceRoot();
  if (!root) { return; }

  try {
    const loaded = WorkspaceLoader.load(root);

    output.clear();
    output.appendLine(`✓ Loaded ${loaded.configPath}`);
    output.appendLine('');
    output.appendLine(`name:    ${loaded.config.name}`);
    output.appendLine(`version: ${loaded.config.version}`);
    output.appendLine('');

    output.appendLine(`agents (${loaded.config.agents.length}):`);
    for (const a of loaded.config.agents) {
      output.appendLine(`  - ${a.id}  [${a.runner}]  → skills: ${a.skills.join(', ')}`);
    }
    output.appendLine('');

    output.appendLine(`skills (${loaded.config.skills.length}):`);
    for (const s of loaded.config.skills) {
      const src = s.builtin ? 'builtin' : (s.path ?? '(no source)');
      const status = loaded.skills.has(s.id) ? '✓' : '✗';
      output.appendLine(`  ${status} ${s.id}  → ${src}`);
    }
    output.appendLine('');

    output.appendLine(`slash_commands (${loaded.config.slash_commands.length}):`);
    for (const c of loaded.config.slash_commands) {
      const target = 'agent' in c ? `agent ${c.agent}` : `pipeline ${c.pipeline}`;
      output.appendLine(`  ${c.name}  → ${target}`);
    }
    output.appendLine('');

    output.appendLine(`pipelines (${loaded.config.pipelines.length}):`);
    for (const p of loaded.config.pipelines) {
      const stepLabels = p.steps.map(stepAgentId).join(' → ');
      output.appendLine(`  ${p.id}: ${stepLabels}  (on_failure: ${p.on_failure})`);
    }
    output.appendLine('');

    if (loaded.config.state) {
      output.appendLine(`state:`);
      output.appendLine(`  entity: ${loaded.config.state.entity}`);
      output.appendLine(`  root:   ${loaded.config.state.root}`);
    }

    if (loaded.config.sidebar?.views.length) {
      output.appendLine(`sidebar.views (${loaded.config.sidebar.views.length}):`);
      for (const v of loaded.config.sidebar.views) {
        output.appendLine(`  - ${v.type}${'label' in v && v.label ? ` (${v.label})` : ''}`);
      }
    }

    output.appendLine('');
    output.appendLine('— resolved environment —');
    const env = loaded.envResolver.resolveLayered(loaded.config.environment, undefined);
    for (const [k, v] of Object.entries(env)) {
      const masked = /KEY|TOKEN|SECRET|PASSWORD/i.test(k) && v ? '***' : v || '(empty)';
      output.appendLine(`  ${k} = ${masked}`);
    }

    output.show(true);
    void vscode.window.showInformationMessage(
      `AIDLC workspace loaded: ${loaded.config.agents.length} agent(s), ${loaded.config.skills.length} skill(s).`,
    );
  } catch (err) {
    handleLoadError(err, output);
  }
}

function handleLoadError(err: unknown, output: vscode.OutputChannel): void {
  if (err instanceof WorkspaceNotFoundError) {
    void vscode.window
      .showWarningMessage(
        `No \`.aidlc/${WORKSPACE_FILENAME}\` found. Initialize one?`,
        'Initialize',
      )
      .then((choice) => {
        if (choice === 'Initialize') {
          void vscode.commands.executeCommand('aidlcNative.initWorkspace');
        }
      });
    return;
  }
  if (err instanceof WorkspaceValidationError) {
    output.clear();
    output.appendLine(`✗ ${err.message}`);
    output.appendLine('');
    output.appendLine('Issues:');
    for (const i of err.issues) {
      output.appendLine(`  ${i.path.join('.') || '<root>'}: ${i.message}`);
    }
    output.show(true);
    void vscode.window.showErrorMessage(
      'AIDLC workspace.yaml has validation errors. See AIDLC output channel.',
    );
    return;
  }
  if (err instanceof WorkspaceParseError) {
    void vscode.window.showErrorMessage(`AIDLC: ${err.message}`);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  output.appendLine(`✗ Unexpected error: ${msg}`);
  output.show(true);
  void vscode.window.showErrorMessage(`AIDLC: failed to load workspace — ${msg}`);
}

async function initWorkspace(
  output: vscode.OutputChannel,
  context: vscode.ExtensionContext,
  /**
   * Pre-selected workflow id. When supplied (webview's `InitWorkflowModal`
   * already prompted the user), skip the VS Code QuickPick and apply
   * directly. Sentinel value `'__empty__'` means the user explicitly chose
   * "Empty workspace" in the modal — scaffold an empty `workspace.yaml`
   * without showing the picker.
   */
  workflowIdArg?: string,
): Promise<void> {
  const root = requireWorkspaceRoot();
  if (!root) { return; }

  const aidlcDir = path.join(root, WORKSPACE_DIR);
  const workspaceFile = path.join(aidlcDir, WORKSPACE_FILENAME);

  if (fs.existsSync(workspaceFile)) {
    const choice = await vscode.window.showWarningMessage(
      `${WORKSPACE_DIR}/${WORKSPACE_FILENAME} already exists. Overwrite?`,
      { modal: false },
      'Overwrite',
      'Cancel',
    );
    if (choice !== 'Overwrite') {
      return;
    }
  }

  // When invoked from the webview's InitWorkflowModal, `workflowIdArg`
  // carries the user's choice already. Skip the VS Code QuickPick — it
  // would feel redundant after the React modal. An undefined arg means
  // command-palette invocation (fall back to the native picker).
  interface PipelinePick extends vscode.QuickPickItem {
    workflowId?: string;
  }
  let chosenWorkflowId: string | undefined;
  let chosenEmpty = false;
  if (workflowIdArg && workflowIdArg !== EMPTY_WORKSPACE_SENTINEL) {
    chosenWorkflowId = workflowIdArg;
  } else if (workflowIdArg === EMPTY_WORKSPACE_SENTINEL) {
    chosenEmpty = true;
  } else {
    const picks: PipelinePick[] = [
      ...BUILTIN_WORKFLOWS.map((w) => {
        const recommended = w.id === 'aidlc-workflow';
        return {
          label: recommended ? `$(star-full) ${w.name}` : w.name,
          description: recommended ? 'Recommended' : '',
          detail: w.description,
          workflowId: w.id,
        } satisfies PipelinePick;
      }),
      {
        label: '$(file) Empty workspace',
        description: 'Start from scratch',
        detail: 'Scaffold an empty workspace.yaml — add agents / skills / pipelines yourself.',
      },
    ];
    const picked = await vscode.window.showQuickPick(picks, {
      title: 'Initialize AIDLC workspace',
      placeHolder: 'Pick a starting workflow (or start empty)',
      ignoreFocusOut: true,
      matchOnDetail: true,
    });
    if (!picked) { return; }
    chosenWorkflowId = picked.workflowId;
    chosenEmpty = !picked.workflowId;
  }

  if (chosenWorkflowId) {
    // Apply the chosen built-in preset — handles install-globals prompt
    // and writes workspace.yaml + .claude/commands/*. `skipConfirm: true`
    // because the user already confirmed at the overwrite prompt above
    // (or there was no existing file).
    await vscode.commands.executeCommand('aidlcNative.applyPreset', chosenWorkflowId, true);
    void vscode.commands.executeCommand('aidlcNative.openBuilder');
    openGettingStartedGuide(context);
    return;
  }
  void chosenEmpty;

  try {
    fs.mkdirSync(aidlcDir, { recursive: true });
    const workspaceName = vscode.workspace.workspaceFolders?.[0]?.name
      ?? path.basename(root);
    fs.writeFileSync(workspaceFile, sampleWorkspaceYaml(workspaceName), 'utf8');
    output.appendLine(`[init] wrote ${workspaceFile}`);

    void vscode.window
      .showInformationMessage(
        'AIDLC workspace initialized at .aidlc/. Open Builder?',
        'Open Builder',
      )
      .then((choice) => {
        if (choice === 'Open Builder') {
          void vscode.commands.executeCommand('aidlcNative.openBuilder');
        }
      });
    // Open the new workspace.yaml so the user can edit it
    const doc = await vscode.workspace.openTextDocument(workspaceFile);
    await vscode.window.showTextDocument(doc, { preview: false });
    openGettingStartedGuide(context);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`AIDLC init failed: ${msg}`);
  }
}

/**
 * Open the bundled Getting Started markdown in VS Code's markdown preview.
 * Falls back to opening the file as a regular text doc when the preview
 * command isn't available. Idempotent — VS Code re-focuses the existing
 * preview tab if it's already open.
 */
function openGettingStartedGuide(context: vscode.ExtensionContext): void {
  const guidePath = path.join(context.extensionPath, 'media', 'getting-started.md');
  if (!fs.existsSync(guidePath)) {
    void vscode.window.showWarningMessage(
      `AIDLC: getting-started guide not found at ${guidePath}.`,
    );
    return;
  }
  const uri = vscode.Uri.file(guidePath);
  void vscode.commands.executeCommand('markdown.showPreview', uri).then(
    undefined,
    () => {
      void vscode.window.showTextDocument(uri, { preview: false });
    },
  );
}
