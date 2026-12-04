/**
 * Read epic state files from disk so the Builder + sidebar can render a
 * "recent epics" view. Stays decoupled from the wizard — anything that
 * writes a `state.json` matching the shape gets picked up here.
 *
 * Cheap: scans <state.root> directly, reads each state.json. Counted in
 * milliseconds for a normal-size project (a few dozen epics). If/when we
 * cross the thousand-epic mark we'll add an indexed cache; not before.
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  RunStateStore,
  deriveRunProgress,
  canUndoStepDone,
  canRerunApprovedStep,
  dirtyUpstreamOf,
  normalizeStep,
  withNormalizedStepMemo,
  USER_CONFIG_RELPATH,
  SIGNAL_FILE,
  FOLLOW_UPS_FILE,
  stepSkillAlternatives,
  pickAgentModel,
  parseModelChoice,
  resolveArtifactPath,
  relativeEpicRoot,
  expandEpicRoot,
  expandHome,
  mirrorRunStateToEpic,
  RUN_STATE_SCHEMA_VERSION,
  epicStrictMode,
  readEpicTags,
  pipelineRecipeLabel,
} from '@aidlc/core';
import type {
  RunState,
  StepStatus,
  AutoReviewVerdict,
  PipelineConfig,
  PipelineStepConfig,
  StepHistoryEntry,
  StepDirtyMark,
} from '@aidlc/core';

import { agentModelOptions, readYaml, type YamlDocument } from './yamlIO';
import {
  getOrComputeWorkspaceEpicUsage,
  type EpicUsage,
  type StepUsage,
} from './epicTokenAttribution';

export type EpicStatus = 'pending' | 'in_progress' | 'done' | 'failed';

/**
 * A step's status: the epic statuses, plus `skipped` for a step the pipeline
 * has disabled — not part of the run, shown struck through and left out of
 * every count.
 */
export type EpicStepStatus = EpicStatus | 'skipped';

/** One entry of a step's `produces` list, resolved for the panel to open. */
export interface StepArtifact {
  /** Workspace-relative (or absolute) path, run-context resolved. */
  path: string;
  /** Display label — the basename, or `name/` for a directory. */
  label: string;
  exists: boolean;
  /**
   * Declared with a trailing slash (`docs/cr/{epic}/diagrams/`) or found on
   * disk as one. The panel reveals these in the explorer instead of trying
   * to open them as a file.
   */
  isDirectory: boolean;
  /**
   * Declared `{ path, optional: true }`: the step writes it only sometimes,
   * so its absence is not a gap — the panel says so rather than showing the
   * usual "not produced yet".
   */
  optional?: boolean;
}

export interface EpicSummary {
  id: string;
  title: string;
  description: string;
  status: EpicStatus;
  createdAt: string;
  /** Canonical (uppercase) tags from state.json — see core `loader/epicTags`. */
  tags: string[];
  /** `archived: true` in state.json — hidden from the Epics list by default. Independent of status. */
  archived?: boolean;
  pipeline: string | null;
  /**
   * The recipe the epic was started with, from its pipeline's `recipe:`
   * label. `modified` = the steps no longer match that recipe's. Absent on
   * epics started before the label was written, or on a shared pipeline.
   */
  recipe?: { id: string; modified: boolean };
  agent: string | null;
  agents: string[];
  currentStep: number;
  stepStatuses: EpicStepStatus[];
  /** Per-step detail (timing, future fields). Same length as agents. */
  stepDetails: Array<{
    agent: string;
    /** Optional phase id / slash command name — set on built-in pipelines that split phase ↔ persona. */
    name?: string;
    /** What this step does: the step's `description`, else its single skill's
     *  frontmatter description. Absent → the card uses the agent's. */
    description?: string;
    /** Resolved slash command for this step (`/implement` or
     *  `/sdlc-parallel-full-implement`), matched against workspace.yaml. */
    slashCommand?: string;
    /**
     * Set when the step's skills are alternatives (`default_skill`): what the
     * card offers to run. `slashCommand` is then the selected one's.
     */
    skillChoices?: Array<{ id: string; slashCommand: string; description?: string }>;
    /** The alternative preselected on the card: last launched, else the default. */
    selectedSkill?: string;
    /** The step's `default_skill`, so the card can label it. */
    defaultSkill?: string;
    /** Set when the agent offers several `models`: what the card lets the user pick. */
    modelChoices?: string[];
    /** The model preselected: last picked, else the agent's `model`. */
    selectedModel?: string;
    /** The agent's `model`, so the card can label it. */
    defaultModel?: string;
    /**
     * The runner each of {@link modelChoices} runs on — the agent's own, or the
     * one a `runner:model` entry names — so the card can say which CLI its Run
     * button starts.
     */
    modelChoiceRunners?: Record<string, string>;
    /** Basename of the first `produces:` path — surfaced as the step's
     *  artifact label on the Epic detail panel. */
    artifact?: string;
    /**
     * Workspace-relative path of the first `produces:` entry, run-context
     * resolved. Set whenever the step declares one — including artifacts that
     * live outside the epic folder, e.g. a docs pipeline writing to `docs/snp/`.
     */
    artifactPath?: string;
    /**
     * Whether {@link artifactPath} exists, checked against the workspace root
     * exactly as `markStepDone` does. The panel used to infer this from the
     * epic's own `artifacts/` listing, which is blind to a pipeline that
     * writes anywhere else and left *Mark step done* permanently disabled
     * for it.
     */
    artifactExists?: boolean;
    /**
     * The artifact exists but was last written *before* this step started —
     * so it was inherited from an earlier step that declares the same
     * `produces` path, not produced by this one. Set alongside
     * {@link artifactExists}; false when the file is missing or fresh.
     */
    artifactStale?: boolean;
    /**
     * {@link artifactPath} is an optional `produces` entry — only when the
     * step declares nothing but optional ones, since a required entry is
     * always picked as the headline first. Its absence does not block
     * *Mark step done*, because `markStepDone` does not require it.
     */
    artifactOptional?: boolean;
    /**
     * Every artifact this step emits, not just the headline one above.
     * A step that declares four `produces` entries had three of them
     * unreachable from the panel — the payload only ever carried the first.
     */
    artifacts: StepArtifact[];
    /** The step's `requires`, resolved and checked on disk; `optional` marks
     *  an entry whose absence does not block *Mark step done*. */
    requires?: StepArtifact[];
    status: EpicStepStatus;
    startedAt: string | null;
    finishedAt: string | null;
    /**
     * When this epic has a matching pipeline run (`.aidlc/runs/<id>.json`),
     * this is the per-step status from the run-state machine. Richer than
     * `status` — surfaces `awaiting_work` / `awaiting_auto_review` /
     * `awaiting_review` / `rejected` so the panel can show the right
     * action buttons.
     */
    runStatus: StepStatus | null;
    /** True when this is the current step of an active run. */
    isCurrentRunStep: boolean;
    /** Most recent rejection reason for this step, when rejected. */
    rejectReason?: string;
    /** Most recent auto-reviewer verdict (persists through the human gate). */
    autoReviewVerdict?: AutoReviewVerdict;
    /** Step config: does this step opt into auto_review in the pipeline yaml? */
    stepHasAutoReview: boolean;
    /** Step config: does this step opt into human_review in the pipeline yaml? */
    stepHasHumanReview: boolean;
    /** Agent ids this step waits for — DAG edges from the pipeline config. */
    dependsOn: string[];
    /**
     * True when a "Mark step done" on this step can still be taken back — see
     * `canUndoStepDone`. Decided host-side because the answer depends on the
     * pipeline's shape (which steps the approval opened), which the panel does
     * not have.
     */
    canUndoDone: boolean;
    /**
     * True when this step already passed and can be rerun in place, keeping
     * the finished work downstream — see `canRerunApprovedStep`. Host-side for
     * the same reason as `canUndoDone`: the answer is about the run, not the
     * card.
     */
    canRerun: boolean;
    /**
     * Set when an upstream step was rerun after this one finished. The step is
     * still done — this does not change `status` or `runStatus` — it only says
     * the output was built on an input that has since changed.
     */
    dirty?: StepDirtyMark;
    /**
     * The dirty steps this one depends on, transitively. Non-empty means
     * working this step risks building on stale upstream output, which is what
     * the card warns about before the work starts. Empty in the ordinary case.
     */
    dirtyUpstream: Array<{ stepIdx: number; step: string; byStep: string }>;
    /** Append-only timeline of significant transitions for this step. */
    history?: StepHistoryEntry[];
    /** Cached count of `reject` entries in `history` — for compact display. */
    rejectCount: number;
    /** Carried feedback (from cascade reject or manual rerun feedback). */
    feedback?: string;
    /** Branch-artifact info (branch name + PR for implement/branch-based steps, parsed from artifact summary). */
    branchInfo?: { branch: string; prUrl?: string };
    /** Token usage attributed to this step (filled by `enrichEpicsWithUsage`). */
    tokenUsage?: StepUsage;
  }>;
  /** Aggregate token usage for the epic (filled by `enrichEpicsWithUsage`). */
  tokenUsage?: EpicUsage;
  /**
   * runId of the matching run state, if any. Convention: runId === epic.id.
   * When set, the panel can dispatch `aidlcNative.markStepDone` etc. with this id.
   */
  runId: string | null;
  /** Resolved inputs (capability id → user-supplied value). Keys may be empty. */
  inputs: Record<string, string>;
  inputsCount: number;
  /** Absolute path to state.json — used by the webview to open the file.
   *  Empty string for artifacts-only epics (see `artifactsOnly`). */
  statePath: string;
  /** Absolute path to the epic dir (for opening artifacts/). */
  epicDir: string;
  /** Names in the epic's `artifacts/` folder, dotfiles left out. */
  existingArtifacts: string[];
  /** The epic has a signal file — the only marker of an incident epic. */
  hasSignal: boolean;
  /** The epic has a follow-ups manifest. Existence only; it is parsed on use. */
  hasFollowUps: boolean;
  /**
   * `strict_mode` from state.json — how deep this epic's phases go. Absent on
   * disk reads as true, which is the depth every epic had before the setting.
   */
  strictMode: boolean;
  /**
   * True when this folder has no `state.json` / pipeline binding and the
   * summary was synthesized purely from the `.md` files in its `artifacts/`
   * folder — mirrors cf-aidlc-dashboard's `pipelineId: 'artifacts'` fallback.
   * Steps are a straight lifecycle-ordered list; status comes from each
   * artifact's own frontmatter `status:` field, not a run-state machine.
   */
  artifactsOnly?: boolean;
}

const STATUS_VALUES: ReadonlyArray<EpicStatus> = ['pending', 'in_progress', 'done', 'failed'];

function asStatus(v: unknown): EpicStatus {
  return STATUS_VALUES.includes(v as EpicStatus) ? (v as EpicStatus) : 'pending';
}

function asStepStatus(v: unknown): EpicStepStatus {
  return v === 'skipped' ? 'skipped' : asStatus(v);
}

/**
 * Read the /annotate-artifact revision history (`.annotation-history.json` in
 * the artifacts folder) and shape it as `annotate` StepHistoryEntry[] keyed by
 * artifact .md filename. Merged into the owning step's history at read time —
 * never persisted into the run-state machine.
 */
function readAnnotationHistory(artifactsDir: string): Record<string, StepHistoryEntry[]> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(artifactsDir, '.annotation-history.json'), 'utf8'));
    if (!raw || typeof raw !== 'object') { return {}; }
    const out: Record<string, StepHistoryEntry[]> = {};
    for (const [name, list] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(list)) { continue; }
      out[name] = list.map((e) => {
        const r = e as Record<string, unknown>;
        return {
          kind: 'annotate' as const,
          at: String(r.at ?? ''),
          revision: Number(r.rev ?? 0),
          author: r.author ? String(r.author) : undefined,
          note: r.note ? String(r.note) : undefined,
          summary: r.summary ? String(r.summary) : undefined,
        };
      });
    }
    return out;
  } catch {
    return {};
  }
}

/** Combine run + annotation history, oldest-first by timestamp. Undefined if empty. */
function mergeHistory(
  run: StepHistoryEntry[] | undefined,
  annotate: StepHistoryEntry[] | undefined,
): StepHistoryEntry[] | undefined {
  const merged = [...(run ?? []), ...(annotate ?? [])];
  if (!merged.length) { return undefined; }
  merged.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return merged;
}

/** What the card needs to know about an epic folder beyond its state. */
function epicFolderFacts(epicDir: string): Pick<EpicSummary, 'existingArtifacts' | 'hasSignal' | 'hasFollowUps'> {
  let existingArtifacts: string[] = [];
  try {
    existingArtifacts = fs.readdirSync(path.join(epicDir, 'artifacts')).filter((n) => !n.startsWith('.'));
  } catch { /* no artifacts folder */ }
  return {
    existingArtifacts,
    hasSignal: fs.existsSync(path.join(epicDir, SIGNAL_FILE)),
    hasFollowUps: fs.existsSync(path.join(epicDir, FOLLOW_UPS_FILE)),
  };
}

/** `fs.statSync` that answers null instead of throwing on a missing file. */
function statOrNull(filePath: string): fs.Stats | null {
  try {
    // Most declared artifacts of a pending step are not there yet, and a
    // thrown ENOENT costs twice what an undefined does.
    return fs.statSync(filePath, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

/** The first `bytes` of a file as text, without reading the rest of it. */
function readHead(filePath: string, bytes = 4096): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, bytes, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** `docs/cr/x/diagrams/` → `diagrams/`; `docs/cr/x/kickoff.md` → `kickoff.md`. */
function artifactLabel(rel: string, isDirectory: boolean): string {
  const segments = rel.split(/[/\\]/).filter((seg) => seg.length > 0);
  const last = segments[segments.length - 1] ?? rel;
  return isDirectory ? `${last}/` : last;
}

/**
 * Resolve one `produces` entry into something the panel can render and open.
 *
 * Existence is checked against the workspace root, not the epic folder, for
 * the same reason the headline artifact is: `produces` may name any path in
 * the repo. A trailing slash is how a pipeline declares "this one is a
 * folder" — honoured even when the folder is not there yet, so the panel
 * never offers to open a missing directory as a file.
 */
function describeArtifact(workspaceRoot: string, rel: string): StepArtifact {
  const abs = path.isAbsolute(rel) ? rel : path.join(workspaceRoot, rel);
  const stat = statOrNull(abs);
  const isDirectory = /[/\\]$/.test(rel) || !!stat?.isDirectory();
  return { path: rel, label: artifactLabel(rel, isDirectory), exists: !!stat, isDirectory };
}

/**
 * How many files of a produced folder are listed. A `produces` folder holds a
 * handful of generated documents; a step that writes hundreds is not something
 * the panel should try to render inline, and the folder entry itself stays
 * there to reveal the rest.
 */
const DIR_ARTIFACT_LIMIT = 25;

/**
 * At most this many output globs are watched. A workspace with more distinct
 * output roots than this is watching most of the repo anyway, and every
 * watcher costs a file-system subscription.
 */
const PRODUCES_WATCH_LIMIT = 12;

/**
 * The directory of one `produces:` entry, as a glob relative to the workspace
 * folder — or null when it cannot be expressed as one.
 *
 * Placeholders are the reason this cuts rather than resolves: the panel wants
 * a watcher covering *every* epic's outputs, not the one it happens to be
 * showing, so `docs/cr/{epic}/build-spec.md` becomes `docs/cr/**`. An absolute
 * path is dropped (a `RelativePattern` cannot leave the folder), and so is a
 * path whose first segment is a placeholder — that would watch the whole repo.
 */
function watchGlobFor(produce: string): string | null {
  const rel = produce.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) { return null; }
  const brace = rel.indexOf('{');
  if (brace === -1) { return rel.endsWith('/') ? `${rel}**` : rel; }
  const dir = rel.slice(0, brace).replace(/[^/]*$/, '').replace(/\/+$/, '');
  return dir ? `${dir}/**` : null;
}

/**
 * Glob patterns covering everywhere this workspace's pipelines write.
 *
 * The panel reports each step's artifacts by looking at disk, so it has to be
 * told when disk changes. Its other watchers cover the run's bookkeeping
 * (`state.json`, `.aidlc/runs/*.json`) and the built-in `artifacts/` layout —
 * a pipeline that writes to `docs/cr/<id>/` matched none of them, so a step's
 * outputs read "not produced yet" until something unrelated forced a refresh.
 *
 * Derived from `produces:` rather than hard-coded: the paths are the
 * workspace's own, and a new pipeline brings its own directories.
 */
export function producesWatchGlobs(doc: YamlDocument | null): string[] {
  const pipelines = (doc?.pipelines as PipelineConfig[] | undefined) ?? [];
  const globs = new Set<string>();
  for (const pipeline of pipelines) {
    if (!Array.isArray(pipeline?.steps)) { continue; }
    for (const raw of pipeline.steps) {
      let produces: string[];
      try { produces = normalizeStep(raw as PipelineStepConfig).produces; }
      catch { continue; }
      for (const produce of produces) {
        if (typeof produce !== 'string') { continue; }
        const glob = watchGlobFor(expandEpicRoot(produce, relativeEpicRoot(doc)));
        if (glob) { globs.add(glob); }
      }
    }
  }
  return [...globs].sort((a, b) => a.localeCompare(b)).slice(0, PRODUCES_WATCH_LIMIT);
}

/**
 * Drop entries that name the same path twice — a step can declare a folder and
 * one file inside it, and the expansion would otherwise list that file both as
 * its own entry and as a child.
 */
function dedupeArtifacts(entries: StepArtifact[]): StepArtifact[] {
  const seen = new Set<string>();
  return entries.filter((a) => {
    const key = a.path.replace(/[/\\]+$/, '').replace(/\\/g, '/');
    if (seen.has(key)) { return false; }
    seen.add(key);
    return true;
  });
}

/**
 * Expand a produced *folder* into the files inside it.
 *
 * A pipeline declares a folder (`docs/cr/{epic}/diagrams/`) when it does not
 * know the filenames in advance. Listing only the folder left the generated
 * documents — the diagrams themselves — reachable only through the explorer,
 * even though the panel can open an `.html` artifact directly. The folder
 * entry is kept first: it is what the step declared, and it is still the way
 * to reach anything below the one level listed here.
 */
function expandDirectoryArtifact(workspaceRoot: string, entry: StepArtifact): StepArtifact[] {
  if (!entry.isDirectory || !entry.exists) { return [entry]; }
  const abs = path.isAbsolute(entry.path) ? entry.path : path.join(workspaceRoot, entry.path);
  let names: string[];
  try {
    names = fs.readdirSync(abs, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [entry];
  }
  // Keep the separator the declaration used, so the path the webview sends
  // back is the one the host would have built itself.
  const sep = /\\/.test(entry.path) ? '\\' : '/';
  const base = entry.path.replace(/[/\\]+$/, '');
  const label = entry.label.replace(/\/$/, '');
  return [
    entry,
    ...names.slice(0, DIR_ARTIFACT_LIMIT).map((name) => ({
      path: `${base}${sep}${name}`,
      label: `${label}/${name}`,
      exists: true,
      isDirectory: false,
    })),
  ];
}

/**
 * Resolve the directory holding epic folders. Honours
 * workspace.yaml's `state.root` field; falls back to `docs/epics`.
 */
export function epicsRoot(workspaceRoot: string, doc: YamlDocument | null): string {
  const stateRoot = doc?.state && typeof (doc.state as Record<string, unknown>).root === 'string'
    ? String((doc.state as Record<string, unknown>).root)
    : 'docs/epics';
  return path.resolve(workspaceRoot, stateRoot);
}

/**
 * Parse the `status:` field from an artifact `.md` file's YAML frontmatter.
 * Hand-rolled (same shape as `parseAgentFrontmatter` in workspaceWebview) —
 * reads only the first 4 KB and stops at the closing `---`. Returns the raw
 * status token (`approved` | `in-review` | `draft` | `template` | …) lowercased,
 * or undefined when the file has no frontmatter / no status.
 */
function parseArtifactStatus(filePath: string): string | undefined {
  let raw: string;
  try { raw = readHead(filePath); }
  catch { return undefined; }
  const m = raw.match(/^(?:<!--[^\n]*-->\s*\n)?---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) { return undefined; }
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^status\s*:\s*(.+)$/i);
    if (kv) {
      const v = kv[1].trim().replace(/^['"]|['"]$/g, '').toLowerCase();
      return v || undefined;
    }
  }
  return undefined;
}

/**
 * The frontmatter `description` of a skill, by id — the step card's fallback
 * when a step declares no `description` of its own but runs exactly one skill.
 *
 * Looks where the skill can actually live: the path workspace.yaml declares
 * for it, then the command file Claude Code runs (`.claude/commands/<id>.md`),
 * then the project and AIDLC skill folders. First file with a description
 * wins; undefined when none has one.
 */
export function readSkillDescription(
  workspaceRoot: string,
  doc: YamlDocument | null,
  skillId: string,
): string | undefined {
  const candidates: string[] = [];
  const decl = Array.isArray(doc?.skills)
    ? doc!.skills.find((s) => String(s.id) === skillId)
    : undefined;
  if (decl && typeof decl.path === 'string' && decl.path) {
    const expanded = expandHome(decl.path);
    candidates.push(path.isAbsolute(expanded) ? expanded : path.resolve(workspaceRoot, expanded));
  }
  candidates.push(
    path.join(workspaceRoot, '.claude', 'commands', `${skillId}.md`),
    path.join(workspaceRoot, '.claude', 'skills', skillId, 'SKILL.md'),
    path.join(workspaceRoot, '.claude', 'skills', `${skillId}.md`),
    path.join(workspaceRoot, '.aidlc', 'skills', `${skillId}.md`),
  );
  for (const file of candidates) {
    let raw: string;
    try { raw = readHead(file); }
    catch { continue; }
    const m = raw.match(/^(?:<!--[^\n]*-->\s*\n)?---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) { continue; }
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^description\s*:\s*(.+)$/i);
      if (kv) {
        const v = kv[1].trim().replace(/^['"]|['"]$/g, '').trim();
        if (v) { return v; }
      }
    }
  }
  return undefined;
}

/** Map an artifact frontmatter status to an epic step status. */
function artifactStatusToEpicStatus(s: string | undefined): EpicStatus {
  switch (s) {
    case 'approved': return 'done';
    case 'in-review':
    case 'draft': return 'in_progress';
    default: return 'pending';
  }
}

// Rough SDLC phase order for the synthetic (no-pipeline) timeline, since
// filenames vary per repo (PRD.md, prd.md, PRD-Scanning-Flows-*.md, …).
// Matched by hyphen/underscore-delimited token subsequence, in phase order —
// first match wins. Anything unmatched sorts after all known phases
// (alphabetically). Token matching (not raw substring) avoids e.g.
// "implementation-plan" wrongly matching a lone "plan" keyword for phase 0.
// Kept in sync with cf-aidlc-dashboard's LIFECYCLE_PHASES.
const LIFECYCLE_PHASES: string[][] = [
  ['prd'],
  ['design'],
  ['test-plan', 'testplan'],
  ['implementation', 'implement'],
  ['test-cases', 'testcases'],
  ['test-script', 'performance-test', 'execute-test', 'test-report', 'run-report'],
  ['approval', 'review'],
  ['release'],
  ['health-report', 'monitor'],
  ['doc-reverse-sync', 'doc-sync'],
];

function lifecycleRank(filename: string): number {
  const tokens = filename.replace(/\.md$/i, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hasSubseq = (kwTokens: string[]): boolean => {
    for (let j = 0; j <= tokens.length - kwTokens.length; j++) {
      if (kwTokens.every((t, k) => tokens[j + k] === t)) { return true; }
    }
    return false;
  };
  for (let i = 0; i < LIFECYCLE_PHASES.length; i++) {
    if (LIFECYCLE_PHASES[i].some((kw) => hasSubseq(kw.split('-')))) { return i; }
  }
  return LIFECYCLE_PHASES.length;
}

function sortByLifecycle(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const ra = lifecycleRank(a);
    const rb = lifecycleRank(b);
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });
}

/**
 * Parse branch name and PR URL from IMPLEMENT-SUMMARY.md (GH-74 Part 2).
 * Looks for pattern: `feature/...` — PR: https://...
 * Returns { branch, prUrl? } or undefined if not found.
 */
function parseBranchInfoFromSummary(summaryPath: string): { branch: string; prUrl?: string } | undefined {
  if (!fs.existsSync(summaryPath)) { return undefined; }
  try {
    const content = fs.readFileSync(summaryPath, 'utf8');
    // Match pattern: `feature/...` — PR: https://...
    // Examples: `feature/GH-68-epics-dir-setting` — PR: https://github.com/aidlc-io/aidlc/pull/70
    const branchMatch = content.match(/`(feature\/[^`]+)`/);
    if (!branchMatch) { return undefined; }

    const branch = branchMatch[1];
    const prMatch = content.match(/PR:\s*(\S+)/);
    const prUrl = prMatch?.[1];

    return { branch, ...(prUrl && { prUrl }) };
  } catch {
    return undefined;
  }
}

/**
 * Build an `EpicSummary` for a folder that has NO `state.json` / pipeline
 * binding, straight from the `.md` files in its `artifacts/` folder. One step
 * per artifact, ordered by SDLC lifecycle, status read from each file's own
 * frontmatter. Returns null when there's no `artifacts/` folder or no `.md`
 * files (nothing to show). Mirrors cf-aidlc-dashboard's `pipelineId: 'artifacts'`
 * fallback so artifact-only epics render instead of being silently skipped.
 */
function synthesizeArtifactsEpic(epicDir: string, folder: string): EpicSummary | null {
  const artifactsDir = path.join(epicDir, 'artifacts');
  if (!fs.existsSync(artifactsDir)) { return null; }
  let files: string[];
  try {
    files = fs.readdirSync(artifactsDir).filter((n) => !n.startsWith('.') && /\.md$/i.test(n));
  } catch { return null; }
  if (files.length === 0) { return null; }

  const ordered = sortByLifecycle(files);
  const annotationHistory = readAnnotationHistory(artifactsDir);

  const stepDetails = ordered.map((filename) => {
    const status = artifactStatusToEpicStatus(parseArtifactStatus(path.join(artifactsDir, filename)));
    const name = filename.replace(/\.md$/i, '');
    const history = mergeHistory(undefined, annotationHistory[filename]);
    return {
      // Synthesize a readable "agent" label from the filename (PRD → prd,
      // TECH-DESIGN → tech design) — there's no pipeline persona to name.
      agent: name.replace(/-/g, ' '),
      name,
      slashCommand: undefined,
      artifact: filename,
      // No pipeline, so no `produces` to read: the file on disk *is* the
      // step, and it is the only artifact there is.
      artifacts: [describeArtifact(artifactsDir, path.join(artifactsDir, filename))],
      status,
      startedAt: null,
      finishedAt: null,
      runStatus: null,
      isCurrentRunStep: false,
      stepHasAutoReview: false,
      stepHasHumanReview: false,
      // No DAG info from static files — leave empty so the UI renders a
      // straight LinearStepper rather than a DagStepper.
      dependsOn: [] as string[],
      // No run-state machine behind these steps, so there is no click to undo
      // and nothing that could have been rerun under them.
      canUndoDone: false,
      canRerun: false,
      dirtyUpstream: [] as Array<{ stepIdx: number; step: string; byStep: string }>,
      history,
      rejectCount: history ? history.filter((e) => e.kind === 'reject').length : 0,
    };
  });

  const inputs = readInputs(epicDir);
  const done = stepDetails.filter((s) => s.status === 'done').length;
  const epicStatus: EpicStatus =
    stepDetails.length > 0 && done === stepDetails.length
      ? 'done'
      : stepDetails.some((s) => s.status !== 'pending')
      ? 'in_progress'
      : 'pending';

  // Use the epic dir's mtime as a best-effort "Started" date for sorting/display.
  let createdAt = '';
  try { createdAt = fs.statSync(epicDir).mtime.toISOString(); } catch { /* leave blank */ }

  return {
    id: folder,
    title: '',
    description: '',
    status: epicStatus,
    createdAt,
    // No state.json to carry them, and nowhere to write one back to.
    tags: [],
    pipeline: null,
    agent: null,
    agents: stepDetails.map((s) => s.agent),
    currentStep: 0,
    stepStatuses: stepDetails.map((s) => s.status),
    stepDetails,
    inputs,
    inputsCount: Object.keys(inputs).length,
    statePath: '',
    // An artifacts-only folder has no state.json to carry the setting.
    strictMode: true,
    epicDir,
    ...epicFolderFacts(epicDir),
    runId: null,
    artifactsOnly: true,
  };
}

/**
 * The epic whose materialised state pins a pipeline's step list, or null.
 *
 * `aidlc epic start` writes three parallel step arrays: the pipeline's
 * `steps` in workspace.yaml, `stepStates[]` in the epic's state.json, and
 * `steps[]` in `.aidlc/runs/<id>.json`. The run pointer (`currentStepIdx`) and
 * every `stepIdx` are positions into those arrays, so adding, removing or
 * reordering a step in the pipeline alone does not carry the epic's history
 * with it: it re-points that history at different steps. Since schema 2 the
 * run records each step's name and the runner refuses a pair that has drifted,
 * so this is no longer silent — but a refused run is still a stuck one, and
 * the edit that caused it is still not one this view can make.
 *
 * Callers use this to refuse a shape edit while the epic still owns the
 * pipeline. `aidlc epic step add|remove` is the supported way to change the
 * list — it reshapes the pipeline and the run together — and `aidlc step skip`
 * remains the way past a step already in flight, leaving the length and every
 * index alone and recording a reason.
 *
 * An `artifactsOnly` epic has no state.json, so there is nothing to desync.
 */
export function epicPinningPipeline<
  T extends { id: string; pipeline: string | null; artifactsOnly?: boolean },
>(epics: readonly T[], pipelineId: string): T | null {
  if (!pipelineId) { return null; }
  return epics.find(
    (e) => e.pipeline === pipelineId && e.artifactsOnly !== true,
  ) ?? null;
}
export function listEpics(workspaceRoot: string, doc: YamlDocument | null): EpicSummary[] {
  const dir = epicsRoot(workspaceRoot, doc);
  if (!fs.existsSync(dir)) { return []; }

  const folders = fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const skillDescription = skillDescriptionReader(workspaceRoot, doc);
  const epics: EpicSummary[] = [];
  withNormalizedStepMemo(() => {
    for (const folder of folders) {
      const epic = readEpicSummary(workspaceRoot, doc, dir, folder, skillDescription);
      if (epic) { epics.push(epic); }
    }
  });
  return sortNewestFirst(epics);
}

/**
 * The last listing, kept per epic folder so a refresh re-reads only the epics
 * something changed under. Reading one epic costs a dozen file reads and
 * stats (state, run, inputs, every artifact it declares), and the panel, the
 * sidebar and the token merge each list on every refresh — so with hundreds
 * of epics the listing, not anything that changed, was most of a refresh.
 */
interface EpicListingCache {
  root: string;
  dir: string;
  /** The workspace doc it was built from: pipelines decide most of a card. */
  docKey: string;
  /** That doc as an object, so the shared one need not be serialized to compare. */
  docRef: YamlDocument | null;
  /** Skill files the doc points at by path, which can live anywhere. */
  skillPaths: Set<string>;
  byFolder: Map<string, EpicSummary | null>;
  /** Folders to re-read on the next listing. */
  dirty: Set<string>;
  /** Built on the first file event after a listing — see {@link indexDeclaredArtifacts}. */
  declared?: { exact: Map<string, Set<string>>; above: Map<string, Set<string>> };
}

let listingCache: EpicListingCache | null = null;

/**
 * {@link listEpics}, reusing each epic's summary until
 * {@link invalidateEpicListing} reports a change it depends on.
 *
 * Callers get their own copies of each epic and step, so filling in token
 * usage on one listing never reaches another.
 */
export function listEpicsCached(workspaceRoot: string, doc: YamlDocument | null): EpicSummary[] {
  const dir = epicsRoot(workspaceRoot, doc);
  if (!fs.existsSync(dir)) { listingCache = null; return []; }

  let cache = listingCache;
  const docKey = cache && doc && cache.docRef === doc ? cache.docKey : JSON.stringify(doc ?? null);
  // No age limit: every change reaches the cache through
  // `invalidateEpicListing`, and re-reading every epic on a timer cost more
  // than anything it caught. *Refresh* drops the listing by hand.
  if (!cache || cache.root !== workspaceRoot || cache.dir !== dir || cache.docKey !== docKey) {
    const skillPaths = new Set((Array.isArray(doc?.skills) ? doc!.skills : [])
      .map((d) => (typeof d.path === 'string' && d.path ? expandHome(d.path) : ''))
      .filter(Boolean)
      .map((p) => path.resolve(workspaceRoot, p)));
    cache = { root: workspaceRoot, dir, docKey, docRef: doc, skillPaths, byFolder: new Map(), dirty: new Set() };
  }

  const folders = fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const skillDescription = skillDescriptionReader(workspaceRoot, doc);
  const byFolder = new Map<string, EpicSummary | null>();
  const held = cache;
  withNormalizedStepMemo(() => {
    for (const folder of folders) {
      byFolder.set(folder, held.byFolder.has(folder) && !held.dirty.has(folder)
        ? held.byFolder.get(folder) ?? null
        : readEpicSummary(workspaceRoot, doc, dir, folder, skillDescription));
    }
  });
  listingCache = { ...cache, docRef: doc, byFolder, dirty: new Set(), declared: undefined };

  const epics: EpicSummary[] = [];
  for (const epic of byFolder.values()) {
    if (epic) { epics.push({ ...epic, stepDetails: epic.stepDetails.map((s) => ({ ...s })) }); }
  }
  return sortNewestFirst(epics);
}

/**
 * Tell the cached listing that `changedPath` changed (created, written or
 * deleted), or — with no path — that anything may have.
 *
 * A path is matched to the epics that read it: anything under an epic's
 * folder, its run file, or an artifact one of its steps declares. Skill and
 * agent files feed every card's descriptions, so a change under `.claude/` or
 * `.aidlc/`, or to a skill file the doc names, drops the whole listing. Any other path is no epic's business.
 */
export function invalidateEpicListing(changedPath?: string): void {
  const cache = listingCache;
  if (!cache) { return; }
  if (!changedPath) { listingCache = null; return; }
  const abs = path.resolve(changedPath);
  const within = (parent: string, child: string): boolean => {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  // The epics folder itself, or one above it: which epics exist may change.
  if (within(abs, cache.dir)) { listingCache = null; return; }
  if (within(cache.dir, abs)) {
    cache.dirty.add(path.relative(cache.dir, abs).split(path.sep)[0]);
    return;
  }

  const runsDir = path.join(cache.root, '.aidlc', 'runs');
  if (path.dirname(abs) === runsDir) {
    const runId = path.basename(abs).replace(/(\.usage)?\.json$/, '');
    for (const [folder, epic] of cache.byFolder) {
      if (folder === runId || epic?.id === runId || epic?.runId === runId) { cache.dirty.add(folder); }
    }
    return;
  }
  // The personal working set (active / recent epics) is rewritten on every
  // epic opened, and no card reads it.
  if (abs === path.join(cache.root, USER_CONFIG_RELPATH)) { return; }
  if (within(path.join(cache.root, '.claude'), abs) || within(path.join(cache.root, '.aidlc'), abs)
    || cache.skillPaths.has(abs)) {
    listingCache = null;
    return;
  }

  cache.declared ??= indexDeclaredArtifacts(cache);
  // The file itself, or a declared folder above it.
  for (let p = abs; ; p = path.dirname(p)) {
    for (const folder of cache.declared.exact.get(p) ?? []) { cache.dirty.add(folder); }
    if (path.dirname(p) === p) { break; }
  }
  // A folder above a declared file, created or removed with it.
  for (const folder of cache.declared.above.get(abs) ?? []) { cache.dirty.add(folder); }
}

/**
 * Every artifact path the cached epics declare, so one file event costs a
 * walk up its own directories instead of a pass over every step of every epic
 * — a build writing thousands of files reports each one here.
 */
function indexDeclaredArtifacts(cache: EpicListingCache): NonNullable<EpicListingCache['declared']> {
  const exact = new Map<string, Set<string>>();
  const above = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, folder: string) => {
    let set = map.get(key);
    if (!set) { set = new Set(); map.set(key, set); }
    set.add(folder);
  };
  for (const [folder, epic] of cache.byFolder) {
    if (!epic) { continue; }
    for (const step of epic.stepDetails) {
      const declared = [
        ...(step.artifactPath ? [step.artifactPath] : []),
        ...(step.artifacts ?? []).map((a) => a.path),
      ];
      for (const rel of declared) {
        const target = path.resolve(cache.root, rel);
        add(exact, target, folder);
        for (let p = path.dirname(target); p !== path.dirname(p) && p !== cache.root; p = path.dirname(p)) {
          add(above, p, folder);
        }
      }
    }
  }
  return { exact, above };
}

/** Newest first by createdAt; ties fall back to id. */
function sortNewestFirst(epics: EpicSummary[]): EpicSummary[] {
  return epics.sort((a, b) => {
    const cmp = b.createdAt.localeCompare(a.createdAt);
    if (cmp !== 0) { return cmp; }
    return b.id.localeCompare(a.id);
  });
}

/**
 * Every epic on the same pipeline asks about the same skills; read each
 * skill file once per listing, not once per epic.
 */
function skillDescriptionReader(
  workspaceRoot: string,
  doc: YamlDocument | null,
): (id: string) => string | undefined {
  const skillDescriptions = new Map<string, string | undefined>();
  return (id) => {
    if (!skillDescriptions.has(id)) {
      skillDescriptions.set(id, readSkillDescription(workspaceRoot, doc, id));
    }
    return skillDescriptions.get(id);
  };
}

/** One epic folder's summary, or null when there is nothing to show for it. */
function readEpicSummary(
  workspaceRoot: string,
  doc: YamlDocument | null,
  dir: string,
  folder: string,
  skillDescription: (id: string) => string | undefined,
): EpicSummary | null {
  const epicDir = path.join(dir, folder);
  const stateFile = path.join(epicDir, 'state.json');
  if (!fs.existsSync(stateFile)) {
    // No pipeline binding — fall back to an artifacts-only summary built
    // from the `.md` files in this folder, instead of skipping it entirely.
    return synthesizeArtifactsEpic(epicDir, folder);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch { return null; }
  if (!parsed || typeof parsed !== 'object') { return null; }

  const stepStatesRaw = Array.isArray(parsed.stepStates)
    ? (parsed.stepStates as Array<Record<string, unknown>>)
    : [];

  const epicId = typeof parsed.id === 'string' ? parsed.id : folder;

  // Overlay run-state if there's a matching pipeline run. The runId
  // convention is `runId === epic.id`, set by `startPipelineRunCommand`.
  // Wrap in try/catch so a malformed run file doesn't break the epic
  // listing (the epic still renders with run-status === null).
  let runState = null;
  try {
    runState = RunStateStore.load(workspaceRoot, epicId);
  } catch { /* invalid runId — treat as no run */ }
  // Overlay run-state keyed by step *index*, not agent id. A single agent
  // (persona) can own several steps in a pipeline — e.g. the `qa` persona
  // in `sdlc-parallel-full` owns test-plan, generate-test-cases, and
  // execute-test. Keying by agent collapses those into one entry
  // (last-writer-wins), so a mid-pipeline step that is genuinely
  // `awaiting_work` inherits a trailing step's `pending` status and loses
  // its "Mark step done" affordance (issue #57). RunState.steps has one
  // ordered entry per pipeline step with an explicit `stepIdx` that aligns
  // with both stepStatesRaw[i] and pipelineCfg.steps[i].
  //
  // That alignment is an invariant the runner now enforces rather than one
  // this listing has to trust: `reconcileRunSteps` matches the two lists by
  // step identity (`name ?? agent`) and every transition refuses to run on a
  // drifted pair. Reading by index here is safe because a drifted run cannot
  // have been advanced.
  const runStepByIdx = new Map<number, StepStatus>();
  const runRejectByIdx = new Map<number, string>();
  const runVerdictByIdx = new Map<number, AutoReviewVerdict>();
  const runHistoryByIdx = new Map<number, StepHistoryEntry[]>();
  const runFeedbackByIdx = new Map<number, string>();
  const runStartedAtByIdx = new Map<number, string>();
  // What the step actually wrote, recorded by `markStepDone`. Richer than
  // the pipeline's `produces`, which is only a declaration until it runs.
  const runArtifactsByIdx = new Map<number, string[]>();
  if (runState) {
    for (const sr of runState.steps) {
      runStepByIdx.set(sr.stepIdx, sr.status);
      if (Array.isArray(sr.artifactsProduced) && sr.artifactsProduced.length > 0) {
        runArtifactsByIdx.set(sr.stepIdx, sr.artifactsProduced);
      }
      if (sr.startedAt) { runStartedAtByIdx.set(sr.stepIdx, sr.startedAt); }
      if (sr.rejectReason) { runRejectByIdx.set(sr.stepIdx, sr.rejectReason); }
      if (sr.autoReviewVerdict) { runVerdictByIdx.set(sr.stepIdx, sr.autoReviewVerdict); }
      if (sr.history && sr.history.length > 0) {
        runHistoryByIdx.set(sr.stepIdx, sr.history);
      }
      if (sr.feedback) { runFeedbackByIdx.set(sr.stepIdx, sr.feedback); }
    }
  }
  // Look up the pipeline definition from workspace.yaml so we can surface
  // each step's configured gates (auto_review / human_review) on the panel,
  // and tell an `optional` step from a required one.
  const pipelineId = typeof parsed.pipeline === 'string' ? parsed.pipeline : null;
  const pipelineCfg = pipelineId
    ? (doc?.pipelines as PipelineConfig[] | undefined)?.find((p) => p.id === pipelineId)
    : undefined;

  // Where the run stands, read once for both the badge and the cursor.
  const progress = runState ? deriveRunProgress(runState, pipelineCfg) : null;
  // A run written before the cursor stopped parking on settled steps still
  // has `currentStepIdx` pointing at one that is over — a rejected side
  // branch, or the step whose approval opened the next. Reading past it here
  // means such a run shows its live step without its state being rewritten:
  // the run file stays the record of what happened.
  const cursorStatus = runState?.steps[runState.currentStepIdx]?.status;
  const cursorSettled = cursorStatus === 'approved' || cursorStatus === 'rejected';
  const displayCursor = runState
    ? (cursorSettled && progress && progress.actionable.length > 0
      ? progress.actionable[0]
      : runState.currentStepIdx)
    : undefined;
  const runCurrentStepIdx = displayCursor;
  const stepGateByIdx = new Map<number, { auto: boolean; human: boolean }>();
  /** Steps the pipeline has `enabled: false` — see `runStatus` below. */
  const stepDisabledIdx = new Set<number>();
  const stepDependsByIdx = new Map<number, string[]>();
  const stepNameByIdx = new Map<number, string>();
  const stepSkillsByIdx = new Map<number, string[]>();
  const stepAltByIdx = new Map<number, { options: string[]; defaultSkill: string }>();
  const stepSelectedSkillByIdx = new Map<number, string>();
  const stepModelByIdx = new Map<number, string>();
  const stepDescriptionByIdx = new Map<number, string>();
  const stepArtifactByIdx = new Map<number, string>();
  const stepArtifactPathByIdx = new Map<number, string>();
  const stepProducesByIdx = new Map<number, string[]>();
  /** Resolved paths of the `{ path, optional: true }` entries, per step. */
  const stepOptionalByIdx = new Map<number, Set<string>>();
  /** Each step's `requires`, resolved, so the panel shows a missing upstream
   *  before *Mark step done* refuses on it. */
  const stepRequiresByIdx = new Map<number, Array<{ path: string; optional: boolean }>>();
  // Same context the runner resolves `produces` with, so the panel and
  // `markStepDone` are looking at the same file.
  const artifactContext: Record<string, string> = runState?.context ?? { epic: epicId };
  const epicRoot = relativeEpicRoot(doc);
  if (pipelineCfg && Array.isArray(pipelineCfg.steps)) {
    pipelineCfg.steps.forEach((raw, i) => {
      const norm = normalizeStep(raw as PipelineStepConfig);
      stepGateByIdx.set(i, { auto: norm.auto_review, human: norm.human_review });
      if (!norm.enabled) { stepDisabledIdx.add(i); }
      stepDependsByIdx.set(i, norm.depends_on);
      if (norm.name) { stepNameByIdx.set(i, norm.name); }
      if (norm.skills && norm.skills.length > 0) { stepSkillsByIdx.set(i, norm.skills); }
      const alt = stepSkillAlternatives(norm);
      if (alt) { stepAltByIdx.set(i, alt); }
      if (norm.model) { stepModelByIdx.set(i, norm.model); }
      stepRequiresByIdx.set(i, norm.requires.map((p) => ({
        path: resolveArtifactPath(p, artifactContext, epicRoot),
        optional: norm.requires_optional.includes(p),
      })));
      // What the card says the step does: its own `description`, else the
      // description of the one skill it runs. Several skills leave it to the
      // agent's description — picking one of them would be a guess — unless
      // they are alternatives, where the one selected is the one that runs.
      const remembered = runState?.steps.find((r) => r.stepIdx === i)?.skill;
      const selected = alt
        ? (remembered && alt.options.includes(remembered) ? remembered : alt.defaultSkill)
        : undefined;
      const description = norm.description
        ?? (selected
          ? skillDescription(selected)
          : norm.skills?.length === 1 ? skillDescription(norm.skills[0]) : undefined);
      if (selected) { stepSelectedSkillByIdx.set(i, selected); }
      if (description) { stepDescriptionByIdx.set(i, description); }
      // Surface the produced artifact for the per-step detail panel —
      // `step.produces[0]` is the canonical artifact path on built-in
      // pipelines (e.g. `docs/epics/{epic}/PRD.md`). The UI displays
      // the basename and resolves the absolute path via `epic.epicDir`.
      //
      // Every entry is kept (`stepProducesByIdx`) so the panel can list a
      // step that emits several files; the first stays the headline one.
      // Take the label off the *resolved* path: a document pipeline names
      // its output `docs/snp/analysis/{topic}.md`, and the raw basename
      // would put the literal `{topic}.md` on the card.
      const declared = norm.produces.filter((p): p is string => typeof p === 'string' && p.length > 0);
      const resolvedProduces = declared.map((p) => resolveArtifactPath(p, artifactContext, epicRoot));
      const optionalRaw = new Set(norm.produces_optional);
      const optionalResolved = new Set(
        declared.filter((p) => optionalRaw.has(p)).map((p) => resolveArtifactPath(p, artifactContext, epicRoot)),
      );
      if (optionalResolved.size > 0) { stepOptionalByIdx.set(i, optionalResolved); }
      if (resolvedProduces.length > 0) {
        stepProducesByIdx.set(i, resolvedProduces);
        // The headline is what gates *Mark step done*, so it is the first
        // required entry — an optional one only when there is nothing else.
        const resolved = resolvedProduces.find((p) => !optionalResolved.has(p)) ?? resolvedProduces[0];
        const basename = resolved.split(/[/\\]/).pop() ?? resolved;
        if (basename) { stepArtifactByIdx.set(i, basename); }
        stepArtifactPathByIdx.set(i, resolved);
      }
    });

    // GH-TBD: Fall back to detecting artifacts from disk for steps that
    // don't declare `produces`. This handles cases where a step runs and
    // creates an artifact file (e.g. IMPLEMENT-SUMMARY.md) but the pipeline
    // config doesn't list it in `produces`. Without this, the artifact won't
    // display even though it exists on disk.
    const artifactsDir = path.join(epicDir, 'artifacts');
    if (fs.existsSync(artifactsDir)) {
      try {
        const onDiskFiles = new Set(
          fs.readdirSync(artifactsDir)
            .filter((n) => !n.startsWith('.') && /\.md$/i.test(n))
            .map((n) => n.replace(/\.md$/i, '').toUpperCase())
        );
        // Reverse-map step names to indices to detect which step produced each artifact
        const stepNameToIdx = new Map<string, number>();
        pipelineCfg.steps.forEach((raw, i) => {
          const norm = normalizeStep(raw as PipelineStepConfig);
          if (norm.name) { stepNameToIdx.set(norm.name.toUpperCase(), i); }
        });
        // For each on-disk artifact not yet mapped, try to find its step by convention
        for (const fileBase of onDiskFiles) {
          // Check if already mapped
          if (Array.from(stepArtifactByIdx.values()).some((v) =>
            v.replace(/\.md$/i, '').toUpperCase() === fileBase)) { continue; }
          // Try to match by step name (e.g., "IMPLEMENT" → implement step)
          const stepIdx = stepNameToIdx.get(fileBase);
          if (stepIdx !== undefined) {
            stepArtifactByIdx.set(stepIdx, fileBase + '.md');
          }
        }
      } catch { /* Ignore read errors */ }
    }
  }

  // Resolve each step's slash command from workspace.yaml `slash_commands`
  // (the source of truth) rather than reconstructing it — pipelines may use
  // bare (`/implement`) or pipeline-namespaced (`/sdlc-parallel-full-implement`)
  // command names, and only the table knows which was actually installed.
  const slashNames = new Set(
    Array.isArray(doc?.slash_commands)
      ? (doc!.slash_commands as Array<{ name?: unknown }>).map((c) => String(c.name ?? ''))
      : [],
  );
  const allPipelineIds = Array.isArray(doc?.pipelines)
    ? (doc!.pipelines as Array<{ id?: unknown }>)
        .map((p) => (typeof p.id === 'string' ? p.id : ''))
        .filter(Boolean)
    : [];
  const slashForStep = (
    stepName: string | undefined,
    skills: string[] | undefined,
  ): string | undefined => {
    // A step's `skills:` names the command file that actually runs it, and
    // it is the only entry that survives the epic owning its own pipeline:
    // there, `pipelineId` is the epic id, so a namespaced guess spells
    // `/CR-Y01-cr-solo-dev` — a command that cannot exist, and never will,
    // because it would need a fresh command file per epic. The epic id is an
    // argument (`/cr-solo-dev CR-Y01`), never part of the name.
    const fromSkill = skills?.find((id) => id && slashNames.has(`/${id}`));
    if (!stepName) { return fromSkill ? `/${fromSkill}` : undefined; }
    const namespaced = pipelineId ? `/${pipelineId}-${stepName}` : '';
    if (namespaced && slashNames.has(namespaced)) { return namespaced; }
    const bare = `/${stepName}`;
    if (slashNames.has(bare)) { return bare; }
    if (fromSkill) { return `/${fromSkill}`; }
    // A recipe-assembled epic runs on a per-epic pipeline (e.g. `SWIFT-142`),
    // but the command files are only generated for the recipe's *source*
    // pipeline (`/sdlc-parallel-full-implement`). The source command reads the
    // epic id from its argument, so it works for the assembled epic too — find
    // it by trying each known pipeline id + this exact step name (exact match
    // avoids `plan` resolving to `test-plan`).
    for (const pid of allPipelineIds) {
      if (pid === pipelineId) { continue; }
      const cand = `/${pid}-${stepName}`;
      if (slashNames.has(cand)) { return cand; }
    }
    // Nothing is installed under either name yet (fresh build before
    // re-apply). A skill the step declares is a real file id, so it beats a
    // synthesized name; otherwise prefer namespaced when the pipeline id is
    // known, and fall back to bare.
    const declared = skills?.[0];
    if (declared) { return `/${declared}`; }
    return namespaced || bare;
  };

  const annotationHistory = readAnnotationHistory(path.join(epicDir, 'artifacts'));

  const stepDetails = stepStatesRaw.map((s, i) => {
    const agent = typeof s.agent === 'string' ? s.agent : '';
    const gate = stepGateByIdx.get(i) ?? { auto: false, human: false };
    // A step disabled in the pipeline under a run that still has it `pending`
    // — typed into pipeline.yaml by hand, or a run started before the runner
    // knew the flag — is skipped all the same: the runner will never open it
    // and records it so on its next advance. Read it that way now rather
    // than show a disabled step as work still to come.
    const recorded = runStepByIdx.get(i) ?? null;
    const runStatus: StepStatus | null =
      stepDisabledIdx.has(i) && (recorded === null || recorded === 'pending') ? 'skipped' : recorded;
    const artifactForStep = stepArtifactByIdx.get(i);
    const history = mergeHistory(
      runHistoryByIdx.get(i),
      artifactForStep ? annotationHistory[artifactForStep] : undefined,
    );
    const rejectCount = history
      ? history.filter((e) => e.kind === 'reject').length
      : 0;
    // The state.json's per-step status doesn't sync from the run-state
    // machine, so prefer the run status when it's present. Mapping:
    //   approved                                  → done
    //   rejected                                  → failed
    //   awaiting_work | awaiting_auto_review |
    //   awaiting_review                           → in_progress
    //   skipped                                   → skipped
    //   pending / no run                          → fall back to state.json
    const displayStatus: EpicStepStatus =
      runStatus === 'skipped'
        ? 'skipped'
        : runStatus === 'approved'
        ? ('done' as const)
        : runStatus === 'rejected'
        ? ('failed' as const)
        : runStatus === 'awaiting_work'
        || runStatus === 'awaiting_auto_review'
        || runStatus === 'awaiting_review'
        ? ('in_progress' as const)
        : asStepStatus(s.status);

    // Existence is checked against the workspace root, not the epic folder:
    // `produces` may name any path in the repo and the runner resolves it
    // that way (PipelineRunner.markStepDone).
    const artifactRel = stepArtifactPathByIdx.get(i);
    const artifactAbs = artifactRel === undefined
      ? undefined
      : path.isAbsolute(artifactRel) ? artifactRel : path.join(workspaceRoot, artifactRel);
    const artifactStat = artifactAbs === undefined ? undefined : statOrNull(artifactAbs);
    const artifactOnDisk = artifactRel === undefined ? undefined : !!artifactStat;

    // Consecutive steps may declare the *same* `produces` file — a document
    // pipeline where one step drafts the analysis and the next appends to
    // it. Existence alone then says nothing about whether *this* step has
    // run: the file was already there when the step opened. Compare the
    // file's mtime against the step's `startedAt` to tell "written for this
    // step" from "inherited from an earlier one".
    const stepStartedAt = runStartedAtByIdx.get(i)
      ?? (typeof s.startedAt === 'string' ? s.startedAt : undefined);
    const startedMs = stepStartedAt ? Date.parse(stepStartedAt) : NaN;
    const artifactStale = !!artifactStat
      && !Number.isNaN(startedMs)
      && artifactStat.mtimeMs < startedMs;

    // GH-74 Part 2: Parse branch info from artifact summary (for implement/branch-artifact steps)
    const branchInfo = artifactForStep?.toUpperCase() === 'IMPLEMENT-SUMMARY.MD'
      ? parseBranchInfoFromSummary(path.join(epicDir, 'artifacts', 'IMPLEMENT-SUMMARY.md'))
      : undefined;

    // Prefer what the run recorded over what the pipeline declares: a step
    // that has finished knows its own output, while the declaration is only
    // a promise until then.
    // An optional entry the step did not write is absent from that record,
    // and is added back from the declaration: a step that finished without
    // its diagram should still say it had one to offer.
    const optionalPaths = stepOptionalByIdx.get(i) ?? new Set<string>();
    const artifactPaths = [
      ...(runArtifactsByIdx.get(i) ?? stepProducesByIdx.get(i) ?? []),
      ...optionalPaths,
    ];
    const artifacts = dedupeArtifacts(
      [...new Set(artifactPaths)]
        .map((rel) => {
          const a = describeArtifact(workspaceRoot, rel);
          return optionalPaths.has(rel) ? { ...a, optional: true } : a;
        })
        .flatMap((a) => expandDirectoryArtifact(workspaceRoot, a)),
    );
    const artifactOptional = artifactRel !== undefined && optionalPaths.has(artifactRel);

    return {
      agent,
      name: stepNameByIdx.get(i),
      ...(stepDescriptionByIdx.has(i) ? { description: stepDescriptionByIdx.get(i) } : {}),
      // An alternative runs its own command, whatever the step is named —
      // the step name resolves to one fixed command file.
      slashCommand: stepSelectedSkillByIdx.has(i)
        ? `/${stepSelectedSkillByIdx.get(i)}`
        : slashForStep(stepNameByIdx.get(i), stepSkillsByIdx.get(i)),
      ...(() => {
        const alt = stepAltByIdx.get(i);
        if (!alt) { return {}; }
        return {
          skillChoices: alt.options.map((id) => {
            const description = skillDescription(id);
            return { id, slashCommand: `/${id}`, ...(description ? { description } : {}) };
          }),
          selectedSkill: stepSelectedSkillByIdx.get(i),
          defaultSkill: alt.defaultSkill,
        };
      })(),
      ...(() => {
        const opts = agentModelOptions(doc, agent, stepModelByIdx.get(i));
        if (!opts.models) { return {}; }
        const declared = doc?.agents?.find((a) => a.id === agent)?.runner;
        const agentRunner = typeof declared === 'string' && declared.trim() ? declared.trim() : 'default';
        return {
          modelChoices: opts.models,
          selectedModel: pickAgentModel(opts, runState?.steps.find((r) => r.stepIdx === i)?.chosenModel),
          defaultModel: pickAgentModel(opts),
          modelChoiceRunners: Object.fromEntries(
            opts.models.map((m) => [m, parseModelChoice(m, agentRunner).runner]),
          ),
        };
      })(),
      artifact: stepArtifactByIdx.get(i),
      ...(artifactRel === undefined
        ? {}
        : {
            artifactPath: artifactRel,
            artifactExists: !!artifactOnDisk,
            artifactStale,
            ...(artifactOptional ? { artifactOptional } : {}),
          }),
      artifacts,
      requires: (stepRequiresByIdx.get(i) ?? []).map((r) => {
        const a = describeArtifact(workspaceRoot, r.path);
        return r.optional ? { ...a, optional: true } : a;
      }),
      status: displayStatus,
      startedAt: typeof s.startedAt === 'string' ? s.startedAt : null,
      finishedAt: typeof s.finishedAt === 'string' ? s.finishedAt : null,
      runStatus,
      isCurrentRunStep: !!runState && i === runCurrentStepIdx,
      rejectReason: runRejectByIdx.get(i),
      autoReviewVerdict: runVerdictByIdx.get(i),
      stepHasAutoReview: gate.auto,
      stepHasHumanReview: gate.human,
      dependsOn: stepDependsByIdx.get(i) ?? [],
      canUndoDone: !!runState && !!pipelineCfg
        && canUndoStepDone({ state: runState, pipeline: pipelineCfg, stepIdx: i }).ok,
      canRerun: !!runState && !!pipelineCfg
        && canRerunApprovedStep({ state: runState, pipeline: pipelineCfg, stepIdx: i }).ok,
      dirty: runState?.steps[i]?.dirty,
      dirtyUpstream: runState && pipelineCfg
        ? dirtyUpstreamOf({ state: runState, pipeline: pipelineCfg, stepIdx: i })
            .map((d) => ({ stepIdx: d.stepIdx, step: d.step, byStep: d.dirty.byStep }))
        : [],
      history,
      rejectCount,
      feedback: runFeedbackByIdx.get(i),
      ...(branchInfo && { branchInfo }),
    };
  });

  const inputs = readInputs(epicDir);

  // The state.json's overall status doesn't sync from the run-state
  // machine either, so when a runState is present, derive epic status
  // from it. `failed` is reserved for a run actually stuck on a rejection
  // — a rejected step with work still open elsewhere (a parallel branch,
  // an `optional` step) leaves the epic `in_progress`, which is what it
  // is. Falls back to state.json when no runState exists.
  const epicStatus = progress ? progress.status : asStatus(parsed.status);
  const currentStep = displayCursor
    ?? (typeof parsed.currentStep === 'number' ? parsed.currentStep : 0);

  return {
    id: epicId,
    title: typeof parsed.title === 'string' ? parsed.title : '',
    description: typeof parsed.description === 'string' ? parsed.description : '',
    status: epicStatus,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    tags: readEpicTags(parsed),
    ...(parsed.archived === true ? { archived: true } : {}),
    pipeline: typeof parsed.pipeline === 'string' ? parsed.pipeline : null,
    ...(() => {
      const recipe = pipelineCfg
        ? pipelineRecipeLabel(pipelineCfg, doc?.recipes as Array<{ id?: unknown; steps?: unknown }> | undefined)
        : undefined;
      return recipe ? { recipe } : {};
    })(),
    agent: typeof parsed.agent === 'string' ? parsed.agent : null,
    agents: Array.isArray(parsed.agents) ? (parsed.agents as unknown[]).map(String) : [],
    currentStep,
    stepStatuses: stepDetails.map((s) => s.status),
    stepDetails,
    inputs,
    inputsCount: Object.keys(inputs).length,
    statePath: stateFile,
    epicDir,
    ...epicFolderFacts(epicDir),
    strictMode: epicStrictMode(parsed as { strict_mode?: unknown }),
    runId: runState ? runState.runId : null,
  };
}

/**
 * Run states read for token attribution, by run file, valid for the mtime
 * they were read at. Attribution needs every run's step windows on every
 * refresh — overlap is a property of the whole set — but only a moved run
 * has new ones.
 */
const usageRunStates = new Map<string, { mtimeMs: number; run: RunState }>();

/**
 * Mutate the given epics in-place to fill in `tokenUsage` (epic-level) and
 * `stepDetails[].tokenUsage` (per-step) by attributing Claude jsonl records
 * to each epic's run state windows. Cheap on cache hit; async so a slow
 * jsonl walk doesn't block the sidebar refresh.
 */
export async function enrichEpicsWithUsage(
  workspaceRoot: string,
  epics: EpicSummary[],
): Promise<void> {
  const runs: RunState[] = [];
  const mtimes: number[] = [];
  for (const epic of epics) {
    if (!epic.runId) continue;
    const runFile = path.join(workspaceRoot, '.aidlc', 'runs', `${epic.runId}.json`);
    let stat: fs.Stats;
    try { stat = fs.statSync(runFile); } catch { continue; }
    let runState = usageRunStates.get(runFile)?.mtimeMs === stat.mtimeMs
      ? usageRunStates.get(runFile)!.run
      : null;
    if (!runState) {
      try { runState = RunStateStore.load(workspaceRoot, epic.runId); }
      catch { continue; }
      if (!runState) continue;
      usageRunStates.set(runFile, { mtimeMs: stat.mtimeMs, run: runState });
    }
    runs.push(runState);
    mtimes.push(stat.mtimeMs);
  }
  if (runs.length === 0) return;

  const usageByRunId = await getOrComputeWorkspaceEpicUsage(workspaceRoot, runs, mtimes);

  for (const epic of epics) {
    if (!epic.runId) continue;
    const u = usageByRunId.get(epic.runId);
    if (!u) continue;
    epic.tokenUsage = u;
    // Match per-step usage onto stepDetails by agent id (in order, so reruns
    // of the same agent map to the same step).
    for (let i = 0; i < epic.stepDetails.length; i++) {
      const sd = epic.stepDetails[i];
      const su = u.steps[i];
      if (su && su.agent === sd.agent) {
        sd.tokenUsage = su;
      }
    }
  }
}

function readInputs(epicDir: string): Record<string, string> {
  const inputsFile = path.join(epicDir, 'inputs.json');
  if (!fs.existsSync(inputsFile)) { return {}; }
  try {
    const parsed = JSON.parse(fs.readFileSync(inputsFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') { return {}; }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
    return out;
  } catch { return {}; }
}

/**
 * Mirror the runtime `RunState` into the epic's `state.json` so the
 * persistent on-disk record stays in sync with the state machine. The
 * epic-state file is what gets committed (under `docs/epics/<id>/`), so
 * preserving step history + statuses there means another teammate who
 * pulls the repo can see the full audit trail without needing the local
 * `.aidlc/runs/` files.
 *
 * Convention: `runState.runId === epicId`. No-op when the epic dir
 * doesn't exist (the run isn't bound to an epic — e.g. a standalone
 * pipeline run kicked off from the sidebar).
 *
 * Idempotent: writes the full updated JSON each call. Failures are
 * surfaced to the caller; runCommands wraps this in try/catch so a
 * mirror failure can't block a state-machine transition.
 */
// `mirrorRunStateToEpic` lives in @aidlc/core now (shared with the CLI so both
// front doors write the same epic state.json). Re-exported here so existing
// importers (`./epicsList`) keep working unchanged.
export { mirrorRunStateToEpic };

export interface MigrationReport {
  migrated: string[];
  backfilled: string[];
  skipped: Array<{ epicId: string; reason: string }>;
  errors: Array<{ epicId: string; reason: string }>;
}

/**
 * Walk every epic dir under <state.root>:
 *
 *   - Has a matching `.aidlc/runs/<id>.json`         → mirror it back
 *     into state.json so the on-disk schema picks up
 *     `revision` / `runStatus` / `history` / `feedback` /
 *     `autoReviewVerdict` / `artifactsProduced` and the epic-level
 *     `updatedAt`.
 *   - No runState but state.json exists (legacy flow)   → reconstruct a
 *     runState from state.json (per-step status mapping + inputs.json
 *     context + artifacts dir scan), persist it, then mirror back so
 *     the epic gets a full live run-state machine going forward.
 *   - Pipeline missing from workspace.yaml or unparseable state.json
 *     → record as an error and continue.
 *
 * Idempotent — re-running on a fully-migrated workspace is a no-op
 * since `mirrorRunStateToEpic` writes the same fields again and the
 * backfill branch only fires when no runState exists.
 */
export function migrateEpicStateFiles(workspaceRoot: string): MigrationReport {
  const report: MigrationReport = { migrated: [], backfilled: [], skipped: [], errors: [] };
  const doc = readYaml(workspaceRoot);
  const dir = epicsRoot(workspaceRoot, doc);
  if (!fs.existsSync(dir)) { return report; }

  const folders = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  for (const epicId of folders) {
    const stateFile = path.join(dir, epicId, 'state.json');
    if (!fs.existsSync(stateFile)) { continue; }
    try {
      let runState = RunStateStore.load(workspaceRoot, epicId);
      let didBackfill = false;
      if (!runState) {
        const built = backfillRunStateFromEpic(workspaceRoot, epicId, doc);
        if (!built.ok) {
          report.skipped.push({ epicId, reason: built.reason });
          continue;
        }
        RunStateStore.save(workspaceRoot, built.runState);
        runState = built.runState;
        didBackfill = true;
      }
      mirrorRunStateToEpic(workspaceRoot, runState, doc);
      if (didBackfill) {
        report.backfilled.push(epicId);
      } else {
        report.migrated.push(epicId);
      }
    } catch (err) {
      report.errors.push({
        epicId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return report;
}

/**
 * Reconstruct a runtime `RunState` from a legacy epic's `state.json`.
 *
 * Used when the user pulls a project that was created before the v2
 * runner existed (so docs/epics/ has rich state.json but no runs/*.json).
 * We can't recover what happened before the upgrade — there's no audit
 * trail to mine — but we CAN materialize a usable starting point so the
 * UI's gate panel + slash-command + Mark-step-done flow lights up.
 *
 * Mapping rules:
 *   stepStates[i].status === 'done'         → 'approved'
 *   stepStates[i].status === 'in_progress'  → 'awaiting_work'
 *   stepStates[i].status === 'failed'       → 'rejected'
 *   stepStates[i].status === 'pending'/_    → 'pending'
 *
 *   epic.status === 'done'                  → run.status 'completed'
 *   any step rejected                       → run.status 'running'
 *   else                                    → run.status 'running'
 *
 *   step.artifactsProduced                  → derived from the pipeline's
 *                                             `produces` paths if the file
 *                                             actually exists on disk.
 *
 * `context` reuses the epic's inputs.json (capability bindings) plus
 * `epic = epicId` so produces-path placeholders resolve.
 *
 * Returns `{ ok: false, reason }` when the epic's pipeline is no longer
 * declared in workspace.yaml (we can't know step requires/produces) or
 * state.json is unparseable.
 */
function backfillRunStateFromEpic(
  workspaceRoot: string,
  epicId: string,
  doc: YamlDocument | null,
): { ok: true; runState: RunState } | { ok: false; reason: string } {
  const stateFile = path.join(epicsRoot(workspaceRoot, doc), epicId, 'state.json');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) ?? {};
    if (typeof parsed !== 'object' || parsed === null) { return { ok: false, reason: 'state.json malformed' }; }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  const pipelineId = typeof parsed.pipeline === 'string' ? parsed.pipeline : '';
  if (!pipelineId) {
    return { ok: false, reason: 'epic has no pipeline binding' };
  }
  const pipelineCfg = (doc?.pipelines as PipelineConfig[] | undefined)?.find(
    (p) => p.id === pipelineId,
  );
  if (!pipelineCfg || !Array.isArray(pipelineCfg.steps)) {
    return { ok: false, reason: `pipeline "${pipelineId}" not found in workspace.yaml` };
  }

  const inputsFile = path.join(epicsRoot(workspaceRoot, doc), epicId, 'inputs.json');
  const inputs = fs.existsSync(inputsFile) ? readInputs(path.dirname(inputsFile)) : {};
  const context: Record<string, string> = { epic: epicId, ...inputs };

  const stepStatesRaw = Array.isArray(parsed.stepStates)
    ? (parsed.stepStates as Array<Record<string, unknown>>)
    : [];

  const epicStatus = asStatus(parsed.status);
  const epicCurrentStep = typeof parsed.currentStep === 'number'
    ? parsed.currentStep
    : 0;

  const artifactsDir = path.join(epicsRoot(workspaceRoot, doc), epicId, 'artifacts');
  const existingArtifacts = fs.existsSync(artifactsDir)
    ? new Set(fs.readdirSync(artifactsDir).filter((n) => !n.startsWith('.')))
    : new Set<string>();

  const steps = pipelineCfg.steps.map((raw, i) => {
    const norm = normalizeStep(raw as PipelineStepConfig);
    const legacy = stepStatesRaw[i] ?? {};
    const legacyStatus = asStepStatus(legacy.status);
    const status: StepStatus =
      legacyStatus === 'skipped' || !norm.enabled
        ? 'skipped'
        : legacyStatus === 'done'
        ? 'approved'
        : legacyStatus === 'in_progress'
        ? 'awaiting_work'
        : legacyStatus === 'failed'
        ? 'rejected'
        : 'pending';
    // Resolve produces against the epic context, then check disk for any
    // file whose basename matches an existing artifact.
    const produces = norm.produces.map((p) => resolveArtifactPath(p, context, relativeEpicRoot(doc)));
    const artifactsProduced = produces.filter((p) => {
      const base = path.basename(p);
      return existingArtifacts.has(base);
    });
    return {
      stepIdx: i,
      agent: norm.agent,
      // Reconstructed from the pipeline, so the identity is available and
      // worth recording — this run had none of its own history to lose.
      ...(norm.name === undefined ? {} : { name: norm.name }),
      revision: 1,
      status,
      startedAt: typeof legacy.startedAt === 'string' ? legacy.startedAt : undefined,
      finishedAt: typeof legacy.finishedAt === 'string' ? legacy.finishedAt : undefined,
      artifactsProduced,
      history: [],
    };
  });

  const runStatus: RunState['status'] =
    epicStatus === 'done' && steps.every((s) => s.status === 'approved' || s.status === 'skipped')
      ? 'completed'
      : 'running';

  const runState: RunState = {
    schemaVersion: RUN_STATE_SCHEMA_VERSION,
    runId: epicId,
    pipelineId,
    context,
    startedAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    currentStepIdx: Math.min(Math.max(epicCurrentStep, 0), Math.max(0, steps.length - 1)),
    status: runStatus,
    steps,
  };

  return { ok: true, runState };
}
