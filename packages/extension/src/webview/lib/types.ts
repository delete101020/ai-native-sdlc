/**
 * Webview-side type definitions mirroring the host's @aidlc/core shapes.
 * Copied (not imported) because @aidlc/core targets Node and is bundled
 * into the host. The types are stable enough to keep in sync manually.
 */

export type ProjectMode = 'reference' | 'workspace' | 'clone';

export interface ExtraProject {
  type: 'local' | 'github';
  ref: string;
  label: string;
  /** How the project is consumed:
   *  - `reference` — agent reads via API / path, not opened in VS Code
   *  - `workspace` — added to VS Code multi-root workspace (local only)
   *  - `clone` — GitHub repo cloned locally, then added to workspace */
  mode: ProjectMode;
}

export type ThemeMode = 'auto' | 'light' | 'dark';

export type StepStatus =
  | 'pending'
  | 'awaiting_work'
  | 'awaiting_auto_review'
  | 'awaiting_review'
  | 'approved'
  | 'rejected'
  /** `enabled: false` in the pipeline — never opens, not part of the run. */
  | 'skipped';

export type RunStatus = 'running' | 'completed' | 'failed';

/** Status normalized for the StatusBadge UI component. */
export type UiStatus =
  | 'in_progress'
  | 'done'
  | 'rejected'
  | 'pending'
  | 'awaiting_review'
  | 'awaiting_work'
  /** Step was previously approved but a downstream `requestStepUpdate`
   * reset it to pending — its history is intact, just needs to be redone. */
  | 'awaiting_update'
  /** Disabled in the pipeline — the run passes over it. */
  | 'skipped';

export interface ArtifactPath {
  path: string;
  exists: boolean;
  /** Declared `{ path, optional: true }` — absence is not a gap. */
  optional?: boolean;
}

/**
 * One agent dispatch the host is still waiting on. Mirrors
 * `src/v2/agentActivity.ts` — keep the two in step.
 *
 * Its absence is not evidence of absence: the host only sees agents it
 * launched itself, so a step the user is working in their own Claude window
 * has no entry. The UI therefore uses this to *add* a running state, never to
 * assert that nothing is running.
 */
export interface AgentActivity {
  runId: string;
  stepIdx: number | null;
  /** The prompt that was dispatched — shown in the tooltip. */
  command: string;
  /** Epoch ms, for the elapsed-time label. */
  startedAt: number;
  /**
   * True when the host will be told the moment the command finishes. False
   * means it is relying on the terminal closing or the step advancing, so the
   * UI offers a dismiss instead of implying certainty.
   */
  tracked: boolean;
}

/**
 * Every live dispatch for a run, keyed by run id. A list because a DAG opens
 * its parallel steps together and each can have its own agent on it.
 */
export type AgentActivityMap = Record<string, AgentActivity[]>;

/**
 * A dispatch whose agent stopped while its step still waits on the user.
 * Mirrors `AgentStop` in `src/v2/agentActivity.ts`.
 */
export interface AgentStop extends AgentActivity {
  /** Epoch ms when the end signal arrived. */
  stoppedAt: number;
  /** The command returned (`exited`), or its terminal was closed. */
  reason: 'exited' | 'closed';
  /** The command's exit code, when the shell reported one. */
  exitCode?: number;
}

/** Stops keyed by run id. */
export type AgentStopMap = Record<string, AgentStop[]>;

export interface ActiveRun {
  runId: string;
  /** Set when this run belongs to an epic (`runId === epic.id`); undefined for
   * a bare run started from the Builder's Run button. */
  epicId?: string;
  pipelineId: string;
  currentStepIdx: number;
  totalSteps: number;
  currentAgent: string;
  stepAgents: string[];
  currentStepStatus: StepStatus | string;
  revision: number;
  rejectReason?: string;
  feedback?: string;
  produces: ArtifactPath[];
  requires: ArtifactPath[];
  currentSlashCommand?: string;
}

export interface RecentEpicRef {
  id: string;
  title: string;
  status: string;
  statePath: string;
  /** "step 3/6 · implement", or '' for an epic with no steps. */
  step: string;
  watched: boolean;
  /** Archived in the Epics view — still listed here because it is watched. */
  archived?: boolean;
  /** Not watched — listed only while an agent is running on it or has
   * stopped and is waiting on the user. */
  transient?: boolean;
}

export interface SlashCommandRef {
  name: string;
  target: string;
}

export interface TemplateRef {
  id: string;
  name: string;
  description: string;
}

export interface PipelineRef {
  id: string;
  stepCount: number;
  onFailure: 'stop' | 'continue';
}

export interface SkillTemplateRef {
  id: string;
  description: string;
  /** Coarse grouping used by the AddSkill picker to split a long flat
   *  list into filterable category tabs (general / frontend / backend
   *  / mobile / devops / data / refactor / docs). */
  category: string;
}

export type McpStatus = 'connected' | 'needs_auth' | 'failed' | 'unknown';

export interface McpServerInfo {
  name: string;
  endpoint: string;
  transport: string;
  status: McpStatus;
  statusText: string;
}

export type SuggestionSeverity = 'high' | 'med' | 'low';

export interface CostSuggestion {
  rule: string;
  severity: SuggestionSeverity;
  scope: string;
  evidence: string;
  /** Why the pattern hurts — mirror of `costSuggestions.Suggestion.why`. */
  why: string;
  action: string;
  /** USD; 0 when the rule doesn't quantify a saving. */
  estSavings: number;
}

// ── Token report ──────────────────────────────────────────────────────────
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  calls: number;
}

export interface OverviewStats {
  sessions: number;
  projects: number;
  calls: number;
  cacheHitRate: number;
  totalTokens: number;
  totalCost: number;
}

export interface ModelRow extends UsageTotals {
  model: string;
  hitRate: number;
  costShare: number;
}

export interface DailyRow extends UsageTotals {
  date: string;
}

export interface ProjectRow extends UsageTotals {
  account: string;
  project: string;
  displayPath: string;
  lastActive: string;
  costShare: number;
}

export interface HeatmapRow {
  dow: number;
  label: string;
  hours: number[];
  rowTotal: number;
}

export interface TokenReport {
  generatedAt: string;
  windowDays: number;
  overview: OverviewStats;
  byModel: ModelRow[];
  daily: DailyRow[];
  topProjects: ProjectRow[];
  heatmap: HeatmapRow[];
  heatmapPeak: number;
  suggestions: CostSuggestion[];
  estPotentialSavings: number;
}

export interface TokenReportPanelState {
  report: TokenReport | null;
  loading: boolean;
  error: string | null;
  windowDays: number;
  /** Accounts with usage in the window — the Account filter's options. */
  accounts: string[];
  /** Selected account; `null` = every account combined. */
  account: string | null;
}

/** Live snapshot of the agents-observe server, pushed to the Monitor panel. */
export interface AgentObserveStatus {
  serverUp: boolean;
  version: string | null;
  runtime: string | null;
  /** Live consumers — Claude Code sessions currently reporting events. */
  activeConsumers: number | null;
  /** Dashboard browser tabs currently connected. */
  activeClients: number | null;
  /** Total sessions recorded in the db. */
  sessionCount: number | null;
  /** Total events recorded in the db. */
  eventCount: number | null;
  error?: string;
}

/** State for the "Agents" tab of the unified Monitor panel. */
export interface MonitorAgentsState {
  status: AgentObserveStatus;
  dashboardUrl: string;
  dataDir: string;
}

export type MonitorTab = 'tokens' | 'agents' | 'insights';

// ── Session Insights (mirrors src/v2/sessionInsights.ts — keep in sync) ──────

export interface TurnPoint {
  ts: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  contextTokens: number;
  cost: number;
  cumulativeCost: number;
  tools: string[];
}

export interface PromptEntry {
  ts: string;
  text: string;
  source: string | null;
  permissionMode: string | null;
}

export interface HookEvent {
  ts: string;
  subtype: string;
  command: string;
  durationMs: number;
  error: string | null;
}

export interface HookCommandSummary {
  command: string;
  events: string[];
  count: number;
  totalMs: number;
  errorCount: number;
  lastError: string | null;
}

export interface CompactionEvent {
  ts: string;
  preTokens: number | null;
  trigger: string | null;
}

export interface ToolCount {
  name: string;
  count: number;
}

export interface RetrievalSummary {
  byTool: ToolCount[];
  fileReads: number;
  webSearches: number;
  webFetches: number;
  mcpReads: number;
  readPaths: string[];
}

export interface SubagentInsight {
  agentId: string;
  agentType: string | null;
  parentToolUuid: string | null;
  startedAt: string | null;
  endedAt: string | null;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cost: number;
  tools: ToolCount[];
}

export interface SessionTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cost: number;
}

export interface SessionInsight {
  sessionId: string;
  project: string;
  projectPath: string;
  cwd: string;
  title: string | null;
  gitBranch: string | null;
  version: string | null;
  startedAt: string | null;
  endedAt: string | null;
  totals: SessionTotals;
  cache: { hitRatio: number; readTokens: number; creationTokens: number };
  context: { peakTokens: number; lastTokens: number };
  turns: TurnPoint[];
  prompts: PromptEntry[];
  hooks: HookEvent[];
  hookSummary: HookCommandSummary[];
  compactions: CompactionEvent[];
  fileEdits: number;
  retrieval: RetrievalSummary;
  toolUse: ToolCount[];
  subagents: SubagentInsight[];
}

export interface SessionListItem {
  sessionId: string;
  project: string;
  projectPath: string;
  jsonlPath: string;
  mtimeMs: number;
  sizeBytes: number;
}

/** State for the "Insights" tab of the unified Monitor panel. */
export interface InsightPanelState {
  sessions: SessionListItem[];
  selectedPath: string | null;
  insight: SessionInsight | null;
  loading: boolean;
}

/** Live OTel snapshot (mirrors src/v2/otelReceiver.ts). */
export interface OtelModelRow { model: string; tokens: number; cost: number; }
export interface OtelSnapshot {
  listening: boolean;
  port: number;
  receiving: boolean;
  lastEventAt: number | null;
  tokensByType: Record<string, number>;
  totalTokens: number;
  totalCostUsd: number;
  byModel: OtelModelRow[];
  sessions: number;
  linesAdded: number;
  linesRemoved: number;
  commits: number;
  envConfigured: boolean;
}

/** Which file a resolved `epic_id_prefix` came from; null when there is none. */
export type EpicIdPrefixSource = 'user' | 'workspace' | null;

export interface SidebarState {
  hasFolder: boolean;
  workspaceName: string;
  configExists: boolean;
  agentsCount: number;
  skillsCount: number;
  pipelinesCount: number;
  epicsCount: number;
  /** Every watched epic, in the Epics view's order. */
  myEpics: RecentEpicRef[];
  /** Saved Epics-list views, each with the epics it matches, in its own sort. */
  epicViews?: Array<{ name: string; epics: RecentEpicRef[] }>;
  slashCommands: SlashCommandRef[];
  builtinTemplates: TemplateRef[];
  projectTemplates: TemplateRef[];
  activeRuns: ActiveRun[];
  /** Lightweight pipeline list for the inline Start-Run modal. */
  pipelines: PipelineRef[];
  /** All existing run ids (any status) — used by the modal to validate uniqueness. */
  runIds: string[];
  /** True when ~/aidlc-demo-project already exists. The "Load Demo Project"
   * button uses this to pop an inline modal asking re-seed vs open-as-is
   * instead of letting the host show a VS Code notification. */
  demoProjectExists: boolean;
  /** MCP servers Claude is currently connected to. null = first load is in
   * flight, [] = none configured. */
  mcpServers: McpServerInfo[] | null;
  mcpLoading: boolean;
  mcpError: string | null;
  /** Extra projects from any in-progress epic (for sidebar display). */
  extraProjects?: ExtraProject[];
  /** `artifact_language` from workspace.yaml, or null when unset. Drives the
   * sidebar's language picker — the setting governs the prose in every
   * artifact, and without a control the only way to reach it was the YAML. */
  artifactLanguage: string | null;
  /** The two letters that scope this checkout’s suggested epic ids, so two
   * people on one repo are never offered the same id. Null when neither
   * `.aidlc/user.yaml` nor `workspace.yaml` declares one. */
  epicIdPrefix: string | null;
  /** `epic_id_label` from workspace.yaml, or `EPIC`: the word new ids start with. */
  epicIdLabel: string;
  /** Which file {@link epicIdPrefix} came from. `workspace` means it was
   * inherited from the shared, committed file and is not this person’s own
   * — the sidebar offers to move it. */
  epicIdPrefixSource: EpicIdPrefixSource;
  /** Two letters derived from `git config user.name`, pre-filled into the
   * warning below. A guess: it never reaches an id until accepted. */
  epicIdPrefixSuggestion: string | null;
  /** True when this checkout has neither chosen a prefix of its own nor
   * declined to have one. */
  epicIdPrefixNeedsSetup: boolean;
  /**
   * Dispatches this VS Code window launched and has not seen finish, keyed by
   * run id — one entry per step, since a DAG can have an agent on several at
   * once. Only covers work the extension dispatched: a step run from the
   * user's own Claude window is invisible to it.
   */
  agentActivity: AgentActivityMap;
  /** Agents that stopped while their step waits on the user, keyed by run id. */
  agentStops?: AgentStopMap;
}

export type AssetScope = 'project' | 'aidlc' | 'global';

export interface AgentSummary {
  id: string;
  scope: AssetScope;
  filePath: string;
  description?: string;
  /** Primary skill id (first entry) — kept for back-compat. */
  skill?: string;
  /** All skills the agent can use. */
  skills?: string[];
  model?: string;
  /**
   * Which harness executes this agent (`default` = Claude Code, `codex`, …).
   * Surfaced next to the model so a mixed pipeline shows, at a glance, which
   * phases left Claude (docs/design/MULTI_PROVIDER_ALIGNMENT.md §P3).
   */
  runner?: string;
  integrations?: string[];
  /** Human label of the built-in preset that contributed this entry (e.g. "SDLC Pipeline"). Absent for user-created entries. */
  builtinFrom?: string;
}

export interface SkillSummary {
  id: string;
  scope: AssetScope;
  filePath: string;
  description?: string;
  builtinFrom?: string;
}

export interface PipelineStepSummary {
  agent: string;
  name?: string;
  /** Step-level description from the pipeline YAML, when set. */
  description?: string;
  /** Skills this step makes available to the agent. */
  skills?: string[];
  /** Set when `skills` are alternatives to pick one of; preselected at run. */
  default_skill?: string;
  enabled: boolean;
  produces: string[];
  /** Content markers asserted against the produced files (E1). */
  produces_contains?: string[];
  requires: string[];
  /** Subset of `requires` declared `{ path, optional: true }`. */
  requires_optional?: string[];
  /** Agent ids this step waits for. Non-empty turns the workflow into a DAG. */
  depends_on?: string[];
  human_review: boolean;
  auto_review: boolean;
  auto_review_runner?: string;
  /** Max ms the auto_review validator may run before it's aborted (C2). */
  auto_review_timeout_ms?: number;
  /** `on_reject.send_back_to`: the earlier step an auto-review reject reopens. */
  send_back_to?: string;
  /** Runs as a series of sessions, each ending its report on `Status: continue|done`. */
  batches?: boolean;
  /** Batches one Run to completion may run before stopping; unset = the default. */
  max_batches?: number;
}

export interface PipelineSummary {
  id: string;
  steps: PipelineStepSummary[];
  on_failure: 'stop' | 'continue';
  builtin?: boolean;
  /**
   * Source pipeline id, set when this pipeline was assembled from a recipe.
   * Present means it belongs to one epic and is not a reusable workflow.
   */
  derivedFrom?: string;
  /**
   * Epic that owns this pipeline's definition (it was read from
   * `docs/epics/<id>/pipeline.yaml`). Like `derivedFrom` it means "belongs to
   * one epic", but it survives epic pipelines written before `derived_from`
   * existed, so pickers filter on both.
   */
  ownedByEpic?: string;
  /** Human label for built-in pipelines (e.g. "iOS Native Pipeline"). User-defined pipelines leave this undefined. */
  name?: string;
  /**
   * Epic id whose run state indexes into this pipeline's steps by position.
   * Set means the step count and order are load-bearing elsewhere, so the
   * shape-editing controls are hidden. See `epicPinningPipeline` on the host
   * for why. Gates and `depends_on` stay editable — they move no step.
   */
  pinnedByEpic?: string;
  /** Meant to run unattended: Run to completion checks it is safe to leave first. */
  autopilot?: boolean;
  /** Send-backs the loop may make before stopping for a person; unset = 3. */
  max_send_backs?: number;
}

/**
 * Start-Epic pre-filled to park work found in `parentEpicId` as an epic of its
 * own (mirrors core `FollowUpDefaults`, sent by the host on `openFollowUpModal`).
 */
export interface FollowUpContext {
  parentEpicId: string;
  parentTitle: string;
  key: string;
  epicId: string;
  tags: string[];
  /** The workflow the parent runs on, when it can still be picked. */
  target?: { kind: 'recipe' | 'pipeline'; id: string };
}

/** A task-type recipe surfaced in the Start-Epic modal (mirrors host RecipeSummary). */
export interface RecipeSummary {
  id: string;
  description?: string;
  /** Source pipeline id the recipe draws from. */
  from: string;
  /** Selected step ids, in order. */
  steps: string[];
  /** Resolved agent ids (ordered) — for capability prompts. */
  agents: string[];
  /** One of AIDLC's own recipes (vs. one this workspace wrote). */
  builtin?: boolean;
}

export interface AutoReviewVerdict {
  decision: 'pass' | 'reject';
  reason: string;
  at: string;
  runner: string;
  /** The earlier step the validator asked to send the work back to (name, agent or index). */
  sendBackTo?: string | number | null;
}

/**
 * Mirror of core's `StepDirtyMark` — why an approved step is now suspect.
 */
export interface StepDirtyMark {
  since: string;
  byStepIdx: number;
  byStep: string;
  byRevision: number;
}

export type StepHistoryEntry =
  | {
      kind: 'reject';
      at: string;
      revision: number;
      reason?: string;
      sentBackToIdx: number;
      /** Model the rejected revision ran, on an agent with several `models`. */
      model?: string;
      /** Skill the rejected revision ran, on a step with alternatives. */
      skill?: string;
    }
  | {
      kind: 'rerun';
      at: string;
      revision: number;
      feedback?: string;
    }
  | {
      kind: 'auto_review';
      at: string;
      revision: number;
      decision: 'pass' | 'reject';
      reason: string;
      runner: string;
    }
  | {
      kind: 'approve';
      at: string;
      revision: number;
      /** Model the approved revision ran, on an agent with several `models`. */
      model?: string;
      /** Skill the approved revision ran, on a step with alternatives. */
      skill?: string;
      /** Approved by Run to completion's auto-approve, not a person. */
      auto?: true;
    }
  | {
      // A "Mark step done" taken back — same revision, nothing rerun.
      kind: 'undo';
      at: string;
      revision: number;
      from: StepStatus;
    }
  | {
      // An upstream step was rerun under this one. The status does not
      // change — the step is still done — so this is the only trace.
      kind: 'dirty';
      at: string;
      revision: number;
      byStep: string;
      byStepIdx: number;
    }
  | {
      // The exec loop stopped the agent before it finished — its
      // timeout_minutes ran out, or someone pressed Stop now.
      kind: 'interrupted';
      at: string;
      revision: number;
      why: 'timeout' | 'stopped';
      minutes?: number;
    }
  | {
      // One session of a `batches: true` step ended on `Status: continue`;
      // the step is still being worked on the same revision.
      kind: 'batch';
      at: string;
      revision: number;
      batch: number;
      costUsd?: number;
    }
  | {
      // Feedback given at launch ("Run with feedback") that the step did not
      // already carry. Same revision; the agent reads it from the run file.
      kind: 'feedback';
      at: string;
      revision: number;
      feedback: string;
    }
  | {
      // A /annotate-artifact round that edited the .md, merged from the
      // artifacts folder's `.annotation-history.json` at read time.
      kind: 'annotate';
      at: string;
      revision: number;
      author?: string;
      note?: string;
      summary?: string;
    };

/** Mirror of `epicTokenAttribution.HistoryEventUsage` — kept in sync by hand. */
export interface HistoryEventUsage {
  totalTokens: number;
  cost: number;
  calls: number;
}

/** Mirror of `epicTokenAttribution.StepUsage`. */
export interface StepUsage {
  agent: string;
  startedAt: string | null;
  endedAt: string | null;
  cost: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  calls: number;
  history?: HistoryEventUsage[];
}

/** Mirror of `epicTokenAttribution.EpicUsage`. */
export interface EpicUsage {
  total: { cost: number; totalTokens: number; calls: number };
  steps: StepUsage[];
  hasOverlap: boolean;
  computedAt: number;
}

/** One entry of a step's `produces` list, resolved host-side. */
export interface StepArtifact {
  /** Workspace-relative (or absolute) path — send it back as `path` when
   *  asking the host to open or reveal this artifact. */
  path: string;
  /** Display label — the basename, or `name/` for a directory. */
  label: string;
  exists: boolean;
  /** A folder (declared with a trailing slash, or found as one on disk):
   *  reveal it in the explorer rather than opening it as a file. */
  isDirectory: boolean;
  /** Declared `{ path, optional: true }` — absence is expected, not a gap. */
  optional?: boolean;
}

export interface EpicStepDetailFull {
  agent: string;
  /** Phase id / slash command name (e.g. `plan`, `test-plan`) when the
   *  pipeline step carries a separate `name:` distinct from `agent:`. */
  stepName?: string;
  /** What this step does: the step's `description`, else the frontmatter
   *  description of its only skill. Absent → the card shows the agent's. */
  stepDescription?: string;
  /** Resolved slash command for this step (`/implement` or
   *  `/sdlc-parallel-full-implement`), from workspace.yaml slash_commands. */
  slashCommand?: string;
  /** Set when the step's skills are alternatives (`default_skill`): the
   *  skills the card offers, each with the command that runs it. */
  skillChoices?: Array<{ id: string; slashCommand: string; description?: string }>;
  /** The alternative preselected: last launched, else the default. */
  selectedSkill?: string;
  /** The step's `default_skill`. */
  defaultSkill?: string;
  /** Set when the agent offers several `models`: the ones the card can pick. */
  modelChoices?: string[];
  /** The model preselected: last picked, else the agent's `model`. */
  selectedModel?: string;
  /** The agent's `model`. */
  defaultModel?: string;
  /** Runner each of {@link modelChoices} runs on (`default` = Claude Code). */
  modelChoiceRunners?: Record<string, string>;
  /** Basename of the step's first `produces:` path — the file the user
   *  expects to see written by this step (e.g. `PRD.md`). Falls back to
   *  the agent meta artifact when the step doesn't declare one. */
  artifact?: string;
  /** Workspace-relative path of that same `produces:` entry, run-context
   *  resolved — set even when the artifact lives outside the epic folder. */
  artifactPath?: string;
  /** Whether `artifactPath` exists, checked host-side against the workspace
   *  root the way `markStepDone` does. Authoritative when present. */
  artifactExists?: boolean;
  /** Artifact exists but predates this step — inherited, not produced here. */
  artifactStale?: boolean;
  /** `artifactPath` is an optional `produces` entry (the step declares only
   *  optional ones), so its absence never blocks *Mark step done*. */
  artifactOptional?: boolean;
  /** Every artifact this step emits — the step's recorded `artifactsProduced`
   *  when it has run, else its declared `produces`. `artifact` above is the
   *  first of these; the rest had no way out to the panel before. Optional so
   *  a host bundle that predates the field renders the headline one alone. */
  artifacts?: StepArtifact[];
  /** The step's `requires` (upstream inputs), checked on disk host-side.
   *  `optional` ones never block *Mark step done*. */
  requires?: StepArtifact[];
  /** `skipped` — disabled in the pipeline; left out of every count. */
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';
  runStatus: StepStatus | null;
  isCurrentRunStep: boolean;
  rejectReason?: string;
  autoReviewVerdict?: AutoReviewVerdict;
  stepHasAutoReview: boolean;
  stepHasHumanReview: boolean;
  /** Agent ids this step waits for (DAG edges) — empty for sequential. */
  dependsOn?: string[];
  /** Host's verdict on whether this step's "Mark step done" can still be taken
   *  back. Optional so a host bundle predating the field simply hides the
   *  button rather than offering an undo the host would refuse. */
  canUndoDone?: boolean;
  /** Host's verdict on whether this already-approved step can be rerun in
   *  place, keeping the finished work downstream. Optional so a host bundle
   *  predating the field simply hides the button. */
  canRerun?: boolean;
  /** Set when an upstream step was rerun after this one finished. The step is
   *  still done — this changes no status, it only says the output was built on
   *  an input that has since changed. */
  dirty?: StepDirtyMark;
  /** The dirty steps this one transitively depends on. Non-empty means
   *  starting work here risks building on stale upstream output. */
  dirtyUpstream?: Array<{ stepIdx: number; step: string; byStep: string }>;
  startedAt?: string;
  finishedAt?: string;
  /** Append-only timeline of significant transitions (reject / rerun /
   * auto_review / approve). Surfaced verbatim from the run state. */
  history?: StepHistoryEntry[];
  /** Number of times this step has been rejected (cached count for display). */
  rejectCount?: number;
  /** Carried feedback (from cascade reject blame or manual rerun feedback). */
  feedback?: string;
  /** Token usage attributed to this step. */
  tokenUsage?: StepUsage;
}

export interface EpicSummary {
  id: string;
  title: string;
  description: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
  /** Weighted completion 0–100: steps that run as peers count as one stage. */
  progress: number;
  /** Stages the pipeline has. Absent on an older host bundle. */
  stages?: number;
  /** Stages finished: a stage of peers is done once any one of them is. */
  stagesDone?: number;
  statePath: string;
  stepDetails: EpicStepDetailFull[];
  currentStep: number;
  pipeline: string | null;
  /** Recipe the epic was started with; `modified` = steps have since drifted from it. */
  recipe?: { id: string; modified: boolean };
  agent: string | null;
  runId: string | null;
  inputs: Record<string, string>;
  epicDir: string;
  existingArtifacts: string[];
  createdAt: string;
  /** Canonical (uppercase) tags from state.json. Optional so an older host
   *  bundle that predates tags renders as "no tags" rather than crashing. */
  tags?: string[];
  /** `archived: true` in state.json — hidden from the list unless the Archived chip is on. */
  archived?: boolean;
  /** `strict_mode` from state.json: false = phases stay proportional to the
   *  work. Absent on disk reads as true. */
  strictMode: boolean;
  /** True when `signal.json` sits in the epic folder — i.e. this is an incident
   *  epic opened by stage 6, and a follow-up epic can be derived from it. */
  hasSignal?: boolean;
  /** True when `followups.json` sits in the epic folder — a step handed work
   *  forward, and child epics can be opened from its items. */
  hasFollowUps?: boolean;
  /** Follow-up hook runs (`on_followups_opened` / `on_followup_done`) that
   *  failed and no Sync follow-ups has covered yet. Newest first. */
  followUpHookFailures?: Array<{
    hook: string;
    event: string;
    command: string;
    exitCode: number | null;
    stderr: string;
    at: string;
    children: string[];
  }>;
  /** True when this folder has no state.json/pipeline and the summary was
   *  synthesized from the `.md` files in its artifacts/ folder. Steps are a
   *  straight lifecycle-ordered list with no run controls. */
  artifactsOnly?: boolean;
  /** Aggregate token usage for the epic. */
  tokenUsage?: EpicUsage;
}

export interface AgentMeta {
  name: string;
  description: string;
  inputs: string;
  outputs: string;
  artifact: string;
  /** Capability ids declared on the agent (used by Start Epic to ask for run-time bindings). */
  capabilities?: string[];
}

export interface WorkspaceState {
  hasFolder: boolean;
  workspaceName: string;
  configExists: boolean;
  agents: AgentSummary[];
  skills: SkillSummary[];
  pipelines: PipelineSummary[];
  /** Task-type recipes for the Start-Epic modal's auto-generate path. */
  recipes: RecipeSummary[];
  epics: EpicSummary[];
  /** id → display metadata (pulled from workspace.yaml) for the step-detail card. */
  agentMeta: Record<string, AgentMeta>;
  /** id → slash command string (with leading /). First wins on duplicates. */
  slashCommandsByAgent: Record<string, string>;
  /** Counts for the tab badges. */
  agentsCount: number;
  skillsCount: number;
  pipelinesCount: number;
  epicsCount: number;
  /** All existing run ids (any status) — for inline Start-Run modal uniqueness check. */
  runIds: string[];
  /** Built-in skill templates surfaced for the inline AddSkill modal. */
  skillTemplates: SkillTemplateRef[];
  /** The built-in AIDLC SDLC pipeline — used by the Add-pipeline modal's
   *  "Load AIDLC default" button to prefill steps. */
  defaultPipeline?: PipelineSummary;
  /** Suggested next sequential id for the inline Start-Epic modal (e.g. EPIC-007). */
  nextEpicId: string;
  /** This checkout's epic id prefix, or null. Drives "My epics" sorting.
   * Optional so an older host bundle simply disables that option. */
  epicIdPrefix?: string | null;
  /** True when this checkout has neither chosen an `epic_id_prefix` of its
   * own nor declined one, so the Start Epic modal warns where the id is
   * actually chosen. */
  epicIdPrefixNeedsSetup: boolean;
  /** Two letters derived from `git config user.name` to offer in that
   * warning, or null when git has no identity here. */
  epicIdPrefixSuggestion: string | null;
  /** The Epics list order last picked, kept by the host so it outlives the
   * panel. Null or absent when none was picked. */
  epicSortPref?: { sort: string; reversed: boolean } | null;
  /** Flat Epics list instead of families, from `.aidlc/user.yaml`. */
  epicListFlat?: boolean;
  /** Saved Epics list filters (`epic_views` in `.aidlc/user.yaml`). */
  epicViews?: EpicView[];
  /** Ids of the epics this user watches, from `.aidlc/user.yaml`. */
  watchedEpics?: string[];
  /** All existing epic ids (folders under epicRoot) — for uniqueness check. */
  existingEpicIds: string[];
  requirementRuns?: RequirementRunSummary[];
  /** Initial view to render when the panel first opens. */
  initialView?: WorkspaceView;
  /** Whether testagent.config.yaml exists at the workspace root. */
  testAgentConfigExists?: boolean;
  /** Targets parsed from testagent.config.yaml includes. */
  testAgentTargets?: TestAgentTarget[];
  /** Whether the epic-memory auto-load hook is enabled in ~/.claude/settings.json. */
  epicMemoryHookEnabled?: boolean;
  /** Current epics directory (relative path from project root). */
  epicsDir: string;
  /**
   * Dispatches this VS Code window launched and has not seen finish, keyed by
   * run id — one entry per step, since a DAG can have an agent on several at
   * once. Only covers work the extension dispatched: a step run from the
   * user's own Claude window is invisible to it.
   */
  agentActivity: AgentActivityMap;
}

export interface TestAgentTarget {
  name: string;
  filePath: string;
  adapter?: string;
  url?: string;
}

export type WorkspaceView = 'builder' | 'epics' | 'analyze' | 'tests';

export type EpicFilter = 'all' | 'in_progress' | 'pending' | 'done' | 'failed';

/** Mirrors `EpicView` in @aidlc/core: a named snapshot of the Epics filters. */
export interface EpicView {
  name: string;
  status?: string;
  tags?: string[];
  watched?: boolean;
  archived?: boolean;
  query?: string;
  sort?: string;
  reversed?: boolean;
  flat?: boolean;
  /** Active-since window: 'today' | '7d' | '30d'. */
  since?: string;
}

export interface RequirementRunSummary {
  id: string;           // REQ-001
  createdAt: string;    // human-readable date string
  platform: string;     // jira | github | linear | redmine | local
  parentTask: string;   // parent epic key or blank
  source: string;       // requirements_source value
  status: 'pending' | 'complete';
  taskCount: number | null;
  hasRequirements?: boolean;
}

/** SDLC compliance-standard picker webview (GH-69 P3). */
export interface StandardProfileVM {
  id: string;
  name: string;
  description: string;
  /** Standard anchors as [phase, standardName] pairs, for display. */
  anchors: Array<[string, string]>;
  /** Whether this profile enforces any traceability rules. */
  enforce: boolean;
  /** The rule ids this profile runs (empty when enforce is false). */
  rules: string[];
}

export interface StandardPickerState {
  profiles: StandardProfileVM[];
  /** Currently-active profile id (from workspace.yaml `standard:`). */
  current: string;
  /** Set briefly after a successful apply so the UI can confirm. */
  justApplied?: string;
}

declare global {
  interface Window {
    __AIDLC_INITIAL_STATE__?: SidebarState | WorkspaceState | StandardPickerState;
    __AIDLC_INITIAL_THEME__?: ThemeMode;
    __AIDLC_MONITOR_TAB__?: MonitorTab;
    BRAND_ICON_URI?: string;
    EXTENSION_VERSION?: string;
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

export interface VsCodeApi {
  postMessage(message: unknown): void;
  setState<T>(state: T): T;
  getState<T>(): T | undefined;
}

export {};
