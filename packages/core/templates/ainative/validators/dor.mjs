/**
 * Auto-review runner for the three planning steps of the AI-Native workflow:
 * their Definition of Ready, the gate a document passes before the next step is
 * allowed to build on it.
 *
 *   intent.md → spec / build-plan may start
 *   spec.md   → build-plan may start
 *   plan.md   → implement may start (the gate before any code is written)
 *
 * Why a machine gate in front of the human one: a person who meets an ambiguity
 * asks. The agent of the next step does not; it picks a reading and builds
 * something plausible on it. A half-filled intent becomes a confident spec, and
 * a plan with no proofs becomes code nobody can show is right. Approving the
 * document by eye did not stop that — a template with its headings in place
 * reads as finished.
 *
 * What it checks, per document:
 *
 *   every doc  no template placeholder left (`[Title]`, `<epic-id>`, `<yyyy-mm-dd>`),
 *              no `TBD` / `TODO` / `FIXME` / `???`, every required section filled
 *   intent.md  each open question names who can answer it
 *   spec.md    at least one functional requirement and one acceptance criterion,
 *              every AC row has a criterion, AC ids unique, no vague words in
 *              requirements or ACs, every concern resolved or deferred to an owner
 *   plan.md    every file it says it changes exists (new files say so),
 *              every proof row says how it is shown, every AC of spec.md appears
 *              in the plan (when the recipe ran a spec)
 *
 * Sections are found by heading title first, then by their number (`## 6.`), so
 * a document written in another language with the template's numbering still
 * checks. A section that cannot be found is reported, not skipped.
 *
 * It fails closed: an artifact it cannot read or does not know is a reject. The
 * reason lists every problem, so the step that gets the work back is told what
 * to fix, not just that it failed.
 *
 * Contract (see packages/core/src/runs/AutoReviewer.ts):
 *   export default async ({ workspaceRoot, state, step, pipeline, paths }) =>
 *     ({ decision: 'pass' | 'reject', reason: string })
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

const PLACEHOLDERS = ['[Title]', '[who had this idea]', '<epic-id>', '<yyyy-mm-dd>'];
const MARKERS = /\b(?:TBD|TODO|FIXME)\b|\?\?\?/;

// Words a reader fills in from context and an agent fills in with a guess.
const VAGUE_EN = [
  'appropriate', 'appropriately', 'as needed', 'if necessary', 'if possible', 'reasonable',
  'reasonably', 'user-friendly', 'and so on', 'as usual', 'etc',
];
const VAGUE_VI = [
  'phù hợp', 'hợp lý', 'khi cần thiết', 'nếu cần', 'nếu có thể', 'thích hợp',
  'như bình thường', 'vân vân',
];

// Template lines that are instructions, not content.
const TEMPLATE_LINES = new Set([
  '**Batches** — consecutive steps one fresh session can finish, tests passing.',
  '**Batch 1** — steps 1–2:',
]);

/** Required sections per document: number, title pattern, label. */
const SPECS = {
  'intent.md': {
    required: [
      [1, /problem/i, 'Problem'],
      [2, /who hurts/i, 'Who hurts'],
      [3, /cost/i, 'Cost'],
      [4, /evidence/i, 'Evidence'],
      [5, /done looks like/i, 'Done looks like'],
      [6, /not this/i, 'Not this'],
    ],
  },
  'spec.md': {
    required: [
      [1, /overview/i, 'Overview'],
      [2, /constraints/i, 'Constraints applied'],
      [3, /scenario/i, 'User scenarios'],
      [4, /^functional requirements|^functional/i, 'Functional requirements'],
      [6, /acceptance/i, 'Acceptance criteria'],
      [7, /out of scope/i, 'Out of scope'],
    ],
  },
  'plan.md': {
    required: [
      [1, /approach/i, 'Approach'],
      [2, /^files/i, 'Files'],
      [3, /^order/i, 'Order'],
      [4, /risks/i, 'Risks'],
      [5, /proofs/i, 'Proofs'],
      [6, /feedback loop/i, 'Feedback loop'],
    ],
  },
};

// ── Markdown helpers ────────────────────────────────────────────────────────

/** `## ` sections: { num, title, lines }. `###` stays inside its parent. */
function splitSections(text) {
  const out = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^##\s+(?:(\d+)[.)]?\s+)?(.*)$/.exec(line);
    if (m && !line.startsWith('###')) {
      cur = { num: m[1] ? Number(m[1]) : null, title: m[2].replace(/[*_`]/g, '').trim(), lines: [] };
      out.push(cur);
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  return out;
}

function findSection(sections, num, title) {
  return sections.find((s) => title.test(s.title)) ?? sections.find((s) => s.num === num) ?? null;
}

const stripCell = (c) => c.replace(/`/g, '').trim();

function cellsOf(line, raw = false) {
  const t = line.trim();
  if (!t.startsWith('|')) { return null; }
  const cells = t.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return raw ? cells.map((c) => c.trim()) : cells.map(stripCell);
}

const isSeparator = (cells) => cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));

/** Data rows of every table in `lines` (header and separator dropped). `raw` keeps the backticks. */
function tableRows(lines, raw = false) {
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const cells = cellsOf(lines[i]);
    if (!cells || !isSeparator(cells)) { continue; }
    for (let j = i + 1; j < lines.length; j++) {
      const row = cellsOf(lines[j], raw);
      if (!row) { break; }
      rows.push(row);
      i = j;
    }
  }
  return rows;
}

/** Does the section say anything beyond the template's hints and empty slots? */
function hasContent(lines) {
  if (tableRows(lines).some((r) => r.some((c) => c !== ''))) { return true; }
  return lines.some((raw) => {
    const l = raw.trim();
    if (!l || /^---+$/.test(l) || l.startsWith('>') || l.startsWith('#') || l.startsWith('|')) { return false; }
    if (/^(\d+\.|[-*])\s*$/.test(l)) { return false; }
    if (TEMPLATE_LINES.has(l)) { return false; }
    if (/^\*[^*].*\*$/.test(l)) { return false; } // italic footer note
    return true;
  });
}

function vagueIn(line) {
  const lower = line.toLowerCase();
  const en = VAGUE_EN.find((w) => new RegExp(`(^|[^a-z])${w.replace(/[.-]/g, '\\$&')}([^a-z]|$)`).test(lower));
  return en ?? VAGUE_VI.find((w) => lower.includes(w)) ?? null;
}

/** AC rows of a spec: `{ id, criterion }`, id from the first cell. */
export function acceptanceCriteria(specText) {
  const sec = findSection(splitSections(specText), 6, /acceptance/i);
  if (!sec) { return []; }
  return tableRows(sec.lines)
    .filter((r) => r[0] !== '' || r.slice(1).some((c) => c !== ''))
    .map((r) => ({ id: r[0], criterion: r.slice(1).join(' ').trim() }));
}

// ── The checks ──────────────────────────────────────────────────────────────

/**
 * Problems that keep `file` from being ready. Empty array = ready.
 *
 * @param {string} text     the document
 * @param {string} file     its basename: intent.md | spec.md | plan.md
 * @param {object} [opts]
 * @param {string} [opts.workspaceRoot]  where plan.md's file paths are resolved
 * @param {string|null} [opts.specText]  spec.md next to plan.md, when there is one
 */
export function checkReady(text, file, opts = {}) {
  const spec = SPECS[file];
  if (!spec) { return [`${file} is not a planning document this gate knows (intent.md, spec.md, plan.md).`]; }
  const problems = [];
  const lines = text.split(/\r?\n/);

  for (const p of PLACEHOLDERS) {
    const i = lines.findIndex((l) => l.includes(p));
    if (i >= 0) { problems.push(`line ${i + 1}: template placeholder \`${p}\` left in.`); }
  }
  lines.forEach((l, i) => {
    // Inline code is quoted, not unfinished: `remove the TODO in foo.ts`.
    if (!l.trim().startsWith('>') && MARKERS.test(l.replace(/`[^`]*`/g, ''))) {
      problems.push(`line ${i + 1}: unfinished marker — "${l.trim().slice(0, 80)}".`);
    }
  });

  const sections = splitSections(text);
  const got = {};
  for (const [num, title, label] of spec.required) {
    const sec = findSection(sections, num, title);
    if (!sec) { problems.push(`missing section "${label}".`); continue; }
    got[label] = sec;
    if (!hasContent(sec.lines)) { problems.push(`section "${label}" is empty — only the template's hint is there.`); }
  }

  if (file === 'intent.md') { checkIntent(sections, problems); }
  if (file === 'spec.md') { checkSpec(text, sections, got, problems); }
  if (file === 'plan.md') { checkPlan(text, got, opts, problems); }
  return problems;
}

function checkIntent(sections, problems) {
  const sec = findSection(sections, 7, /open questions/i);
  if (!sec) { return; } // optional: an intent with nothing open may drop it
  for (const r of tableRows(sec.lines)) {
    const question = r[1] ?? '';
    const who = r[r.length - 1] ?? '';
    if (question && (r.length < 3 || !who)) {
      problems.push(`open question "${question.slice(0, 60)}" names nobody who can answer it.`);
    }
  }
}

function checkSpec(text, sections, got, problems) {
  const fr = got['Functional requirements'];
  if (fr && !tableRows(fr.lines).some((r) => r.slice(1).some((c) => c !== '' && !/^(must|should|could)$/i.test(c)))) {
    problems.push('no functional requirement written.');
  }

  const acs = acceptanceCriteria(text);
  const filled = acs.filter((a) => a.id && a.criterion);
  if (filled.length === 0) { problems.push('no acceptance criterion with an id and a Given / When / Then.'); }
  for (const a of acs) {
    if (!a.id) { problems.push(`acceptance criterion "${a.criterion.slice(0, 60)}" has no id.`); }
    else if (!a.criterion) { problems.push(`acceptance criterion ${a.id} has no criterion.`); }
  }
  const seen = new Set();
  for (const a of filled) {
    if (seen.has(a.id)) { problems.push(`acceptance criterion id ${a.id} is used twice.`); }
    seen.add(a.id);
  }

  for (const label of ['Functional requirements', 'Acceptance criteria']) {
    const sec = got[label];
    if (!sec) { continue; }
    for (const l of sec.lines) {
      if (l.trim().startsWith('>')) { continue; }
      const w = vagueIn(l);
      if (w) { problems.push(`${label}: vague word "${w}" — say what it means: "${l.trim().slice(0, 80)}".`); }
    }
  }

  const concerns = findSection(sections, 8, /concerns/i);
  if (concerns) {
    for (const r of tableRows(concerns.lines)) {
      const concern = r[1] ?? '';
      const resolution = r.length >= 3 ? r[r.length - 1] : '';
      if (concern && !resolution) {
        problems.push(`concern "${concern.slice(0, 60)}" is neither resolved nor deferred to a named owner.`);
      }
    }
  }
  // `> **[CONCERN]** …` blocks from the skill: resolved when the block says so.
  const blocks = text.split(/\r?\n(?![ \t]*>)/).filter((b) => b.includes('[CONCERN]'));
  for (const b of blocks) {
    if (!/resolv|decision|decided|deferred|owner|giải quyết|quyết định|hoãn|người chịu trách nhiệm/i.test(b)) {
      problems.push(`unresolved [CONCERN]: "${b.replace(/^[\s>*]+/, '').slice(0, 80)}".`);
    }
  }
}

const NEW_FILE = /\b(?:new|add|added|adds|create|created|creates)\b|tạo|thêm|mới/i;
const PATH_LIKE = /[/\\]|\.[A-Za-z0-9]{1,8}$/;

/**
 * The paths one `Files` cell names. A cell may list several, backticked or
 * comma-separated, and later ones may be written relative to the first
 * (`docs/epics/E1/E1.md`, `E2/E2.md`). Words that are not paths are dropped.
 */
function pathsIn(rawCell) {
  const ticked = [...rawCell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const parts = ticked.length > 0 ? ticked : rawCell.split(',');
  return parts
    .map((p) => p.trim().replace(/:\d+(?:-\d+)?$/, ''))
    .filter((p) => p && PATH_LIKE.test(p) && !/[*?<>{}\s]/.test(p));
}

/** Where `p` is on disk, trying the root, then each folder above the cell's first path. */
function locate(p, first, root) {
  if (isAbsolute(p)) { return existsSync(p); }
  if (existsSync(join(root, p))) { return true; }
  for (let dir = dirname(first); dir && dir !== '.'; dir = dirname(dir)) {
    if (existsSync(join(root, dir, p))) { return true; }
    if (dirname(dir) === dir) { break; }
  }
  return false;
}

function checkPlan(text, got, opts, problems) {
  const files = got.Files;
  if (files) {
    const rows = tableRows(files.lines, true).filter((r) => stripCell(r[0]));
    if (rows.length === 0) { problems.push('section "Files" names no file.'); }
    if (opts.workspaceRoot) {
      for (const r of rows) {
        if (NEW_FILE.test(r.slice(1).join(' '))) { continue; }
        const paths = pathsIn(r[0]);
        for (const p of paths) {
          if (!locate(p, paths[0], opts.workspaceRoot)) {
            problems.push(`Files: \`${p}\` does not exist — fix the path, or say the file is new.`);
          }
        }
      }
    }
  }

  const proofs = got.Proofs;
  if (proofs) {
    const rows = tableRows(proofs.lines).filter((r) => r.some((c) => c !== ''));
    if (rows.length === 0) { problems.push('section "Proofs" proves nothing.'); }
    for (const r of rows) {
      if (!r[1]) { problems.push(`proof for "${r[0] || '(unnamed)'}" does not say how it is shown.`); }
    }
  }

  if (opts.specText) {
    for (const a of acceptanceCriteria(opts.specText).filter((x) => x.id && x.criterion)) {
      if (!text.includes(a.id)) {
        problems.push(`${a.id} from spec.md is nowhere in the plan — add its proof, or say why it is out of scope.`);
      }
    }
  }
}

// ── Runner ──────────────────────────────────────────────────────────────────

export function verdictFor(problems, file) {
  if (problems.length === 0) { return { decision: 'pass', reason: `Ready: ${file} meets its Definition of Ready.` }; }
  const MAX = 25;
  const shown = problems.slice(0, MAX).map((p) => `- ${p}`);
  if (problems.length > MAX) { shown.push(`- … and ${problems.length - MAX} more.`); }
  return {
    decision: 'reject',
    reason: `${file} is not ready (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n${shown.join('\n')}`,
  };
}

export default async function dor({ workspaceRoot, paths }) {
  const file = paths.produces.find((p) => SPECS[basename(p)]) ?? paths.produces.find((p) => p.endsWith('.md'));
  if (!file) {
    return { decision: 'reject', reason: 'This step declares no planning document (intent.md, spec.md, plan.md) to check.' };
  }
  const name = basename(file);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { decision: 'reject', reason: `Cannot read ${name}: ${err.message}` };
  }
  let specText = null;
  if (name === 'plan.md') {
    try { specText = readFileSync(join(dirname(file), 'spec.md'), 'utf8'); } catch { /* recipe ran no spec */ }
  }
  return verdictFor(checkReady(text, name, { workspaceRoot, specText }), name);
}
