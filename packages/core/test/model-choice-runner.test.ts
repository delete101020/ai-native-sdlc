/**
 * A `models` entry may name its runner (`copilot:mai-code-2`), so one picker
 * can offer Claude and another provider side by side.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  startRun,
  runExecLoop,
  chooseStepModel,
  parseModelChoice,
  choiceRunners,
  RunStateStore,
  WorkspaceLoader,
} from '../src/index';

describe('parseModelChoice', () => {
  it('runs a bare entry on the agent\'s runner', () => {
    expect(parseModelChoice('sonnet', 'default')).toEqual({ runner: 'default', model: 'sonnet' });
    expect(parseModelChoice('gpt-5-mini', 'copilot')).toEqual({ runner: 'copilot', model: 'gpt-5-mini' });
  });
  it('takes the runner a prefix names', () => {
    expect(parseModelChoice('copilot:mai-code-2', 'default')).toEqual({ runner: 'copilot', model: 'mai-code-2' });
    expect(parseModelChoice(' Codex : gpt-5-codex ', 'default')).toEqual({ runner: 'codex', model: 'gpt-5-codex' });
  });
  it('reads `claude:` as the default runner', () => {
    expect(parseModelChoice('claude:opus', 'copilot')).toEqual({ runner: 'default', model: 'opus' });
  });
  it('leaves the model unset for a bare prefix', () => {
    expect(parseModelChoice('copilot:', 'default')).toEqual({ runner: 'copilot' });
  });
  it('passes an id with a colon of its own through whole', () => {
    expect(parseModelChoice('llama3:8b', 'codex')).toEqual({ runner: 'codex', model: 'llama3:8b' });
  });
  it('does not take `custom` as a prefix', () => {
    expect(parseModelChoice('custom:x', 'default')).toEqual({ runner: 'default', model: 'custom:x' });
  });
  it('keeps the agent\'s runner with nothing chosen', () => {
    expect(parseModelChoice(undefined, 'copilot')).toEqual({ runner: 'copilot' });
  });
});

describe('choiceRunners', () => {
  it('lists every runner the choices reach', () => {
    expect(choiceRunners({ runner: 'default', model: 'sonnet', models: ['sonnet', 'copilot:mai-code-2'] }))
      .toEqual(['default', 'copilot']);
  });
  it('is the agent\'s runner with no model at all', () => {
    expect(choiceRunners({ runner: 'codex' })).toEqual(['codex']);
  });
  it('leaves the agent\'s runner out when every choice names another', () => {
    expect(choiceRunners({ runner: 'default', models: ['copilot:a', 'codex:b'] })).toEqual(['copilot', 'codex']);
  });
});

function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-choice-runner-'));
  fs.mkdirSync(path.join(root, '.aidlc', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(root, '.aidlc', 'skills', 'impl.md'), 'SKILL-IMPL\n');
  fs.writeFileSync(path.join(root, '.aidlc', 'spy.cjs'), `
const fs = require('fs'); const path = require('path');
module.exports = { async run(o) {
  fs.writeFileSync(path.join(o.workspaceRoot, 'model.log'), String(o.model));
  return { success: true, output: 'ok' };
} };
`);
  fs.writeFileSync(path.join(root, '.aidlc', 'workspace.yaml'), `
version: "1.0"
name: choice
agents:
  - { id: dev, name: Dev, skills: [impl], model: sonnet, models: [sonnet, "gemini:pro"], runner: custom, runner_path: .aidlc/spy.cjs }
skills:
  - { id: impl, path: .aidlc/skills/impl.md }
pipelines:
  - id: p
    steps: [dev]
`);
  return root;
}

describe('exec — a choice that names its runner', () => {
  it('runs a bare choice on the agent\'s runner, handed the model alone', async () => {
    const root = tmpRoot();
    RunStateStore.save(root, startRun({ runId: 'B', pipeline: WorkspaceLoader.load(root).config.pipelines[0], context: {} }));
    await runExecLoop(root, 'B', {}, {});
    expect(fs.readFileSync(path.join(root, 'model.log'), 'utf8')).toBe('sonnet');
    expect(RunStateStore.load(root, 'B')!.steps[0]).toMatchObject({ runner: 'custom', chosenModel: 'sonnet' });
  });

  it('swaps the runner for a prefixed pick instead of handing it to the agent\'s', async () => {
    // `gemini` is in the enum with no runner yet, so resolving it fails with
    // its name — proof the step went to it rather than to the spy.
    const root = tmpRoot();
    const state = startRun({ runId: 'G', pipeline: WorkspaceLoader.load(root).config.pipelines[0], context: {} });
    RunStateStore.save(root, chooseStepModel({ state, stepIdx: 0, models: ['sonnet', 'gemini:pro'], model: 'gemini:pro' }));
    const failures: string[] = [];
    await runExecLoop(root, 'G', {}, { onStepFailed: (e) => { failures.push(e.message ?? ''); } });
    expect(fs.existsSync(path.join(root, 'model.log'))).toBe(false);
    expect(failures.join('\n')).toMatch(/runner: gemini/);
  });
});
