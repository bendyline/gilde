#!/usr/bin/env node
/**
 * Give a craftbook its contract: the result the person asked for, stated so
 * any task strategy can be held to it (gezel docs/task-strategies.md).
 *
 * It reads a folder of `{ "id": "<book id>", "contract": { ... } }` files,
 * one per book: usually reviewed drafts from draft-contract.mjs, which writes
 * that shape. For each, this writes a NEW patch version of the book (released
 * dirs are immutable) that is the latest version plus `contract`, raises
 * `minGezelVersion` to the first gezel build that can run it by its contract,
 * and copies every other file as it is. A book whose latest version already carries the
 * same contract is left alone, so the tool is safe to re-run.
 *
 * The same version can carry what a contract review turns up, so one book does
 * not need three releases:
 *
 *   --tests <folder>   `{ "id", "test" }` files: a test.json to release with
 *                      the contract, usually from gezel's draft-craftbook-tests.
 *                      A book named only here keeps the contract it has.
 *   "repairs"          in a contract file: `[{ at, value | find, replace }]`,
 *                      a fix to the book itself (lib/book-text.mjs).
 *
 * The generator's step list is also dropped from the description, which opens
 * every task and would hand a goal-only run the recipe.
 *
 * The folder is working material and is not committed. Once released, a
 * contract lives only in its book's versions; a later change to it is an
 * ordinary new version of the book.
 *
 * Every contract is linted first. A contract judges the RESULT: each check may
 * read only a file the contract declares (a deliverable, its text source, an
 * input, a grounding source, or a path under one of those). A check on
 * `outline.md` or `verdict.md` would grade the recipe's process and fail any
 * strategy that skips it.
 *
 * Usage:
 *   node tools/add-contract.mjs --from tools/contract-drafts           # dry-run report
 *   node tools/add-contract.mjs --from tools/contract-drafts --write
 *   node tools/add-contract.mjs --from tools/contract-drafts --tests ../gezel/evals/runs/craftbook-tests --write
 *   node tools/add-contract.mjs --from tools/contract-drafts --only research-report,powerpoint-deck
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withRepairs, withoutGeneratedRecipe } from './lib/book-text.mjs';
import { contractFloor, gezelVersionCmp } from './lib/contract-floor.mjs';
import { contractBookProblems, lintContract } from './lib/contract-lint.mjs';

const ROOT = join(import.meta.dirname, '..', 'data', 'craftbook-templates');

const args = process.argv.slice(2);
const WRITE = args.includes('--write');
const onlyIdx = args.indexOf('--only');
const ONLY = onlyIdx >= 0 ? new Set(args[onlyIdx + 1].split(',')) : null;
const fromIdx = args.indexOf('--from');
if (fromIdx < 0 || !args[fromIdx + 1]) {
  console.error('Name the contracts to release: --from <folder of { id, contract } files>');
  process.exit(2);
}
const CONTRACTS = resolve(args[fromIdx + 1]);
const testsIdx = args.indexOf('--tests');
const TESTS = testsIdx >= 0 ? resolve(args[testsIdx + 1]) : null;

const semverCmp = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
};
function findBook(id) {
  for (const shard of readdirSync(ROOT).filter((d) => !d.includes('.'))) {
    const dir = join(ROOT, shard, id);
    if (existsSync(join(dir, 'manifest.json'))) return dir;
  }
  return null;
}

/** Insert `contract` right before `steps`, keeping the rest of the key order. */
function withContract(book, contract) {
  const out = {};
  for (const [key, value] of Object.entries(book)) {
    if (key === 'contract') continue;
    if (key === 'steps') out.contract = contract;
    out[key] = value;
  }
  if (!('contract' in out)) out.contract = contract;
  return out;
}

const report = { written: [], unchanged: [], refused: [] };
const releasedAt = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;

/** One folder of `{ id, ... }` working files, by book id. */
const byBook = (folder) =>
  new Map(
    readdirSync(folder)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(folder, f), 'utf8')))
      .map((entry) => [entry.id, entry]),
  );
const contracts = byBook(CONTRACTS);
const tests = TESTS ? byBook(TESTS) : new Map();

for (const id of [...new Set([...contracts.keys(), ...tests.keys()])].sort()) {
  if (ONLY && !ONLY.has(id)) continue;
  const itemDir = findBook(id);
  if (!itemDir) {
    report.refused.push({ id, problems: ['no such book'] });
    continue;
  }
  const manifest = JSON.parse(readFileSync(join(itemDir, 'manifest.json'), 'utf8'));
  const yanked = new Set(manifest.yankedVersions ?? []);
  const versions = readdirSync(join(itemDir, 'versions'))
    .filter((v) => !yanked.has(v) && existsSync(join(itemDir, 'versions', v, 'craftbook.json')))
    .sort(semverCmp);
  const latest = versions.at(-1);
  const versionDir = join(itemDir, 'versions', latest);
  const released = JSON.parse(readFileSync(join(versionDir, 'craftbook.json'), 'utf8'));
  const { contract = released.contract, repairs } = contracts.get(id) ?? {};
  const test = tests.get(id)?.test ?? null;
  const testPath = join(versionDir, 'test.json');
  const sameTest =
    !test ||
    (existsSync(testPath) &&
      JSON.stringify(JSON.parse(readFileSync(testPath, 'utf8'))) === JSON.stringify(test));
  if (sameTest && JSON.stringify(released.contract) === JSON.stringify(contract)) {
    report.unchanged.push({ id, version: latest });
    continue;
  }
  const problems = contract ? lintContract(contract) : ['no contract to release this test with'];
  if (problems.length) {
    report.refused.push({ id, problems });
    continue;
  }
  let book;
  try {
    book = withRepairs(released, repairs);
  } catch (error) {
    report.refused.push({ id, problems: [error.message] });
    continue;
  }
  if (book.description) book.description = withoutGeneratedRecipe(book.description);
  const bookProblems = contractBookProblems(contract, book);
  if (bookProblems.length) {
    report.refused.push({ id, problems: bookProblems });
    continue;
  }
  const [maj, min, pat] = latest.split('.').map(Number);
  let next = pat + 1;
  while (existsSync(join(itemDir, 'versions', `${maj}.${min}.${next}`))) next += 1;
  const newVersion = `${maj}.${min}.${next}`;
  const updated = { ...withContract(book, contract), version: newVersion, releasedAt };
  const floor = contractFloor(updated);
  if (!updated.minGezelVersion || gezelVersionCmp(updated.minGezelVersion, floor) < 0) {
    updated.minGezelVersion = floor;
  }
  report.written.push({
    id,
    from: latest,
    to: newVersion,
    ...(contracts.has(id) ? {} : { contract: 'kept' }),
    ...(sameTest ? {} : { test: 'replaced' }),
    minGezelVersion: updated.minGezelVersion,
    ...(repairs?.length ? { repairs: repairs.length } : {}),
    ...(book.description !== released.description ? { description: 'trimmed' } : {}),
  });
  if (!WRITE) continue;
  const newDir = join(itemDir, 'versions', newVersion);
  mkdirSync(newDir, { recursive: true });
  writeFileSync(join(newDir, 'craftbook.json'), `${JSON.stringify(updated, null, 2)}\n`);
  for (const extra of readdirSync(versionDir)) {
    if (extra === 'craftbook.json' || (test && extra === 'test.json')) continue;
    cpSync(join(versionDir, extra), join(newDir, extra), { recursive: true });
  }
  if (test) writeFileSync(join(newDir, 'test.json'), `${JSON.stringify(test, null, 2)}\n`);
}

console.log(
  JSON.stringify(
    {
      mode: WRITE ? 'WRITE' : 'dry-run',
      written: report.written,
      unchanged: report.unchanged.length,
      refused: report.refused,
    },
    null,
    2,
  ),
);
if (report.refused.length) process.exitCode = 1;
