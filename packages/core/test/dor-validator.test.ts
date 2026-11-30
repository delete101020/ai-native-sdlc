/**
 * The Definition of Ready validator (templates/ainative/validators/dor.mjs)
 * and the gates that put it, and the verdict validator, on every native-*
 * recipe.
 *
 * Before this, intent / spec / build-plan had no auto-review at all and verify
 * / review were read only by native-lite and native-autopilot: on every other
 * recipe a step whose document was a bare template, or whose verdict was
 * `fail` / `hold`, could be marked done and approved — "Mark step done" only
 * checked that the file existed.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

import {
  getBuiltinWorkflow,
  loadBuiltinPreset,
  writeBuiltinAutoReviewValidators,
} from '../src/presets/builtinWorkflows';
import {
  assemblePipeline,
  normalizeStep,
  startRun,
  markStepDone,
  runAutoReview,
  submitAutoReviewVerdict,
  approveStep,
  validateWorkspace,
} from '../src';
import type { PipelineConfig } from '../src';

const CORE_ROOT = path.join(__dirname, '..');
const VALIDATOR = path.join(CORE_ROOT, 'templates', 'ainative', 'validators', 'dor.mjs');
const TEMPLATES = path.join(CORE_ROOT, 'templates', 'ainative', 'artifacts');

type Verdict = { decision: 'pass' | 'reject'; reason: string };
let checkReady: (text: string, file: string, opts?: { workspaceRoot?: string; specText?: string | null }) => string[];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let validate: (ctx: any) => Promise<Verdict>;

beforeAll(async () => {
  const mod = await import(pathToFileURL(VALIDATOR).href);
  checkReady = mod.checkReady;
  validate = mod.default;
});

const tpl = (f: string) => fs.readFileSync(path.join(TEMPLATES, f), 'utf8');

const INTENT = `# Intent — Faster invoice export

**Epic ID:** \`E1\`
**Originator:** Lan, finance lead
**Status:** Draft
**Created:** \`2026-11-30\`

## 1. Problem

Month-end export of invoices times out after 60 s for accounts with > 5k invoices.

## 2. Who hurts

The finance clerk closing the month.

## 3. Cost

| Dimension | Today | Notes |
|---|---|---|
| Time | 2 h per close | manual re-runs |

## 4. Evidence

Three support tickets in October.

## 5. Done looks like

An export of 10k invoices finishes without a timeout.

## 6. Not this

- PDF layout changes.

## 7. Open questions

| # | Question | Who can answer |
|---|---|---|
| 1 | Is CSV enough, or is XLSX required? | Lan |
`;

const SPEC = `# Spec — Faster invoice export

**Epic ID:** \`E1\`
**Created:** \`2026-11-30\`

## 1. Overview

Serves intent §5: an export of 10k invoices finishes.

## 2. Constraints applied

| Source | What it constrains |
|---|---|
| \`CLAUDE.md\` | No new dependencies |

## 3. User scenarios

### 3.1 Primary flow
Given 10k invoices, when the clerk exports, then a CSV downloads.

## 4. Functional requirements

| Id | Requirement | Priority | Traces to |
|---|---|---|---|
| \`E1-FR01\` | Export streams rows instead of building the file in memory | Must | intent §1 |

## 5. Non-functional requirements

| Id | Requirement | Target |
|---|---|---|
| \`E1-NFR01\` | Export time | < 30 s for 10k rows |

## 6. Acceptance criteria

| Id | Given / When / Then |
|---|---|
| \`E1-AC01\` | Given 10k invoices, when exported, then the file has 10k rows within 30 s |
| \`E1-AC02\` | Given 0 invoices, when exported, then the file has only the header row |

## 7. Out of scope

- XLSX.

## 8. Concerns

| # | Concern | Needs | Resolution |
|---|---|---|---|
| 1 | XLSX wanted? | Lan | Deferred to E2, owner Lan |
`;

function plan(files: string) {
  return `# Implementation Plan — Faster invoice export

**Epic ID:** \`E1\`
**Created:** \`2026-11-30\`

## 1. Approach

Stream rows with a cursor rather than paging into memory; rejected: a background job.

## 2. Files

| Path | Change | Why |
|---|---|---|
${files}

## 3. Order

1. Cursor query.
2. Streaming response.

## 4. Risks

| Risk | Likelihood | What we do about it |
|---|---|---|
| Slow cursor on old DB | Low | index on created_at |

## 5. Proofs

| Criterion | Proof | How it is run |
|---|---|---|
| \`E1-AC01\` | load test with 10k rows | npm test -- export |
| \`E1-AC02\` | unit test, empty account | npm test -- export |

## 6. Feedback loop

Unit tests plus a seeded local database.
`;
}

describe('dor — bare templates are never ready', () => {
  for (const [file, template] of [['intent.md', 'intent.md'], ['spec.md', 'spec.md'], ['plan.md', 'build-plan.md']]) {
    it(`rejects the untouched ${template} template`, () => {
      const problems = checkReady(tpl(template), file);
      expect(problems.some((p) => p.includes('[Title]'))).toBe(true);
      expect(problems.some((p) => p.includes('is empty'))).toBe(true);
    });
  }
});

describe('dor — intent.md', () => {
  it('passes a filled intent', () => {
    expect(checkReady(INTENT, 'intent.md')).toEqual([]);
  });

  it('rejects an open question nobody can answer, and a TBD', () => {
    const text = INTENT
      .replace('| 1 | Is CSV enough, or is XLSX required? | Lan |', '| 1 | Is CSV enough? |  |')
      .replace('Three support tickets in October.', 'TBD');
    const problems = checkReady(text, 'intent.md');
    expect(problems.some((p) => p.includes('names nobody'))).toBe(true);
    expect(problems.some((p) => p.includes('unfinished marker'))).toBe(true);
  });

  it('ignores a TODO quoted as inline code', () => {
    expect(checkReady(INTENT.replace('Three support tickets', 'The `TODO` in export.ts and three tickets'), 'intent.md'))
      .toEqual([]);
  });

  it('finds translated sections by their number', () => {
    const vi = INTENT
      .replace('## 1. Problem', '## 1. Vấn đề')
      .replace('## 2. Who hurts', '## 2. Ai bị ảnh hưởng')
      .replace('## 5. Done looks like', '## 5. Thế nào là xong');
    expect(checkReady(vi, 'intent.md')).toEqual([]);
  });

  it('reports a missing section', () => {
    const text = INTENT.replace(/## 4\. Evidence\n\nThree support tickets in October.\n/, '');
    expect(checkReady(text, 'intent.md')).toContain('missing section "Evidence".');
  });
});

describe('dor — spec.md', () => {
  it('passes a filled spec', () => {
    expect(checkReady(SPEC, 'spec.md')).toEqual([]);
  });

  it('rejects an AC with no criterion, a duplicate id and a vague word', () => {
    const text = SPEC
      .replace('| `E1-AC02` | Given 0 invoices, when exported, then the file has only the header row |', '| `E1-AC01` | Given 0 invoices, then the file is appropriate |\n| `E1-AC03` |  |');
    const problems = checkReady(text, 'spec.md');
    expect(problems).toContain('acceptance criterion E1-AC03 has no criterion.');
    expect(problems).toContain('acceptance criterion id E1-AC01 is used twice.');
    expect(problems.some((p) => p.includes('vague word "appropriate"'))).toBe(true);
  });

  it('rejects Vietnamese vague words too', () => {
    const text = SPEC.replace('Export streams rows instead of building the file in memory', 'Xuất dữ liệu theo định dạng phù hợp');
    expect(checkReady(text, 'spec.md').some((p) => p.includes('"phù hợp"'))).toBe(true);
  });

  it('rejects a spec with no acceptance criterion or requirement', () => {
    const text = SPEC
      .replace(/\| `E1-AC0\d` \|[^\n]*\n/g, '')
      .replace(/\| `E1-FR01` \|[^\n]*\n/, '| `E1-FR01` |  | Must |  |\n');
    const problems = checkReady(text, 'spec.md');
    expect(problems).toContain('no acceptance criterion with an id and a Given / When / Then.');
    expect(problems).toContain('no functional requirement written.');
  });

  it('rejects an unresolved concern, in the table or as a [CONCERN] block', () => {
    const table = SPEC.replace('| Deferred to E2, owner Lan |', '|  |');
    expect(checkReady(table, 'spec.md').some((p) => p.includes('neither resolved nor deferred'))).toBe(true);

    const block = SPEC + '\n> **[CONCERN]** The intent wants XLSX, CLAUDE.md bans new deps — *needs: Lan*\n';
    expect(checkReady(block, 'spec.md').some((p) => p.startsWith('unresolved [CONCERN]'))).toBe(true);

    const resolved = SPEC + '\n> **[CONCERN]** XLSX vs no new deps — *needs: Lan*\n> Decision: CSV only, recorded 2026-11-30.\n';
    expect(checkReady(resolved, 'spec.md')).toEqual([]);
  });
});

describe('dor — plan.md', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-dor-plan-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'export.ts'), '');

  it('passes a plan whose files exist and whose proofs cover every AC', () => {
    const text = plan('| `src/export.ts` | modify | stream rows |\n| `src/cursor.ts` | new | cursor helper |');
    expect(checkReady(text, 'plan.md', { workspaceRoot: root, specText: SPEC })).toEqual([]);
  });

  it('rejects a changed file that does not exist, but not one marked new', () => {
    const text = plan('| `src/nope.ts:12` | modify | — |\n| `src/cursor.ts` | create | helper |');
    const problems = checkReady(text, 'plan.md', { workspaceRoot: root, specText: SPEC });
    expect(problems).toEqual(['Files: `src/nope.ts` does not exist — fix the path, or say the file is new.']);
  });

  it('reads several paths in one cell, later ones relative to the first, and skips words that are not paths', () => {
    fs.mkdirSync(path.join(root, 'docs', 'epics', 'E1'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs', 'epics', 'E2'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'epics', 'E1', 'E1.md'), '');
    fs.writeFileSync(path.join(root, 'docs', 'epics', 'E2', 'E2.md'), '');
    const ok = plan('| `docs/epics/E1/E1.md`, `E2/E2.md` | edit | — |\n| food | `food-flatlay` | — |');
    expect(checkReady(ok, 'plan.md', { workspaceRoot: root, specText: SPEC })).toEqual([]);

    const bad = plan('| `src/export.ts`, `src/gone.ts` | Sửa | — |');
    expect(checkReady(bad, 'plan.md', { workspaceRoot: root, specText: SPEC }))
      .toEqual(['Files: `src/gone.ts` does not exist — fix the path, or say the file is new.']);
  });

  it('rejects a spec AC the plan never mentions, and a proof with no method', () => {
    const text = plan('| `src/export.ts` | modify | stream rows |')
      .replace(/\| `E1-AC02` \|[^\n]*\n/, '')
      .replace('| load test with 10k rows |', '|  |');
    const problems = checkReady(text, 'plan.md', { workspaceRoot: root, specText: SPEC });
    expect(problems.some((p) => p.startsWith('E1-AC02 from spec.md is nowhere in the plan'))).toBe(true);
    expect(problems.some((p) => p.includes('proof for "E1-AC01" does not say how'))).toBe(true);
  });

  it('skips the AC cross-check when the recipe ran no spec', () => {
    const text = plan('| `src/export.ts` | modify | stream rows |');
    expect(checkReady(text, 'plan.md', { workspaceRoot: root, specText: null })).toEqual([]);
  });
});

describe('dor — as AutoReviewer calls it', () => {
  it('reads plan.md and the spec.md beside it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-dor-run-'));
    const dir = path.join(root, 'docs', 'epics', 'E1', 'artifacts');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'spec.md'), SPEC);
    const planFile = path.join(dir, 'plan.md');
    fs.writeFileSync(planFile, plan('| `docs/epics/E1/artifacts/spec.md` | edit | — |').replace(/\| `E1-AC02` \|[^\n]*\n/, ''));
    const v = await validate({ workspaceRoot: root, paths: { produces: [planFile], requires: [] } });
    expect(v.decision).toBe('reject');
    expect(v.reason).toMatch(/^plan\.md is not ready \(1 problem\):\n- E1-AC02/);
  });

  it('fails closed with nothing to read', async () => {
    expect((await validate({ workspaceRoot: '/', paths: { produces: [], requires: [] } })).decision).toBe('reject');
    expect((await validate({ workspaceRoot: '/', paths: { produces: ['/no/such/intent.md'], requires: [] } })).decision)
      .toBe('reject');
  });
});

describe('native-* recipes — every planning and verdict step is gated', () => {
  const workflow = getBuiltinWorkflow('ai-native-pipeline')!;
  const config = validateWorkspace(
    { ...loadBuiltinPreset(CORE_ROOT, workflow).workspace, name: 'test' },
    'ai-native.yaml',
  );

  for (const recipe of workflow.recipes ?? []) {
    it(`${recipe.id}`, () => {
      const p = assemblePipeline(config, { recipeId: recipe.id, pipelineId: `epic-${recipe.id}` });
      for (const raw of p.steps) {
        const name = (raw as { name: string }).name;
        const s = normalizeStep(raw);
        if (['intent', 'spec', 'build-plan'].includes(name)) {
          expect(s, name).toMatchObject({ auto_review: true, auto_review_runner: '.aidlc/validators/dor.mjs' });
        }
        if (['verify', 'review'].includes(name)) {
          expect(s, name).toMatchObject({ auto_review: true, auto_review_runner: '.aidlc/validators/verdict.mjs' });
        }
      }
    });
  }

  it('scaffolds dor.mjs from the bundled template', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-dor-scaffold-'));
    writeBuiltinAutoReviewValidators(CORE_ROOT, root, workflow);
    expect(fs.readFileSync(path.join(root, '.aidlc/validators/dor.mjs'), 'utf8'))
      .toBe(fs.readFileSync(VALIDATOR, 'utf8'));
  });
});

describe('a step that fails its DoR cannot be approved', () => {
  it('mark done → validator rejects → approve refuses', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-dor-e2e-'));
    const workflow = getBuiltinWorkflow('ai-native-pipeline')!;
    writeBuiltinAutoReviewValidators(CORE_ROOT, root, workflow);
    const file = 'docs/epics/E1/artifacts/intent.md';
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), tpl('intent.md')); // the bare template

    const pipeline: PipelineConfig = {
      id: 'p',
      steps: [{
        name: 'intent', agent: 'a', produces: [file],
        human_review: true, auto_review: true, auto_review_runner: '.aidlc/validators/dor.mjs',
      }],
    } as unknown as PipelineConfig;
    let state = startRun({ runId: 'r', pipeline, context: { epic: 'E1' } });
    state = markStepDone({ state, pipeline, workspaceRoot: root });
    expect(state.steps[0].status).toBe('awaiting_auto_review');
    expect(() => approveStep({ state, pipeline })).toThrow(/expected "awaiting_review"/);

    const verdict = await runAutoReview({ workspaceRoot: root, state, pipeline });
    expect(verdict.decision).toBe('reject');
    state = submitAutoReviewVerdict({ state, pipeline, verdict });
    expect(state.steps[0].status).toBe('rejected');
    expect(() => approveStep({ state, pipeline })).toThrow(/expected "awaiting_review"/);
  });
});
