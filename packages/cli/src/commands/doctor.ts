import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  WorkspaceLoader,
  WorkspaceNotFoundError,
  RunStateStore,
  isInsideClaudeCodeSession,
  hasClaudeLogin,
  buildClaudeSpawnEnv,
  resolveDeclaredPath,
  claudeConfigDir,
  isDefaultClaudeConfigDir,
  PersonaLoader,
  epicPipelineReport,
  planEpicPipelineExtraction,
  findProjectInstructions,
  DefaultRunner,
  CodexRunner,
  CopilotRunner,
  NO_HARNESS_CAPABILITIES,
  claudeJsonPath,
  readProjectMcpServer,
  isCodexMcpConfigured,
  isClaudeTierAlias,
  resolveProviderModel,
  parseModelChoice,
  choiceRunners,
  providerAliases,
  ratesFromConfig,
  findApprovalGate,
  hasEmptyCiChecks,
  emptyCiChecksMessage,
  assemblePipeline,
  normalizeStep,
  disabledStepIssues,
  type HarnessCapabilities,
  type PipelineConfig,
} from '@aidlc/core';
import { resolveWorkspaceRoot } from '../workspaceRoot';
import { readYaml } from '../yamlIO';

interface Check {
  label: string;
  pass: boolean;
  info?: string;
  /**
   * Advisory rather than broken. Printed yellow and excluded from the exit
   * code — a phase that will run without a persona is worth saying out loud,
   * but it is a legitimate configuration, not a failure.
   */
  warn?: boolean;
}

function ok(label: string, info?: string): Check   { return { label, pass: true,  info }; }
function fail(label: string, info?: string): Check  { return { label, pass: false, info }; }
function warn(label: string, info?: string): Check  { return { label, pass: true,  info, warn: true }; }

/** Claude Code reads flags like CLAUDE_CODE_USE_BEDROCK=1 as truthy on presence. */
function envTruthy(v: string | undefined): boolean {
  return !!v && v !== '0' && v.toLowerCase() !== 'false';
}

/**
 * Determine which auth mode Claude (and therefore AIDLC) will use — and report
 * it the way AIDLC actually behaves. Bedrock / Vertex win first (their env is
 * never stripped). Then a `claude login`: AIDLC strips an inherited
 * ANTHROPIC_* key whenever a login exists (see buildClaudeSpawnEnv), so login
 * is what runs even if a stale key sits in the shell. A bare API key / token is
 * only the effective auth when there is no login to prefer.
 */
function detectAuth(claudeBin: string): Check {
  const e = process.env;

  if (envTruthy(e.CLAUDE_CODE_USE_BEDROCK)) {
    const region = e.AWS_REGION || e.AWS_DEFAULT_REGION;
    const cred =
      e.AWS_PROFILE ? `profile ${e.AWS_PROFILE}` :
      (e.AWS_ACCESS_KEY_ID || e.AWS_SESSION_TOKEN) ? 'AWS env credentials' :
      'AWS default credential chain';
    return ok('Auth: AWS Bedrock', [cred, region && `region ${region}`].filter(Boolean).join(', '));
  }

  if (envTruthy(e.CLAUDE_CODE_USE_VERTEX)) {
    const region = e.CLOUD_ML_REGION || e.VERTEX_REGION;
    const project = e.ANTHROPIC_VERTEX_PROJECT_ID;
    const info = [project && `project ${project}`, region && `region ${region}`].filter(Boolean).join(', ');
    return ok('Auth: Google Vertex AI', info || undefined);
  }

  // Prefer a `claude login` over any inherited key — AIDLC strips the key when a
  // login exists so the OAuth session is used (avoids "Invalid API key" from a
  // stale/scoped shell key). Cheap offline check: ~/.claude.json `oauthAccount`.
  if (hasClaudeLogin()) {
    const shadowed = !!e.ANTHROPIC_API_KEY;
    return ok('Auth: claude login (claude.ai / OAuth)',
      shadowed ? 'inherited ANTHROPIC_API_KEY ignored in favor of login' : 'no ANTHROPIC_API_KEY needed');
  }

  // No login. Inside a Claude Code session the inherited key is ephemeral and
  // gets stripped too, so don't report it. Otherwise a deliberately-set key /
  // token is the real (and kept) auth.
  const ephemeralKey = isInsideClaudeCodeSession();

  if (e.ANTHROPIC_API_KEY && !ephemeralKey) {
    return ok('Auth: ANTHROPIC_API_KEY set');
  }

  if (e.ANTHROPIC_AUTH_TOKEN && !ephemeralKey) {
    return ok('Auth: ANTHROPIC_AUTH_TOKEN set', e.ANTHROPIC_BASE_URL ? `base_url ${e.ANTHROPIC_BASE_URL}` : undefined);
  }

  // Last resort — the login marker may be absent for some setups (enterprise
  // SSO, relocated config). `claude config list` exits 0 only when claude can
  // actually reach a model, so a success here still means "auth works".
  if (claudeBin) {
    try {
      execSync('claude config list', {
        encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
        env: buildClaudeSpawnEnv(),
      });
      return ok('Auth: claude login (claude.ai / OAuth)', 'no ANTHROPIC_API_KEY needed');
    } catch {
      return fail('Not authenticated',
        'use one of: claude login · ANTHROPIC_API_KEY · CLAUDE_CODE_USE_BEDROCK · CLAUDE_CODE_USE_VERTEX');
    }
  }

  return fail('Not authenticated',
    'install claude + run `claude login`, or set ANTHROPIC_API_KEY / CLAUDE_CODE_USE_BEDROCK / CLAUDE_CODE_USE_VERTEX');
}

function printSection(title: string, checks: Check[]): void {
  console.log(chalk.bold(`\n${title}`));
  for (const c of checks) {
    const icon   = !c.pass ? chalk.red('✘') : c.warn ? chalk.yellow('⚠') : chalk.green('✔');
    const detail = c.info ? chalk.dim(`  ${c.info}`) : '';
    console.log(`  ${icon}  ${c.label}${detail}`);
  }
}

/**
 * Harness parity — what each agent will actually receive in its prompt.
 *
 * A step's prompt is composed of three layers (persona, project instructions,
 * skills) plus the ast-graph MCP server, and a harness supplies some of them
 * natively while AIDLC inlines the rest. When a layer is supplied by neither,
 * the phase runs blind: it still produces an artifact, just a worse one, and
 * nothing in the run output says why. This section is that warning, before the
 * run rather than after it. See docs/design/MULTI_PROVIDER_ALIGNMENT.md §4c.
 */
function parityChecks(
  root: string,
  ws: NonNullable<Awaited<ReturnType<typeof WorkspaceLoader.load>>>,
): Check[] {
  const checks: Check[] = [];
  const personas = new PersonaLoader(root);

  // Runner capabilities, resolved statically. A custom runner is not loaded
  // here — running a user's module during a diagnostic would be a surprise —
  // so it is reported under the same conservative assumption the composer
  // makes: the harness supplies nothing and every layer gets inlined.
  const capsFor = (runner: string): HarnessCapabilities => {
    if (runner === 'default') { return new DefaultRunner().capabilities; }
    if (runner === 'codex') { return new CodexRunner().capabilities; }
    if (runner === 'copilot') { return new CopilotRunner().capabilities; }
    return NO_HARNESS_CAPABILITIES;
  };

  // Which instruction file each harness ends up bound by. Reported per runner
  // rather than once, because the answer genuinely differs: a repo carrying both
  // CLAUDE.md and AGENTS.md gives each harness the file written for it, and a
  // single line here would name one of them and quietly mislead about the other.
  const runners = [...new Set(ws.config.agents.flatMap((a) => choiceRunners(a)))];
  for (const runner of runners) {
    const caps = capsFor(runner);
    const label = runners.length > 1 ? `project instructions (${runner})` : 'project instructions';
    if (caps.projectInstructions) {
      checks.push(ok(label, `${caps.instructionFile ?? 'its own file'}, read by the harness`));
      continue;
    }
    const instructions = findProjectInstructions(root, caps.instructionFile);
    checks.push(instructions
      ? ok(label, `${instructions.relPath}, inlined into the prompt`)
      : warn(label,
          `none of ${['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'].join(' / ')} found — phases run without the repo's conventions`));
  }

  for (const agent of ws.config.agents) {
    const caps = capsFor(agent.runner);
    const persona = personas.load(agent.id);

    if (persona) {
      const via = caps.persona ? 'loaded by the harness' : 'inlined into the prompt';
      checks.push(ok(`persona "${agent.id}"`, `${persona.scope} scope, ${via}`));
    } else if (caps.persona) {
      checks.push(warn(`persona "${agent.id}"`, 'no persona file — the harness will find nothing to load'));
    } else {
      checks.push(warn(`persona "${agent.id}"`,
        `no persona file in ${personas.searchPaths().length} scopes — this agent runs with skills only`));
    }
  }

  // ast-graph. Registration is now checked against each CLI's own config, which
  // is a file read rather than a subprocess, so doctor stays offline and still
  // stops implying that a graph on disk means a harness can reach it (G1).
  // The engine is a VS Code setting (aidlcNative.astGraph.engine) the CLI can't
  // read, so infer it from which index is on disk — codegraph wins when both
  // exist, since it is only there if someone opted into it.
  const engine = fs.existsSync(path.join(root, '.codegraph', 'codegraph.db')) ? 'codegraph' : 'ast-graph';
  if (engine === 'ast-graph' && !fs.existsSync(path.join(root, '.ast-graph', 'graph.db'))) {
    checks.push(warn('ast-graph', 'no .ast-graph/graph.db — run "AIDLC: Rescan AST Graph" to build it'));
    return checks;
  }
  checks.push(ok(engine, engine === 'codegraph' ? 'index built (.codegraph/)' : 'graph built'));

  for (const runner of runners) {
    if (runner === 'default') {
      const server = readProjectMcpServer(root, engine, claudeJsonPath());
      checks.push(server
        ? ok(`${engine} via claude`, 'registered for this project')
        : warn(`${engine} via claude`,
            'not in this project\'s MCP config — run "AIDLC: Rescan AST Graph" in VS Code'));
    } else if (runner === 'codex') {
      checks.push(isCodexMcpConfigured(engine, os.homedir())
        ? ok(`${engine} via codex`, 'declared in ~/.codex/config.toml (per-user, not per-project)')
        : warn(`${engine} via codex`,
            'not in ~/.codex/config.toml — run "aidlc mcp register --runner codex"'));
    } else if (runner === 'copilot') {
      // Copilot is handed the server per run (--additional-mcp-config), copied
      // from Claude's project entry — so that entry is what decides it.
      const server = readProjectMcpServer(root, engine, claudeJsonPath());
      checks.push(server
        ? ok(`${engine} via copilot`, 'attached to each run from this project\'s Claude registration')
        : warn(`${engine} via copilot`,
            'no project registration to attach — run "AIDLC: Rescan AST Graph" in VS Code'));
    } else {
      checks.push(warn(`${engine} via ${runner}`,
        'AIDLC has no MCP registration for this runner — its phases run without the graph'));
    }
  }

  return checks;
}

/**
 * Providers: is each configured CLI actually here, which concrete model will
 * each agent run on, and do we know what any of it costs
 * (docs/design/MULTI_PROVIDER_ALIGNMENT.md §P3).
 *
 * The cost lines exist because P0/D5 requires a blind provider to be named out
 * loud. A budget ceiling that silently sums a Codex step as $0 is not a
 * ceiling, and the moment to learn that is before a run, not after a bill.
 */
function providerChecks(
  ws: NonNullable<Awaited<ReturnType<typeof WorkspaceLoader.load>>>,
): Check[] {
  const checks: Check[] = [];
  const runners = [...new Set(ws.config.agents.flatMap((a) => choiceRunners(a)))].sort();
  const rates = ratesFromConfig(ws.config.providers);

  for (const runner of runners) {
    if (runner === 'custom') { continue; }

    // `default` is Claude, already probed in its own section above.
    if (runner !== 'default') {
      // Pinning provider CLI versions is still open (§6 q1); reporting the
      // build the flags were written against is the cheap half of the answer.
      try {
        const bin = execSync(`which ${runner}`, { encoding: 'utf8', timeout: 5000 }).trim();
        checks.push(ok(`${runner} binary on PATH`, bin));
        try {
          const version = execSync(`${runner} --version`, {
            encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          checks.push(ok(`${runner} --version`, version.split('\n')[0]));
        } catch {
          checks.push(warn(`${runner} --version`, 'binary present but --version failed'));
        }
      } catch {
        checks.push(fail(`${runner} binary on PATH`,
          `agents declare runner: ${runner}, but that CLI is not installed`));
      }
    }

    // Cost accounting, per provider.
    if (runner === 'default') {
      checks.push(ok('cost accounting (default)', 'claude reports total_cost_usd — measured'));
    } else if (rates[runner]) {
      const models = Object.keys(rates[runner]).join(', ');
      checks.push(ok(`cost accounting (${runner})`,
        `estimated from providers.${runner}.rates (${models}) — not a measured cost`));
    } else {
      checks.push(warn(`cost accounting (${runner})`,
        `no rates declared — steps on ${runner} sum as $0 against the budget. `
        + `Set providers.${runner}.rates in workspace.yaml to enforce a ceiling.`));
    }
  }

  // Which concrete model each agent ends up on, after alias resolution.
  // Every entry an agent offers, since a `runner:model` choice can put one
  // agent on several providers.
  for (const agent of ws.config.agents) {
    const entries = [...new Set([agent.model, ...(agent.models ?? [])].filter((e): e is string => !!e?.trim()))];
    for (const entry of entries) {
      const { runner, model } = parseModelChoice(entry, agent.runner);
      if (runner === 'custom') { continue; }
      const label = entries.length > 1 ? `model "${agent.id}" (${entry})` : `model "${agent.id}"`;
      if (!model) {
        checks.push(ok(label, `${runner}'s own default model`));
        continue;
      }
      const aliases = providerAliases(ws.config.providers, runner);
      const resolved = resolveProviderModel(runner, model, aliases);

      if (runner === 'default') {
        checks.push(ok(label, `${model} — resolved by Claude Code`));
      } else if (resolved && resolved !== model) {
        checks.push(ok(label, `${model} → ${resolved} (providers.${runner}.model_aliases)`));
      } else if (resolved) {
        checks.push(ok(label, `${resolved}, passed to ${runner} verbatim`));
      } else if (isClaudeTierAlias(model)) {
        checks.push(warn(label,
          `"${model}" is a Claude tier alias — ${runner} will use its own default model. `
          + `Declare providers.${runner}.model_aliases.${model} to pin one.`));
      }
    }
  }

  return checks;
}

/**
 * What a headless step may do, and what stops it doing the wrong thing.
 *
 * Nobody answers a permission prompt under `claude --print`: a tool that is
 * not allowed up front is denied, so an `implement` with no allow list writes
 * its report and changes no code. And the approval gate that blocks a
 * force-push to main lives in `.claude/settings*.json`, which a clone does not
 * get. Both are fatal for a pipeline marked `autopilot: true` (the loop
 * refuses to start without the gate) and advice for any other. So is a CI
 * validator with an empty `CHECKS` on such a pipeline: it passes every build.
 *
 * A recipe marked `autopilot: true` only says how an epic *could* run, and
 * every AI-Native workspace has `native-autopilot`, so what it is missing is
 * a warning, not a failure — `run exec` still refuses the run itself.
 */
/**
 * What `enabled: false` breaks, per pipeline. A disabled step is skipped and
 * what depends on it waits on what it waited on — so the failures left are a
 * `requires` nothing enabled writes, a step that can never open, and a
 * send-back into a step that is not running. Silent for pipelines that
 * disable nothing, which is most of them.
 */
function disabledStepChecks(ws: ReturnType<typeof WorkspaceLoader.load>): Check[] {
  const checks: Check[] = [];
  for (const p of ws.config.pipelines) {
    const issues = disabledStepIssues(p);
    for (const issue of issues) {
      checks.push(issue.severity === 'error'
        ? fail(`"${p.id}"`, issue.message)
        : warn(`"${p.id}"`, issue.message));
    }
    const off = p.steps.filter((s) => !normalizeStep(s).enabled).length;
    if (off > 0 && issues.length === 0) {
      checks.push(ok(`"${p.id}"`, `${off} step${off !== 1 ? 's' : ''} disabled — the rest still connect`));
    }
  }
  return checks;
}

function autopilotChecks(root: string, ws: ReturnType<typeof WorkspaceLoader.load>): Check[] {
  const checks: Check[] = [];
  const autopilot = ws.config.pipelines.filter((p) => p.autopilot).map((p) => p.id);
  const needed = autopilot.length > 0;
  const missing = (label: string, info: string): Check => (needed ? fail(label, info) : warn(label, info));
  if (needed) {
    checks.push(ok(`autopilot pipeline${autopilot.length !== 1 ? 's' : ''}`, autopilot.join(', ')));
  }

  const usesClaude = ws.config.agents.some((a) => choiceRunners(a).includes('default'));
  if (usesClaude) {
    const gate = findApprovalGate(root);
    checks.push(gate.found
      ? ok('approval gate hook', path.relative(root, gate.settingsFile).split(path.sep).join('/') || gate.settingsFile)
      : missing('approval gate hook', gate.reason));

    const args = ws.config.providers.default?.args ?? [];
    const viaArgs = args.some((a) => /^--(allowedTools|allowed-tools|permission-mode)(=|$)/.test(a));
    const viaSettings = claudeAllowListFiles(root);
    checks.push(viaArgs
      ? ok('headless permissions', 'providers.default.args')
      : viaSettings.length > 0
      ? ok('headless permissions', `permissions.allow in ${viaSettings.join(', ')}`)
      : missing('headless permissions',
          'nothing allows Claude to edit files or run commands without asking, and under --print nobody can be asked — ' +
          'set providers.default.args (e.g. [--permission-mode, acceptEdits, --allowedTools, "Bash(npm test:*)"])'));
  }

  // The gate is a Claude Code hook; the other CLIs never run it.
  for (const id of autopilot) {
    const pipeline = ws.config.pipelines.find((p) => p.id === id)!;
    const runners = new Set(pipeline.steps
      .flatMap((s) => {
        const agent = ws.config.agents.find((a) => a.id === (typeof s === 'string' ? s : s.agent));
        return agent ? choiceRunners(agent, normalizeStep(s).model) : [];
      })
      .filter((r) => r !== 'default'));
    for (const runner of runners) {
      checks.push(warn(`"${id}" on ${runner}`,
        `the approval gate is a Claude Code hook, and ${runner} steps run without it — they rely on ${runner}'s own sandbox`));
    }
  }

  const unattended: Array<{ label: string; pipeline: PipelineConfig; fatal: boolean }> = [
    ...ws.config.pipelines.filter((p) => p.autopilot).map((p) => ({ label: `"${p.id}"`, pipeline: p, fatal: true })),
  ];
  for (const r of ws.config.recipes.filter((r) => r.autopilot)) {
    try {
      unattended.push({ label: `recipe "${r.id}"`, pipeline: assemblePipeline(ws.config, { recipeId: r.id }), fatal: false });
    } catch {
      // A recipe that does not assemble is reported by the workspace checks.
    }
  }
  for (const { label, pipeline, fatal } of unattended) {
    for (const s of pipeline.steps) {
      const norm = normalizeStep(s);
      const runner = norm.auto_review ? norm.auto_review_runner : undefined;
      if (!runner) { continue; }
      const step = norm.name ?? norm.agent;
      checks.push(hasEmptyCiChecks(root, runner)
        ? (fatal ? fail : warn)(`${label} CI checks`, emptyCiChecksMessage(runner, step))
        : ok(`${label} auto-review on "${step}"`, runner));
    }
  }
  return checks;
}

/** Claude settings files (project and user) with a non-empty `permissions.allow`. */
function claudeAllowListFiles(root: string): string[] {
  const files = [
    path.join(root, '.claude', 'settings.json'),
    path.join(root, '.claude', 'settings.local.json'),
    path.join(claudeConfigDir(), 'settings.json'),
  ];
  return files.filter((f) => {
    try {
      const allow = JSON.parse(fs.readFileSync(f, 'utf8'))?.permissions?.allow;
      return Array.isArray(allow) && allow.length > 0;
    } catch {
      return false;
    }
  }).map((f) => {
    const r = path.relative(root, f);
    return r.startsWith('..') ? f.replace(os.homedir(), '~') : r.split(path.sep).join('/');
  });
}

export function registerDoctor(program: Command): void {
  program
    .command('doctor')
    .description('Validate workspace, claude binary, env, skills, and run state files')
    .option('--json', 'Output all checks as JSON (exit 1 still signals failures)')
    .action((opts: { json?: boolean }, cmd: Command) => {
      const root = resolveWorkspaceRoot(cmd);
      const json = !!opts.json;

      // Collect every section so --json can emit the whole report at the end.
      // In human mode emitSection prints immediately, preserving the live feel.
      const sections: Array<{ title: string; checks: Check[] }> = [];
      const emitSection = (title: string, checks: Check[]): void => {
        sections.push({ title, checks });
        if (!json) { printSection(title, checks); }
      };

      if (!json) {
        console.log(chalk.bold('\naidlc doctor'));
        console.log(chalk.dim(`workspace: ${root}\n`));
      }

      // ── Workspace ────────────────────────────────────────────────────────
      const wsChecks: Check[] = [];
      // Declared here (not inside the `if (ws)` block) so the summary
      // aggregation below can count skill/runner failures — otherwise a broken
      // skill path is printed in red but doctor still exits 0.
      const skillChecks: Check[] = [];
      let ws: Awaited<ReturnType<typeof WorkspaceLoader.load>> | null = null;

      const wsPath = path.join(root, '.aidlc', 'workspace.yaml');
      if (!fs.existsSync(wsPath)) {
        wsChecks.push(fail('.aidlc/workspace.yaml exists', 'run: aidlc init'));
      } else {
        wsChecks.push(ok('.aidlc/workspace.yaml exists'));
        try {
          ws = WorkspaceLoader.load(root);
          const c = ws.config;
          wsChecks.push(ok('workspace.yaml parses & validates',
            `${c.agents.length} agent${c.agents.length !== 1 ? 's' : ''}, ` +
            `${c.skills.length} skill${c.skills.length !== 1 ? 's' : ''}, ` +
            `${c.pipelines.length} pipeline${c.pipelines.length !== 1 ? 's' : ''}`));
        } catch (err) {
          wsChecks.push(fail('workspace.yaml parses & validates',
            err instanceof Error ? err.message : String(err)));
        }
      }

      emitSection('Workspace', wsChecks);

      // ── Claude binary ─────────────────────────────────────────────────────
      const claudeChecks: Check[] = [];

      let claudeBin = '';
      try {
        claudeBin = execSync('which claude', { encoding: 'utf8', timeout: 5000 }).trim();
        claudeChecks.push(ok('claude binary on PATH', claudeBin));
      } catch {
        claudeChecks.push(fail('claude binary on PATH',
          'install: https://github.com/anthropics/claude-code'));
      }

      if (claudeBin) {
        try {
          const version = execSync('claude --version', {
            encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          claudeChecks.push(ok(`claude --version`, version.split('\n')[0]));
        } catch {
          claudeChecks.push(fail('claude --version returned error',
            'try: claude --version in a terminal'));
        }
      }

      // Auth: AIDLC just shells out to `claude`, so any auth mode Claude Code
      // itself supports is valid here. Recognize them all — Bedrock / Vertex /
      // gateway-token / raw API key — before falling back to the user's own
      // `claude login`, so users on AWS Bedrock (etc.) aren't wrongly told
      // they're "Not authenticated" (issue #55).
      claudeChecks.push(detectAuth(claudeBin));

      // Which account's folder AIDLC reads and writes. Worth stating even in
      // the default case: when a user runs several Claude accounts, "the skills
      // installed but the session can't see them" is always this line.
      const configDir = claudeConfigDir();
      claudeChecks.push(ok('Claude config dir', isDefaultClaudeConfigDir()
        ? configDir
        : `${configDir} (from CLAUDE_CONFIG_DIR)`));
      claudeChecks.push(fs.existsSync(configDir)
        ? ok('config dir exists')
        : fail('config dir exists', `${configDir} not found — run \`claude\` once to create it`));

      emitSection('Claude', claudeChecks);

      // ── Skills ────────────────────────────────────────────────────────────
      if (ws) {
        for (const skill of ws.config.skills) {
          if (skill.builtin) {
            // SkillLoader will validate; for now mark as assumed-ok
            skillChecks.push(ok(`skill "${skill.id}"`, 'builtin'));
          } else if (skill.path) {
            const absPath = resolveDeclaredPath(root, skill.path);
            if (fs.existsSync(absPath)) {
              skillChecks.push(ok(`skill "${skill.id}"`, skill.path));
            } else {
              skillChecks.push(fail(`skill "${skill.id}"`,
                `file not found: ${skill.path}`));
            }
          } else {
            skillChecks.push(fail(`skill "${skill.id}"`, 'no path or builtin declared'));
          }
        }

        // Custom runner paths
        for (const agent of ws.config.agents) {
          if (agent.runner === 'custom' && agent.runner_path) {
            const absPath = resolveDeclaredPath(root, agent.runner_path);
            if (fs.existsSync(absPath)) {
              skillChecks.push(ok(`runner "${agent.id}"`, agent.runner_path));
            } else {
              skillChecks.push(fail(`runner "${agent.id}"`,
                `runner_path not found: ${agent.runner_path}`));
            }
          }
        }

        if (skillChecks.length > 0) {
          emitSection('Skills & runners', skillChecks);
        }
      }

      // ── Harness parity ───────────────────────────────────────────────────
      if (ws) {
        emitSection('Harness parity', parityChecks(root, ws));
        emitSection('Providers', providerChecks(ws));
        emitSection('Unattended runs', autopilotChecks(root, ws));
        const disabled = disabledStepChecks(ws);
        if (disabled.length > 0) { emitSection('Disabled steps', disabled); }
      }

      // ── Run state ────────────────────────────────────────────────────────
      const runChecks: Check[] = [];
      const runsDir = path.join(root, '.aidlc', 'runs');

      if (!fs.existsSync(runsDir)) {
        runChecks.push(ok('.aidlc/runs/', 'no runs yet'));
      } else {
        const allRuns = RunStateStore.list(root);
        const runFiles = fs.readdirSync(runsDir).filter(f => f.endsWith('.json'));
        const corrupt  = runFiles.length - allRuns.length;

        runChecks.push(ok(
          `${allRuns.length} run file${allRuns.length !== 1 ? 's' : ''} readable`,
          corrupt > 0 ? `${corrupt} corrupt file(s) skipped` : undefined,
        ));

        const active = allRuns.filter(r => r.status === 'running');
        if (active.length > 0) {
          runChecks.push(ok(
            `${active.length} active run${active.length !== 1 ? 's' : ''}`,
            active.map(r => r.runId).join(', '),
          ));
        }
      }

      emitSection('Runs', runChecks);

      // ── Epic pipelines ───────────────────────────────────────────────────
      //
      // An epic's pipeline lives in its own directory, not in the shared
      // workspace.yaml. Two things can go wrong there and both are quiet:
      // a file that no longer parses (the epic loses its pipeline), and a
      // definition that exists in both places (the epic file wins, and the
      // inline copy reads as if it were in force).
      const epicDoc = readYaml(root);
      if (epicDoc) {
        const epicPipeChecks: Check[] = [];
        const report = epicPipelineReport(epicDoc);
        const merged = report?.merged.length ?? 0;
        if (merged > 0) {
          epicPipeChecks.push(ok(
            `${merged} epic-owned pipeline${merged !== 1 ? 's' : ''}`,
            report!.merged.join(', '),
          ));
        }
        for (const bad of report?.unreadable ?? []) {
          epicPipeChecks.push(fail(
            path.relative(root, bad.file).split(path.sep).join('/'),
            bad.reason,
          ));
        }
        for (const clash of report?.conflicts ?? []) {
          epicPipeChecks.push(warn(
            `"${clash.pipelineId}" defined twice`,
            'the epic file wins — delete the inline block from .aidlc/workspace.yaml',
          ));
        }
        const pending = planEpicPipelineExtraction(root, epicDoc);
        if (pending.length > 0) {
          epicPipeChecks.push(warn(
            `${pending.length} epic pipeline${pending.length !== 1 ? 's' : ''} still inline`,
            'shared file, shared merge conflicts — move them: aidlc epic pipeline extract',
          ));
        }
        if (epicPipeChecks.length > 0) {
          emitSection('Epic pipelines', epicPipeChecks);
        }
      }

      // ── Runtime ──────────────────────────────────────────────────────────
      const nodeVersion = process.versions.node;
      const [nodeMajor] = nodeVersion.split('.').map(Number);
      emitSection('Runtime', [
        nodeMajor >= 18
          ? ok(`Node.js ${nodeVersion}`)
          : fail(`Node.js ${nodeVersion}`, 'upgrade to Node.js 18+'),
      ]);

      // ── Summary ───────────────────────────────────────────────────────────
      // Aggregate across every collected section so no check (incl. skills,
      // runners, runtime) is silently excluded from the exit code.
      const failures = sections.flatMap(s => s.checks).filter(c => !c.pass);

      if (json) {
        console.log(JSON.stringify({
          ok: failures.length === 0,
          failures: failures.length,
          sections,
        }, null, 2));
        if (failures.length > 0) { process.exit(1); }
        return;
      }

      console.log();
      if (failures.length === 0) {
        console.log(chalk.green('✔ All checks passed.'));
      } else {
        console.log(chalk.yellow(`⚠ ${failures.length} check${failures.length !== 1 ? 's' : ''} failed — see above.`));
        process.exit(1);
      }
      console.log();
    });
}
