/**
 * Zod schema for `.aidlc/workspace.yaml`.
 *
 * Single source of truth for what a valid AIDLC workspace looks like.
 * Everything else in the loader is structurally typed off `WorkspaceConfig`,
 * so adding a field here automatically propagates to the loader, runner,
 * sidebar renderer, etc. — no manual interface duplication.
 *
 * Validation happens at load time. Invalid YAML produces a thrown
 * `WorkspaceValidationError` with the Zod issue list, which the extension
 * surfaces via the Output panel + diagnostics.
 */

import { z } from 'zod';

import { collectFollowUpHookIssues } from './FollowUpHookSchema';

// ── Skills ─────────────────────────────────────────────────────────

const SkillSchema = z
  .object({
    id: z.string().min(1),
    /** True for skills bundled with @aidlc/core (no path needed). */
    builtin: z.boolean().optional(),
    /** Relative path to a custom .md skill, e.g. ./.aidlc/skills/foo.md */
    path: z.string().optional(),
  })
  .refine((s) => s.builtin || s.path, {
    message: 'Skill must declare either `builtin: true` or `path: ...`',
  });

// ── Agents ─────────────────────────────────────────────────────────

/**
 * What data sources / external services this agent is allowed to read at
 * run time. Capabilities are *declarative permissions*, not concrete values
 * — declaring `jira` means "this agent can read Jira"; the specific ticket
 * key is supplied per-run (e.g. when starting an epic), never baked into
 * workspace.yaml.
 *
 * Phase 1 ships well-known ids: `jira`, `figma`, `core-business`, `github`,
 * `slack`, `files`, `web`. Users can also write any custom string —
 * downstream tooling can match on whatever it understands.
 */
const AgentSchema = z.preprocess(
  // Backwards-compat: legacy YAML uses `skill: <id>`; new form is `skills: [<id>, ...]`.
  // Coerce the old shape into the new one before zod validation runs.
  (raw) => {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (obj.skills === undefined && typeof obj.skill === 'string') {
        const { skill, ...rest } = obj;
        return { ...rest, skills: [skill] };
      }
    }
    return raw;
  },
  z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Skill ids — every entry must reference a skill in the workspace `skills` list. */
  skills: z.array(z.string().min(1)).min(1, 'Agent must reference at least one skill'),
  model: z.string().optional(),
  /**
   * Models the user may pick between on the epic card (e.g. `[sonnet, opus]`),
   * `model` preselected. For steps where two tiers are both good enough and
   * the trade is cost against depth. Omitted = the agent runs on `model` only.
   *
   * An entry (and `model`) may name the runner it runs on as a prefix —
   * `[sonnet, "copilot:mai-code-2", "codex:gpt-5-codex"]` — so the picker
   * switches provider as well as model. `claude:` means `default`; a bare
   * entry runs on the agent's `runner`. See `parseModelChoice`.
   */
  models: z.array(z.string().min(1)).optional(),
  // `default` keeps meaning Claude Code: renaming it to `claude` would
  // invalidate every workspace.yaml already on disk and buy nothing
  // (docs/design/MULTI_PROVIDER_ALIGNMENT.md P0/D1). A closed enum is what lets
  // `aidlc validate` reject a typo instead of failing at spawn time.
  runner: z.enum(['default', 'custom', 'codex', 'gemini', 'copilot']).default('default'),
  /** Required when runner === 'custom'. Relative path to .js or .ts file. */
  runner_path: z.string().optional(),
  /** Per-agent env overrides (layered over workspace.environment). */
  env: z.record(z.string(), z.string()).optional(),
  /** Read-permissions: which data sources the agent may pull from. */
  capabilities: z.array(z.string().min(1)).optional(),

  // Display-only metadata. The runner ignores these — they exist so the
  // sidebar / Builder / Epics panel can show "what does this step take in,
  // what does it produce" without forcing the user to read the skill .md.
  /** One-line summary shown beneath the agent name. */
  description: z.string().optional(),
  /** Free-form description of what context this agent needs. */
  inputs: z.string().optional(),
  /** Free-form description of what this agent produces. */
  outputs: z.string().optional(),
  /** File path or filename pattern for the artifact this step writes. */
  artifact: z.string().optional(),

  depends_on: z.array(z.string()).optional(),
}).refine(
  (a) => a.runner !== 'custom' || !!a.runner_path,
  { message: 'Agent with `runner: custom` must set `runner_path`' },
));

// ── Slash commands ─────────────────────────────────────────────────

const SlashCommandSchema = z.union([
  z.object({
    name: z.string().regex(/^\//, 'Slash commands must start with `/`'),
    agent: z.string().min(1),
  }),
  z.object({
    name: z.string().regex(/^\//),
    pipeline: z.string().min(1),
  }),
]);

// ── Pipelines ──────────────────────────────────────────────────────

/**
 * One `produces` entry: a bare path, or `{ path, optional }`.
 *
 * The object form is for output a step writes only sometimes — a diagram
 * rendered when there is something to draw. Declaring it lists it with the
 * step's artifacts when it exists, without the existence gate blocking
 * mark-done when it does not. A required entry may use the object form too
 * (`optional: false`), so a list can be written uniformly.
 */
const ProducesEntrySchema = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1),
    optional: z.boolean().default(false),
  }).strict(),
]);

export type ProducesEntry = z.infer<typeof ProducesEntrySchema>;

/**
 * A pipeline step is either a bare agent id (legacy form) or an object
 * with gating metadata. The object form lets the pipeline runner enforce
 * artifact preconditions (`requires`), validate produced artifacts
 * (`produces`), pause for an automated validator (`auto_review` +
 * `auto_review_runner`), and pause for human approval (`human_review`).
 *
 * Artifact paths support `{<context-key>}` placeholders that get resolved
 * from the run's context map at execution time — e.g.
 * `docs/epics/{epic}/PRD.md` becomes
 * `docs/epics/EPIC-2100/PRD.md` for a run with `context.epic == "EPIC-2100"`.
 * `{epic_root}` is the workspace's `state.root`, wherever the epics live.
 */
const PipelineStepObjectSchema = z
  .object({
    agent: z.string().min(1),
    /** Display name for the step. Falls back to the agent id when omitted. */
    name: z.string().optional(),
    /**
     * What this step does, shown on the epic panel's step card. One agent
     * often backs several steps (a dev agent that writes the spec and then
     * builds it), so the agent's own description cannot tell them apart.
     * Falls back to the frontmatter `description` of the step's skill when
     * it names exactly one, then to the agent's description.
     */
    description: z.string().optional(),
    /** Step is part of the pipeline but skipped at run time when false. Defaults to true. */
    enabled: z.boolean().default(true),
    /**
     * A step the run may fail and carry on past. Its rejection never marks the
     * epic failed, never parks the run cursor, and never keeps the run from
     * completing; the autopilot loop steps over it to whatever else is open.
     *
     * For the side branch whose findings are welcome but not required — a
     * second reviewer's lens, an optional QC pass. Without the flag the only
     * thing making such a step skippable is that nothing happens to
     * `depends_on` it, which the runner cannot tell from an oversight.
     */
    optional: z.boolean().default(false),
    /**
     * Artifact paths the step is expected to produce. Checked after work —
     * except entries marked `{ path, optional: true }`, which are listed when
     * present and never block mark-done when absent.
     */
    produces: z.array(ProducesEntrySchema).default([]),
    /**
     * Optional content markers asserted against the `produces` files after
     * they pass the existence check. Each marker must appear (plain substring)
     * in at least one produced file, else the step is blocked — catches
     * "file created but empty / missing a required section" without writing a
     * JS auto_review validator. Empty / omitted = existence check only.
     */
    produces_contains: z.array(z.string().min(1)).default([]),
    /**
     * Skills this step makes available to the agent. Multiple ids
     * allowed — Claude picks which one(s) to invoke for this step,
     * scoped to this list. Empty / omitted = inherit the agent's
     * full `skills:` array.
     *
     * Back-compat: legacy YAML can use `skill: <id>` (singular
     * string); the normalizer coerces it into a single-entry array.
     */
    skills: z.array(z.string().min(1)).optional(),
    /**
     * Turns `skills` from "all of these" into "one of these": the person
     * picks which skill runs before launching the step, and this one is
     * preselected — and is what the unattended runner uses when nobody
     * picked. For interchangeable implementations of one step (two review
     * skills that differ only in the tool they drive), where loading both
     * would have the model run both procedures, or blend them.
     *
     * Must be one of `skills`. Omitted = every listed skill is available at
     * once, as before.
     */
    default_skill: z.string().min(1).optional(),
    /**
     * Model this step runs on by default, over the agent's `model`. Joins the
     * agent's `models` as one more choice on the card; a pick there wins.
     */
    model: z.string().min(1).optional(),
    /**
     * Artifact paths required from upstream. Gate-checked before work AND on
     * Mark step done — except entries marked `{ path, optional: true }`, for
     * an upstream file that is legitimately absent on some runs (an upstream
     * `produces` entry that is itself optional). Those are listed with the
     * step but never block it.
     */
    requires: z.array(ProducesEntrySchema).default([]),
    /**
     * Agent ids of upstream steps this step depends on. When non-empty the
     * step stays `pending` until every listed step transitions to `approved`,
     * at which point it auto-opens as `awaiting_work`. Multiple steps with no
     * dependencies start in parallel. Empty / omitted = legacy sequential
     * behavior (auto-opens when the previous step approves).
     */
    depends_on: z.array(z.string().min(1)).default([]),
    /** When true, the runner runs `auto_review_runner` after produces validate, before any human gate. */
    auto_review: z.boolean().default(false),
    /**
     * Path (relative to workspace root, or absolute) to a JS/TS module that
     * exports a default async function `(ctx) => { decision: 'pass'|'reject',
     * reason: string }`. Required when `auto_review: true`.
     */
    auto_review_runner: z.string().optional(),
    /**
     * Max time (ms) the `auto_review_runner` may run before the runner aborts
     * it and records a `reject` verdict. Guards against a validator that hangs
     * (infinite loop, network stall). Defaults to 120_000 when omitted.
     */
    auto_review_timeout_ms: z.number().int().positive().optional(),
    /**
     * Where an `auto_review` reject sends the work. Without it the step is
     * rejected in place and the run stops — right for a check on the step's
     * own output, wrong for verify/review, where running the check again on
     * the same code gives the same answer and it is `implement` that has to
     * change. The target reopens with the reason as its feedback, the steps
     * after it reset, and the autopilot loop carries on from there.
     *
     * The target is a step name (or agent id) before this one, without
     * `human_review` — work a human gate approved goes back through a human.
     * A validator can name the same target in its verdict (`sendBackTo`), or
     * name this step / `null` to stop here instead. Naming any other earlier
     * step — a `human_review` one included — sends the work back there and
     * stops the run for a person. Bounded by the pipeline's `max_send_backs`.
     */
    on_reject: z.object({ send_back_to: z.string().min(1) }).optional(),
    /**
     * Minutes the step's agent may run under `aidlc run exec` / Run to
     * completion before it is stopped (the whole process tree: SIGTERM, then
     * SIGKILL). A timed-out step fails the run — it is not sent back and does
     * not count toward `max_send_backs` — and stays `awaiting_work`. Unset
     * means no limit.
     */
    timeout_minutes: z.number().positive().optional(),
    /**
     * Run the step as a series of agent sessions ("batches") instead of one.
     * Each session does a slice of the work and ends its first `produces`
     * file with `Status: continue` or `Status: done`; on `continue` the exec
     * loop starts a fresh session on the same revision. A missing or
     * unreadable `Status:` line fails the step. `timeout_minutes` applies to
     * each batch.
     */
    batches: z.boolean().optional(),
    /**
     * Batches one `aidlc run exec` may run on this step before it stops for a
     * person ({@link DEFAULT_MAX_BATCHES} when unset). Running exec again
     * allows as many more.
     */
    max_batches: z.number().int().positive().optional(),
    /** Stop the loop after every `continue` batch, for a person to look before the next. */
    pause_between_batches: z.boolean().optional(),
    /** When true, the runner pauses for human approval before advancing. */
    human_review: z.boolean().default(false),
    /**
     * A step only a person can run — the unattended `run exec` loop stops
     * before it, as a clean stop rather than an error, and leaves it
     * `awaiting_work` for someone to run by hand.
     */
    attended: z.boolean().optional(),
    /**
     * Command run once after a batch of follow-up epics is opened from the
     * `followups.json` this step produces. See `schema/FollowUpHookSchema.ts`,
     * which also rejects misspelt `on_*` keys that Zod would otherwise strip.
     */
    on_followups_opened: z.string().optional(),
    /** Command run when one follow-up epic of this step's manifest reaches done. */
    on_followup_done: z.string().optional(),
    /**
     * Git behavior for branch-artifact steps (e.g., implement). Controls whether
     * the step creates a feature branch, pushes to origin, and opens a PR.
     * (GH-74 Part 3) Defaults preserve current behavior: both true.
     */
    git: z.object({
      /** Create and use a feature branch for this step. */
      branch: z.boolean().default(true),
      /** Push the branch to origin after committing. */
      push: z.boolean().default(true),
      /** Open a PR after pushing (only valid when push=true). */
      open_pr: z.boolean().default(true),
    }).optional(),
  })
  .refine((s) => !s.default_skill || (s.skills ?? []).includes(s.default_skill), {
    message: '`default_skill` must be one of the step\'s `skills`.',
    path: ['default_skill'],
  })
  .refine((s) => !s.auto_review || !!s.auto_review_runner, {
    message: 'Step with `auto_review: true` must set `auto_review_runner` (path to a JS/TS validator module).',
    path: ['auto_review_runner'],
  });

const PipelineStepSchema = z.union([
  z.string().min(1),
  PipelineStepObjectSchema,
]);

/**
 * Optional cost ceiling for the autopilot runner (`aidlc run exec`). When set,
 * the runner accumulates each step's LLM cost (reported by the runner as
 * `costUsd`) and stops once a ceiling is crossed. Only enforced by the
 * self-driving `run exec` loop — manual `mark-done` is never gated.
 */
const PipelineBudgetSchema = z.object({
  /** Hard ceiling on total accumulated cost across the whole run, in USD. */
  max_usd: z.number().positive(),
  /** Optional per-step ceiling, in USD. A single step exceeding this trips the guard. */
  max_usd_per_step: z.number().positive().optional(),
  /** What to do when a ceiling is crossed: pause the loop (default) or exit non-zero. */
  on_exceed: z.enum(['pause', 'fail']).default('pause'),
});

const PipelineSchema = z.object({
  id: z.string().min(1),
  /**
   * Set by {@link assemblePipeline} to the pipeline the recipe drew its steps
   * from. An assembled pipeline is named after its epic (`EPIC-001`), so
   * without this there is nothing left tying it back to `ai-native-full` —
   * and artifact templates live under the *source* id. Absent on hand-authored
   * pipelines, which are their own source.
   */
  derived_from: z.string().min(1).optional(),
  /**
   * Set by {@link assemblePipeline} to the recipe that picked the steps. A
   * creation-time label only — `steps` stays the source of truth, and a hand
   * edit may leave the two apart. Needed because two recipes can select the
   * same steps, so the recipe cannot be recovered from the step list.
   */
  recipe: z.string().min(1).optional(),
  steps: z.array(PipelineStepSchema).min(1),
  on_failure: z.enum(['stop', 'continue']).default('stop'),
  budget: PipelineBudgetSchema.optional(),
  /**
   * How many times the autopilot loop may send work back (`on_reject`)
   * before it stops for a human. Counted from the last time a human acted on
   * the run — approve, reject, rerun, request update — so a run that was
   * steered by hand does not start out at the ceiling. Defaults to
   * {@link DEFAULT_MAX_SEND_BACKS}; 0 stops at the first reject.
   */
  max_send_backs: z.number().int().min(0).optional(),
  /**
   * The run is meant to go unattended. `aidlc run exec` / Run to completion
   * then refuses to start unless it is safe to leave alone — on a branch
   * other than main, a clean working tree, the approval-gate hook registered
   * for Claude steps — and the hook blocks on its own errors instead of
   * allowing. See `runs/autopilotPreflight.ts`.
   */
  autopilot: z.boolean().optional(),
}).superRefine((p, ctx) => {
  for (const issue of sendBackIssues(p.steps)) {
    ctx.addIssue({ code: 'custom', path: ['steps', issue.stepIdx, 'on_reject', 'send_back_to'], message: issue.message });
  }
});

/** {@link PipelineSchema} `max_send_backs` when a pipeline leaves it out. */
export const DEFAULT_MAX_SEND_BACKS = 3;

/** Batches one exec loop runs on a `batches: true` step before it stops. */
export const DEFAULT_MAX_BATCHES = 10;

// ── Recipes ────────────────────────────────────────────────────────

/**
 * A recipe is a named, ordered *subset* of an existing pipeline's steps,
 * mapped to a task type (bugfix, small-feature, large-feature, …). It is
 * the "auto-generate the right pipeline per task" primitive: pick a recipe,
 * and {@link assemblePipeline} materializes a fresh pipeline by selecting
 * the listed steps from the source pipeline and pruning their `depends_on`
 * edges down to the selected set.
 *
 * Recipes carry NO agent/skill definitions of their own — `steps` are step
 * *identifiers* (the step's `name`, falling back to its `agent` id, matching
 * how the runner resolves `depends_on`). The agents + skills they reference
 * must already exist in the workspace (seeded by a preset or hand-authored),
 * which {@link collectWorkspaceRefIssues} verifies.
 */
/** One step's gate overrides inside a recipe. Omitted fields inherit. */
const RecipeGateSchema = z.object({
  human_review: z.boolean().optional(),
  auto_review: z.boolean().optional(),
  auto_review_runner: z.string().min(1).optional(),
  /** Where this step's auto-review reject sends the work — see the step's `on_reject`. */
  on_reject: z.object({ send_back_to: z.string().min(1) }).optional(),
  /** Run-time limit for this step — see the step's `timeout_minutes`. */
  timeout_minutes: z.number().positive().optional(),
  /** Batched sessions for this step — see the step's `batches`. */
  batches: z.boolean().optional(),
  max_batches: z.number().int().positive().optional(),
  pause_between_batches: z.boolean().optional(),
});

const RecipeSchema = z.object({
  id: z.string().min(1),
  /** One-line summary shown in pickers / `aidlc pipeline recipes`. */
  description: z.string().optional(),
  /**
   * Source pipeline id to draw steps from. Defaults to the workspace's first
   * pipeline when omitted.
   */
  from: z.string().optional(),
  /**
   * Step identifiers to include, in execution order. Each must match a step
   * in the source pipeline by its `name` (or `agent` id when unnamed).
   */
  steps: z.array(z.string().min(1)).min(1, 'Recipe must list at least one step'),
  /**
   * Per-step review-gate overrides, keyed by the same step identifier used in
   * `steps`. Without them a recipe inherits `human_review` / `auto_review`
   * from the source pipeline's step, so every recipe drawn from one pipeline
   * agrees about where a human has to stand — which is rarely what the task
   * types want: a small, well-understood change wants the gates early (intent,
   * plan) and none after, a risky one wants them everywhere. Only the fields
   * present override; the rest inherit.
   */
  gates: z.record(z.string(), RecipeGateSchema).optional(),
  /** Sets the assembled pipeline's `autopilot` — see the pipeline's. */
  autopilot: z.boolean().optional(),
  /** Sets the assembled pipeline's `max_send_backs`, over the source pipeline's. */
  max_send_backs: z.number().int().min(0).optional(),
});

export type PipelineStepConfig = z.infer<typeof PipelineStepSchema>;

/** Step in normalized form (object with all defaults applied). */
export interface NormalizedStep {
  agent: string;
  name?: string;
  /** Step-level description for the panel — see the schema for the fallback. */
  description?: string;
  /** Skill ids this step makes available — overrides the agent's defaults. */
  skills?: string[];
  /** Set when `skills` are alternatives to pick one of — see the schema. */
  default_skill?: string;
  /** Step's default model, over the agent's — see the schema. */
  model?: string;
  enabled: boolean;
  /** Rejecting this step never fails the run — see the schema for semantics. */
  optional: boolean;
  /** Every `produces` path, required and optional alike, in declared order. */
  produces: string[];
  /**
   * The subset of {@link produces} declared `optional: true` — unresolved,
   * exactly as written, so a caller tests membership before resolving.
   */
  produces_optional: string[];
  produces_contains: string[];
  /** Every `requires` path, required and optional alike, in declared order. */
  requires: string[];
  /** The subset of {@link requires} declared `optional: true`, unresolved. */
  requires_optional: string[];
  /** Agent ids this step waits for before opening — see schema for semantics. */
  depends_on: string[];
  auto_review: boolean;
  auto_review_runner?: string;
  auto_review_timeout_ms?: number;
  /** Where an auto-review reject sends the work — see the schema. */
  on_reject?: { send_back_to: string };
  /** Run-time limit under the exec loop — see the schema. */
  timeout_minutes?: number;
  /** Run as a series of sessions — see the schema. */
  batches?: { max: number; pause: boolean };
  /** Run by a person, never by the exec loop — see the schema. */
  attended?: boolean;
  human_review: boolean;
  /** Git behavior for branch-artifact steps (GH-74 Part 3). */
  git?: { branch: boolean; push: boolean; open_pr: boolean };
}

/**
 * Convert either form of a pipeline step into the normalized object.
 *
 * Defaults are applied defensively here because `normalizeStep` is called on
 * raw YAML loads (e.g. by the Builder webview) that have NOT been routed
 * through `validateWorkspace`, so Zod defaults haven't kicked in. The
 * runtime would otherwise crash on `step.requires.length` when the YAML
 * omitted optional fields.
 */
export function normalizeStep(step: PipelineStepConfig | { agent?: string; [k: string]: unknown }): NormalizedStep {
  const memo = normalizeMemo;
  if (!memo || typeof step === 'string') { return normalizeStepUncached(step); }
  let norm = memo.get(step);
  if (!norm) { norm = normalizeStepUncached(step); memo.set(step, norm); }
  return norm;
}

let normalizeMemo: Map<object, NormalizedStep> | null = null;

/**
 * Run `fn` with {@link normalizeStep} remembering its answer per step object.
 *
 * For read-only passes over many runs (the epic listing): the run helpers each
 * normalize the whole pipeline for every step they are asked about, which is
 * quadratic in the pipeline's length and was a third of a listing's time.
 * Scoped to one synchronous call, so a step edited afterwards is never served
 * stale — `fn` must not edit steps, nor the normalized objects it gets.
 */
export function withNormalizedStepMemo<T>(fn: () => T): T {
  if (normalizeMemo) { return fn(); }
  normalizeMemo = new Map();
  try { return fn(); } finally { normalizeMemo = null; }
}

function normalizeStepUncached(step: PipelineStepConfig | { agent?: string; [k: string]: unknown }): NormalizedStep {
  if (typeof step === 'string') {
    return {
      agent: step,
      enabled: true,
      optional: false,
      produces: [],
      produces_optional: [],
      produces_contains: [],
      requires: [],
      requires_optional: [],
      depends_on: [],
      auto_review: false,
      human_review: false,
    };
  }
  const obj = step as Record<string, unknown>;
  const [requires, requires_optional] = splitArtifactEntries(obj.requires);
  const [produces, produces_optional] = splitArtifactEntries(obj.produces);
  const produces_contains = Array.isArray(obj.produces_contains) ? (obj.produces_contains as string[]) : [];
  const depends_on = Array.isArray(obj.depends_on) ? (obj.depends_on as string[]) : [];
  // Coerce legacy singular `skill: <id>` into the new array form so old
  // workspace.yaml files keep working without a hand migration.
  const skills: string[] | undefined = Array.isArray(obj.skills)
    ? (obj.skills as unknown[]).map(String).filter((s) => s.length > 0)
    : typeof obj.skill === 'string' && obj.skill.length > 0
      ? [obj.skill]
      : undefined;
  // GH-74 Part 3: Parse git config (branch/push/PR behavior)
  const gitCfg = obj.git as Record<string, unknown> | undefined;
  const git = gitCfg
    ? {
        branch: gitCfg.branch !== false,
        push: gitCfg.push !== false,
        open_pr: gitCfg.open_pr !== false,
      }
    : undefined;

  return {
    agent: typeof obj.agent === 'string' ? obj.agent : '',
    name: typeof obj.name === 'string' ? obj.name : undefined,
    ...(typeof obj.description === 'string' && obj.description.trim()
      ? { description: obj.description.trim() }
      : {}),
    skills,
    ...(typeof obj.default_skill === 'string' && skills?.includes(obj.default_skill)
      ? { default_skill: obj.default_skill }
      : {}),
    ...(typeof obj.model === 'string' && obj.model.trim() ? { model: obj.model.trim() } : {}),
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    optional: obj.optional === true,
    produces,
    produces_optional,
    produces_contains,
    requires,
    requires_optional,
    depends_on,
    auto_review: obj.auto_review === true,
    auto_review_runner: typeof obj.auto_review_runner === 'string' ? obj.auto_review_runner : undefined,
    auto_review_timeout_ms:
      typeof obj.auto_review_timeout_ms === 'number' && obj.auto_review_timeout_ms > 0
        ? obj.auto_review_timeout_ms
        : undefined,
    ...(isOnReject(obj.on_reject) ? { on_reject: { send_back_to: obj.on_reject.send_back_to } } : {}),
    ...(typeof obj.timeout_minutes === 'number' && obj.timeout_minutes > 0
      ? { timeout_minutes: obj.timeout_minutes }
      : {}),
    ...(obj.batches === true
      ? {
          batches: {
            max: typeof obj.max_batches === 'number' && obj.max_batches >= 1
              ? Math.floor(obj.max_batches)
              : DEFAULT_MAX_BATCHES,
            pause: obj.pause_between_batches === true,
          },
        }
      : {}),
    human_review: obj.human_review === true,
    ...(obj.attended === true && { attended: true }),
    ...(git && { git }),
  };
}

/**
 * The skills a step offers as alternatives, or undefined when its skills (if
 * any) all apply at once. Alternatives exist only when `default_skill` is set.
 */
export function stepSkillAlternatives(
  norm: Pick<NormalizedStep, 'skills' | 'default_skill'>,
): { options: string[]; defaultSkill: string } | undefined {
  if (!norm.default_skill || !norm.skills?.includes(norm.default_skill)) { return undefined; }
  return { options: norm.skills, defaultSkill: norm.default_skill };
}

/**
 * The skills a step actually runs with. For a step with alternatives that is
 * exactly one: `chosen` when it is still among them, else `default_skill`.
 * Otherwise the step's own `skills`, falling back to the agent's.
 */
export function resolveStepSkills(
  norm: Pick<NormalizedStep, 'skills' | 'default_skill'>,
  agentSkills: readonly string[],
  chosen?: string,
): string[] {
  const alt = stepSkillAlternatives(norm);
  if (alt) { return [chosen && alt.options.includes(chosen) ? chosen : alt.defaultSkill]; }
  return norm.skills && norm.skills.length > 0 ? [...norm.skills] : [...agentSkills];
}

/**
 * A normalized step's `produces` written back in config form: bare strings for
 * required paths, `{ path, optional: true }` for optional ones. For code that
 * rebuilds a step from its normalized form — copying `norm.produces` alone
 * would silently turn every optional entry into a required one.
 */
export function producesEntries(norm: Pick<NormalizedStep, 'produces' | 'produces_optional'>): ProducesEntry[] {
  const optional = new Set(norm.produces_optional);
  return norm.produces.map((p) => (optional.has(p) ? { path: p, optional: true } : p));
}

/** {@link producesEntries} for `requires`. */
export function requiresEntries(norm: Pick<NormalizedStep, 'requires' | 'requires_optional'>): ProducesEntry[] {
  return producesEntries({ produces: norm.requires, produces_optional: norm.requires_optional });
}

/** `requires` / `produces` entries → [every path, the `optional: true` subset]. */
function splitArtifactEntries(raw: unknown): [string[], string[]] {
  const all: string[] = [];
  const optional: string[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (typeof entry === 'string') {
      all.push(entry);
    } else if (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string') {
      const e = entry as { path: string; optional?: unknown };
      all.push(e.path);
      if (e.optional === true) { optional.push(e.path); }
    }
  }
  return [all, optional];
}

/**
 * Extract the agent id from a pipeline step, accepting both legacy
 * string form and object form. Returns empty string for malformed input
 * so callers don't have to null-check before passing into UI strings.
 */
export function stepAgentId(step: unknown): string {
  if (typeof step === 'string') { return step; }
  if (step && typeof step === 'object' && typeof (step as { agent?: unknown }).agent === 'string') {
    return (step as { agent: string }).agent;
  }
  return '';
}

/**
 * Identity a pipeline step is referenced by in `depends_on` and recipe
 * `steps` lists: the step's `name`, falling back to its `agent` id. Matches
 * exactly how the runner keys the DAG (PipelineRunner `dagId`), so multiple
 * steps backed by the same agent stay distinct when they carry distinct
 * `name`s.
 */
export function stepDagId(step: PipelineStepConfig): string {
  const norm = normalizeStep(step);
  return norm.name ?? norm.agent;
}

/** {@link findStepIndex} result for an agent id that owns several steps. */
export const AMBIGUOUS_STEP_INDEX = -2;

/**
 * Resolve a step reference to an index into `steps`. Accepts a 0-based
 * integer ("2"), a step name ("spec"), or an agent id ("reviewer") — tried in
 * that order, because one persona routinely owns several steps and the name
 * is the more specific handle. An agent id that matches more than one step
 * returns {@link AMBIGUOUS_STEP_INDEX} rather than the first hit; -1 when
 * nothing matches.
 *
 * Shared by `aidlc run --step/--to`, `on_reject.send_back_to` and a
 * validator's `sendBackTo`, so a step is addressed the same way everywhere.
 */
export function findStepIndex(steps: ReadonlyArray<{ name?: string; agent: string }>, ref: string): number {
  const asInt = parseInt(ref, 10);
  if (!isNaN(asInt) && String(asInt) === ref) {
    return asInt >= 0 && asInt < steps.length ? asInt : -1;
  }
  const byName = steps.findIndex((s) => s.name === ref);
  if (byName >= 0) { return byName; }
  const byAgent = steps.map((s, i) => (s.agent === ref ? i : -1)).filter((i) => i >= 0);
  if (byAgent.length > 1) { return AMBIGUOUS_STEP_INDEX; }
  return byAgent.length === 1 ? byAgent[0] : -1;
}

function isOnReject(v: unknown): v is { send_back_to: string } {
  return !!v && typeof v === 'object'
    && typeof (v as { send_back_to?: unknown }).send_back_to === 'string'
    && (v as { send_back_to: string }).send_back_to.length > 0;
}

/**
 * What is wrong with the `on_reject` targets of a pipeline's steps. Checked
 * when workspace.yaml loads and when a recipe assembles a pipeline, so a bad
 * target is a config error rather than a run that stops on its first reject.
 */
export function sendBackIssues(steps: readonly PipelineStepConfig[]): Array<{ stepIdx: number; message: string }> {
  const norms = steps.map((s) => normalizeStep(s));
  const issues: Array<{ stepIdx: number; message: string }> = [];
  norms.forEach((n, i) => {
    const target = n.on_reject?.send_back_to;
    if (!target) { return; }
    const id = n.name ?? n.agent;
    const add = (message: string): void => { issues.push({ stepIdx: i, message: `Step "${id}": ${message}` }); };
    if (!n.auto_review) {
      add('`on_reject` routes an auto-review reject, and this step has `auto_review` off.');
      return;
    }
    const t = findStepIndex(norms, target);
    if (t === AMBIGUOUS_STEP_INDEX) {
      add(`\`on_reject.send_back_to\` "${target}" is an agent with more than one step; name the step.`);
    } else if (t < 0) {
      add(`\`on_reject.send_back_to\` "${target}" is not a step of this pipeline.`);
    } else if (t >= i) {
      add(`\`on_reject.send_back_to\` "${target}" must be a step before this one.`);
    } else if (norms[t].human_review) {
      add(`\`on_reject.send_back_to\` "${target}" has \`human_review: true\`. Work a human approved goes back through a human — turn that gate off or drop \`on_reject\`.`);
    }
  });
  return issues;
}

// ── Cross-reference validation ─────────────────────────────────────

/** A dangling reference found by {@link collectWorkspaceRefIssues}. */
export interface WorkspaceRefIssue {
  /** Machine-readable category. */
  code:
    | 'unknown-agent'
    | 'unknown-step-skill'
    | 'unknown-agent-skill'
    | 'unknown-command-agent'
    | 'unknown-command-pipeline'
    | 'unknown-recipe-source'
    | 'unknown-recipe-step'
    | 'unknown-recipe-gate';
  /** Human-readable, ready to print. */
  message: string;
  /** Dotted path into the workspace, e.g. `pipelines.sdlc-full.steps.design`. */
  path: string;
}

/**
 * Verify that every id-by-reference in the workspace resolves to a definition:
 *
 *   - each agent's `skills` exist in `skills:`
 *   - each pipeline step's `agent` exists in `agents:`
 *   - each pipeline step's per-step `skills` exist in `skills:`
 *   - each slash command's `agent` / `pipeline` exists
 *   - each recipe's `from` exists in `pipelines:` (when set)
 *   - each recipe's `steps` exist in the source pipeline
 *
 * Returns the issue list (empty = clean). This is intentionally NOT folded
 * into the Zod schema: hand-authored pipelines that predate a referenced
 * agent should warn, not hard-fail at load. Callers decide severity —
 * {@link assemblePipeline} treats issues touching its output as fatal, while
 * the loader surfaces them as warnings.
 */
export function collectWorkspaceRefIssues(config: WorkspaceConfig): WorkspaceRefIssue[] {
  const issues: WorkspaceRefIssue[] = [];
  const agentIds = new Set(config.agents.map((a) => a.id));
  const skillIds = new Set(config.skills.map((s) => s.id));

  for (const agent of config.agents) {
    for (const skill of agent.skills) {
      if (!skillIds.has(skill)) {
        issues.push({
          code: 'unknown-agent-skill',
          message: `Agent "${agent.id}" references skill "${skill}" which is not defined in skills:`,
          path: `agents.${agent.id}.skills`,
        });
      }
    }
  }

  for (const pipeline of config.pipelines) {
    for (const step of pipeline.steps) {
      const norm = normalizeStep(step);
      const id = norm.name ?? norm.agent;
      if (!agentIds.has(norm.agent)) {
        issues.push({
          code: 'unknown-agent',
          message: `Pipeline "${pipeline.id}" step "${id}" references agent "${norm.agent}" which is not defined in agents:`,
          path: `pipelines.${pipeline.id}.steps.${id}`,
        });
      }
      for (const skill of norm.skills ?? []) {
        if (!skillIds.has(skill)) {
          issues.push({
            code: 'unknown-step-skill',
            message: `Pipeline "${pipeline.id}" step "${id}" references skill "${skill}" which is not defined in skills:`,
            path: `pipelines.${pipeline.id}.steps.${id}.skills`,
          });
        }
      }
    }
  }

  // A slash command is how a person reaches an agent or a pipeline by hand, and
  // it names its target by id like everything else here. It was the one
  // by-id reference nothing checked, so renaming or deleting the target left a
  // command that looks live in the palette and resolves to nothing when typed.
  const pipelineIds = new Set(config.pipelines.map((p) => p.id));
  for (const cmd of config.slash_commands ?? []) {
    const target = cmd as { name: string; agent?: string; pipeline?: string };
    if (typeof target.agent === 'string' && !agentIds.has(target.agent)) {
      issues.push({
        code: 'unknown-command-agent',
        message: `Slash command "${target.name}" targets agent "${target.agent}" which is not defined in agents:`,
        path: `slash_commands.${target.name}.agent`,
      });
    }
    if (typeof target.pipeline === 'string' && !pipelineIds.has(target.pipeline)) {
      issues.push({
        code: 'unknown-command-pipeline',
        message: `Slash command "${target.name}" targets pipeline "${target.pipeline}" which is not defined in pipelines:`,
        path: `slash_commands.${target.name}.pipeline`,
      });
    }
  }

  const pipelinesById = new Map(config.pipelines.map((p) => [p.id, p]));
  for (const recipe of config.recipes) {
    const source = recipe.from
      ? pipelinesById.get(recipe.from)
      : config.pipelines[0];
    if (!source) {
      issues.push({
        code: 'unknown-recipe-source',
        message: recipe.from
          ? `Recipe "${recipe.id}" draws from pipeline "${recipe.from}" which is not defined in pipelines:`
          : `Recipe "${recipe.id}" has no source pipeline (workspace defines no pipelines:)`,
        path: `recipes.${recipe.id}.from`,
      });
      continue;
    }
    const sourceStepIds = new Set(source.steps.map(stepDagId));
    for (const stepId of recipe.steps) {
      if (!sourceStepIds.has(stepId)) {
        issues.push({
          code: 'unknown-recipe-step',
          message: `Recipe "${recipe.id}" references step "${stepId}" which is not in pipeline "${source.id}". Available: ${[...sourceStepIds].join(', ')}`,
          path: `recipes.${recipe.id}.steps`,
        });
      }
    }
    // A gate keyed to a step the recipe doesn't run is dead config that still
    // reads as if it were in force — usually a step dropped from `steps`
    // without its override following it out.
    for (const stepId of Object.keys(recipe.gates ?? {})) {
      if (!recipe.steps.includes(stepId)) {
        issues.push({
          code: 'unknown-recipe-gate',
          message: `Recipe "${recipe.id}" overrides gates for step "${stepId}", which it does not run. Steps: ${recipe.steps.join(', ')}`,
          path: `recipes.${recipe.id}.gates`,
        });
      }
    }
  }

  return issues;
}

// ── Domain state (optional) ────────────────────────────────────────

/**
 * Declares an entity type whose state persists across runs (e.g. epic / ticket
 * / customer). Pipeline runs read + write entity state files; the sidebar
 * renders them via the `state-tree` view type.
 *
 * Layout convention: `<root>/<entity-id>/<status_file>` (one file per entity).
 */
const StateSchema = z.object({
  entity: z.string().min(1),
  root: z.string().min(1),
  status_file: z.string().default('.state.json'),
  /**
   * Free-form schema description — drives Config UI form generation in M3.
   * Phase 1 doesn't enforce field validation; the runner is trusted to write
   * conformant data.
   */
  schema: z.record(z.string(), z.unknown()).optional(),
});

// ── Run-state persistence (optional) ───────────────────────────────

/**
 * Where pipeline **run state** is persisted. Distinct from {@link StateSchema}
 * (domain-entity state). Defaults preserve the historical behaviour: run state
 * is written to local `.aidlc/runs/*.json`.
 *
 * Set `backend: git` to sync run state through a dedicated branch on the git
 * remote the team already uses — zero-server, multi-user. See
 * `GitRunStateStore`.
 */
const PersistenceSchema = z.object({
  /** `file` (default, local JSON) or `git` (shared branch, multi-user). */
  backend: z.enum(['file', 'git']).default('file'),
  /** Git backend: branch that holds run state. */
  branch: z.string().min(1).default('aidlc-state'),
  /** Git backend: remote to sync with. */
  remote: z.string().min(1).default('origin'),
  /** Git backend: pull before reads and rebase+push around writes. */
  auto_sync: z.boolean().default(true),
});

export type PersistenceConfig = z.infer<typeof PersistenceSchema>;

// ── Sidebar views (optional) ───────────────────────────────────────

/**
 * Per-project sidebar layout. Workspaces declare which view types appear
 * in the `aidlcNativeSidebar` panel. If omitted, sidebar shows defaults
 * (agents-list + run-history).
 *
 * View types are enumerated here to keep the contract closed — a new view
 * type means new code in the renderer + a schema bump. (Custom view plugins
 * are explicitly out of scope per design discussion.)
 */
const FileTreeViewSchema = z.object({
  type: z.literal('file-tree'),
  label: z.string().default('Files'),
  /** Glob relative to workspace root, e.g. `docs/epics/*\/*.md`. */
  glob: z.string().min(1),
  /** Group matched files by their parent directory. Default keeps it flat. */
  group_by: z.enum(['parent_dir', 'flat']).default('flat'),
});

const StateTreeViewSchema = z.object({
  type: z.literal('state-tree'),
  /** Reference to `state.entity`. Must match. */
  state: z.string().min(1),
  label: z.string().optional(),
});

const SimpleViewSchema = z.object({
  type: z.enum(['agents-list', 'skills-list', 'run-history', 'pipelines-list']),
  label: z.string().optional(),
});

const SidebarViewSchema = z.discriminatedUnion('type', [
  FileTreeViewSchema,
  StateTreeViewSchema,
  SimpleViewSchema,
]);

const SidebarSchema = z.object({
  views: z.array(SidebarViewSchema).default([]),
});

// ── Providers (docs/design/MULTI_PROVIDER_ALIGNMENT.md §P3) ────────────────────

/**
 * What one model costs, in USD per million tokens. Declared by the user, not
 * shipped by AIDLC: a published rate goes stale silently and the real number
 * depends on the account's discounts and credits. See `runs/pricing.ts`.
 */
const ProviderRateSchema = z.object({
  input_per_mtok: z.number().nonnegative(),
  output_per_mtok: z.number().nonnegative(),
});

/**
 * Per-provider facts AIDLC cannot know on the user's behalf.
 *
 * ```yaml
 * providers:
 *   codex:
 *     model_aliases:
 *       sonnet: gpt-5-codex        # "when an agent asks for sonnet, run this"
 *     rates:
 *       "*": { input_per_mtok: 1.25, output_per_mtok: 10.0 }
 * ```
 *
 * Both maps are opt-in and both are claims only the user can make: one asserts
 * that two models from different vendors are interchangeable for their work,
 * the other asserts what they are actually billed. Absent, an agent on that
 * provider runs on the CLI's own default model with blind cost accounting —
 * and `aidlc doctor` says exactly that rather than inventing either number.
 */
const ProviderSchema = z.object({
  /** Claude tier alias (or any `model:` value) → concrete model id, lowercased keys. */
  model_aliases: z.record(z.string(), z.string()).default({}),
  /** Model id → rate. The key `*` applies to every model of this provider. */
  rates: z.record(z.string(), ProviderRateSchema).default({}),
  /**
   * Extra command-line arguments for this runner's CLI, added to every step it
   * runs — chiefly what a headless agent may do without asking:
   *
   * ```yaml
   * providers:
   *   default:
   *     args: [--permission-mode, acceptEdits, --allowedTools, "Bash(npm test:*)"]
   * ```
   *
   * Committed with the workspace, so the whole team runs with the same
   * permissions instead of each clone's own `.claude/settings.json`. Flags
   * that switch permission checks off altogether are refused — see
   * {@link unsafeRunnerArg}.
   */
  args: z.array(z.string()).default([]),
}).superRefine((p, ctx) => {
  const bad = unsafeRunnerArg(p.args);
  if (bad) {
    ctx.addIssue({
      code: 'custom',
      path: ['args'],
      message: `\`${bad}\` switches the agent's permission checks off, and \`args\` is committed for everyone ` +
        'who runs this workspace — unattended runs included. Allow the tools it needs instead ' +
        '(`--allowedTools` for Claude), or run it in a sandbox of your own with `runner: custom`.',
    });
  }
});

/**
 * The first argument that turns a runner's permission checks off: Claude's
 * `--dangerously-skip-permissions` and `--permission-mode bypassPermissions`,
 * Codex's `--dangerously-bypass-approvals-and-sandbox` and
 * `--sandbox danger-full-access`, Copilot's `--allow-all` / `--yolo`. Null when
 * there is none.
 */
export function unsafeRunnerArg(args: readonly string[]): string | null {
  const flags = new Set([
    '--dangerously-skip-permissions',
    '--allow-dangerously-skip-permissions',
    '--dangerously-bypass-approvals-and-sandbox',
    '--yolo',
    '--allow-all',
    '--allow-all-paths',
  ]);
  const values: Record<string, string> = {
    '--permission-mode': 'bypassPermissions',
    '--sandbox': 'danger-full-access',
    '-s': 'danger-full-access',
  };
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s, 2) as [string, string | undefined];
    if (flags.has(flag)) { return args[i]; }
    const unsafe = values[flag];
    const value = inline ?? args[i + 1];
    if (unsafe && value === unsafe) { return `${flag} ${unsafe}`; }
  }
  return null;
}

// ── Top-level workspace ────────────────────────────────────────────

export const WorkspaceSchema = z.object({
  /** Schema version — bump on breaking changes. Currently always "1.0". */
  version: z.string().min(1),
  /** Human-readable workspace name. Shown in the sidebar header. */
  name: z.string().min(1),

  /**
   * The active SDLC compliance profile (GH-69). Selects, in one value, the
   * enforced artifact sections + validator rules + per-phase persona/skill.
   * Built-ins: `none` | `agile-lite` | `hybrid` | `iso-ieee`; a custom value
   * must have a manifest at `.aidlc/profiles/<value>.yaml`. Unset ⇒ `none`
   * (backward-compatible — nothing enforced, no opinion composed).
   *
   * Kept a free string (not an enum) so custom profiles validate here; the
   * value is checked against built-ins + on-disk manifests at resolution time
   * (see `resolveStandard`), which throws on an unknown id.
   */
  standard: z.string().min(1).optional(),

  /**
   * Natural language for artifact prose (`vi`, `Vietnamese`, `ja`, …). Unset
   * ⇒ no opinion: the phase prompt carries no language section and the model
   * infers from context, which is the historical behaviour.
   *
   * Free string, not an enum, for the same reason `standard` is: the value is
   * handed to a model, which understands far more language names than we
   * could enumerate. See `loader/artifactLanguage.ts` for what it governs —
   * prose only, never the document skeleton.
   */
  artifact_language: z.string().min(1).optional(),

  /**
   * Two letters that separate this checkout's epic ids from a colleague's, as
   * in `EPIC-260908-NG-001`. Unset keeps the plain `EPIC-<nnn>` scheme.
   *
   * Validated, unlike `artifact_language`, because the value is not handed to
   * a model to interpret — it is spliced into a directory name, a branch name
   * and a slash-command argument, where a typo is a folder nobody finds again.
   * See `loader/epicId.ts`.
   */
  epic_id_prefix: z.string().regex(/^[A-Za-z]{2}$/, 'epic_id_prefix must be exactly two letters').optional(),

  /**
   * The word new epic ids start with, in place of `EPIC`: `TASK-001`,
   * `SHOP-260908-NG-001`. Validated for the same reason as `epic_id_prefix`.
   */
  epic_id_label: z.string().regex(
    /^[A-Za-z][A-Za-z0-9]{0,9}$/,
    'epic_id_label must be one word of up to 10 letters or digits, starting with a letter',
  ).optional(),

  /**
   * Whether an epic's artifacts are committed to a branch of their own as each
   * step passes its human gate. See `runs/EpicArtifactCommit.ts`.
   *
   * `off` (the default) keeps the historical behaviour: artifacts stay dirty in
   * the working tree until something else commits them. `on_approve` writes a
   * commit onto `<ref_prefix><runId>` at every approval, using git plumbing —
   * HEAD, the index and the checkout are never touched, and the branch is
   * created lazily at the first approval rather than when the epic is created.
   *
   * This does not move the artifacts: `docs/epics/` stays tracked on the user's
   * own branch so they still ship with the PR. The epic branch is a second,
   * durable home for them.
   */
  artifact_commit: z.object({
    mode: z.enum(['off', 'on_approve']).default('off'),
    ref_prefix: z.string().min(1).default('epic/'),
  }).optional(),

  agents: z.array(AgentSchema).default([]),
  skills: z.array(SkillSchema).default([]),
  /** Workspace-wide environment, layered under per-agent env. */
  environment: z.record(z.string(), z.string()).default({}),
  slash_commands: z.array(SlashCommandSchema).default([]),
  pipelines: z.array(PipelineSchema).default([]),
  /** Task-type → pipeline recipes. See {@link RecipeSchema}. */
  recipes: z.array(RecipeSchema).default([]),

  /**
   * Per-provider model aliases + billing rates, keyed by `runner` id
   * (`codex`, `gemini`, …). See {@link ProviderSchema}.
   */
  providers: z.record(z.string(), ProviderSchema).default({}),

  state: StateSchema.optional(),
  /** Where run state is persisted (file | git). Defaults to local file. */
  persistence: PersistenceSchema.optional(),
  sidebar: SidebarSchema.optional(),
});

export type WorkspaceConfig = z.infer<typeof WorkspaceSchema>;
export type AgentConfig = z.infer<typeof AgentSchema>;
export type SkillConfig = z.infer<typeof SkillSchema>;
export type SlashCommandConfig = z.infer<typeof SlashCommandSchema>;
export type PipelineConfig = z.infer<typeof PipelineSchema>;
export type PipelineBudget = z.infer<typeof PipelineBudgetSchema>;
export type ProviderConfig = z.infer<typeof ProviderSchema>;
export type ProviderRate = z.infer<typeof ProviderRateSchema>;
export type RecipeConfig = z.infer<typeof RecipeSchema>;
export type RecipeGateConfig = z.infer<typeof RecipeGateSchema>;
export type StateConfig = z.infer<typeof StateSchema>;
export type SidebarConfig = z.infer<typeof SidebarSchema>;
export type SidebarView = z.infer<typeof SidebarViewSchema>;

/** Thrown by WorkspaceLoader when YAML doesn't conform to WorkspaceSchema. */
export class WorkspaceValidationError extends Error {
  constructor(
    message: string,
    public readonly issues: z.core.$ZodIssue[],
    public readonly path: string,
  ) {
    super(`[workspace ${path}] ${message}`);
    this.name = 'WorkspaceValidationError';
  }
}

/**
 * Validate a parsed YAML object against the schema.
 * Throws WorkspaceValidationError with the issue list on failure.
 */
export function validateWorkspace(raw: unknown, path: string): WorkspaceConfig {
  const result = WorkspaceSchema.safeParse(raw);
  // Against the raw document: the parsed one has already lost any unknown key.
  const hookIssues: z.core.$ZodIssue[] = collectFollowUpHookIssues(raw).map((i) => ({
    code: 'custom',
    path: i.path.split('.'),
    message: i.message,
    input: undefined,
  }));
  if (!result.success || hookIssues.length > 0) {
    const issues = [...(result.success ? [] : result.error.issues), ...hookIssues];
    const summary = issues
      .slice(0, 5)
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new WorkspaceValidationError(
      `Invalid workspace.yaml:\n${summary}`,
      issues,
      path,
    );
  }
  return result.data;
}
