/**
 * Lint a craftbook contract (gezel docs/task-strategies.md). Shared by
 * add-contract.mjs, which refuses a contract with problems, and
 * draft-contract.mjs, which hands the problems back to the drafting model.
 */

const RUNTIME_TOKEN = /^(?:task|diffpack)\./;
const PATTERN_KINDS = new Set(['contains', 'notContains', 'citationsResolve', 'valuesSubsetOf']);

export const normalizeContractPath = (p) =>
  p.trim().replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();

/** The files a check reads, where the check names them directly. */
export function checkedFiles(check) {
  return [
    ...(typeof check.file === 'string' ? [check.file] : []),
    ...(Array.isArray(check.files) ? check.files.filter((f) => typeof f === 'string') : []),
  ];
}

/**
 * Mirrors gezel's `contractLintProblems` (core/src/craftbook-contract-lint.ts).
 * A contract judges the RESULT: each check may read only a file the contract
 * declares (a deliverable, its text source, an input, a grounding source, or a
 * path under one of those). A check on `outline.md` or `verdict.md` would
 * grade the recipe's process and fail any strategy that skips it.
 */
export function lintContract(contract) {
  const problems = [];
  const declared = new Set();
  const add = (p) => p && declared.add(normalizeContractPath(p));
  for (const d of contract.deliverables ?? []) {
    add(d.path);
    add(d.textSource?.path);
  }
  for (const i of contract.inputs ?? []) add(i.path);
  for (const s of contract.grounding?.sources ?? []) add(s);
  const isDeclared = (file) =>
    declared.has(normalizeContractPath(file)) ||
    [...declared].some((d) => normalizeContractPath(file).startsWith(`${d}/`));
  if (!(contract.deliverables ?? []).some((d) => (d.role ?? 'primary') === 'primary')) {
    problems.push('no primary deliverable');
  }
  const ids = new Set();
  for (const c of contract.criteria ?? []) {
    if (ids.has(c.id)) problems.push(`duplicate criterion id "${c.id}"`);
    ids.add(c.id);
    if ((c.enforce ?? 'gate') === 'gate' && !(c.checks ?? []).length) {
      problems.push(`criterion "${c.id}" is enforced as a gate but has no checks`);
    }
    for (const check of c.checks ?? []) {
      for (const file of checkedFiles(check)) {
        if (!isDeclared(file)) {
          problems.push(
            `criterion "${c.id}" checks ${file}, which the contract does not declare as a deliverable, text source, input or grounding source`,
          );
        }
      }
    }
  }
  if (typeof contract.goal !== 'string' || !contract.goal.trim() || contract.goal.length > 400) {
    problems.push('goal must be 1-400 characters');
  }
  return problems;
}

/**
 * Problems a contract has against the book it belongs to: a `{{token}}` the
 * book never defines interpolates to itself and names a file nobody writes,
 * and a pattern that does not compile fails every run.
 */
export function contractBookProblems(contract, book) {
  const problems = [];
  const params = new Set(Object.keys(book.paramSchema?.properties ?? {}));
  const tokens = new Set(
    [...JSON.stringify(contract).matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map((m) => m[1]),
  );
  for (const token of tokens) {
    if (!params.has(token) && !RUNTIME_TOKEN.test(token)) {
      problems.push(`{{${token}}} is not one of the book's parameters (${[...params].join(', ') || 'none'})`);
    }
  }
  for (const c of contract.criteria ?? []) {
    for (const check of c.checks ?? []) {
      if (!PATTERN_KINDS.has(check.kind) || typeof check.pattern !== 'string') continue;
      try {
        new RegExp(check.pattern, check.flags ?? '');
      } catch (err) {
        problems.push(`criterion "${c.id}": pattern ${JSON.stringify(check.pattern)} does not compile (${err.message})`);
      }
    }
  }
  const bookText = JSON.stringify(book.steps ?? []);
  for (const d of contract.deliverables ?? []) {
    for (const path of [d.path, d.textSource?.path]) {
      if (!path || path === './') continue;
      const name = path.split('/').filter(Boolean).at(-1);
      if (name && !bookText.includes(name)) {
        problems.push(`deliverable "${d.id}" names ${path}, but no step of the book mentions ${name}`);
      }
    }
  }
  return problems;
}

/** Kinds that grade a recipe's process or need a model; a contract never has to carry them. */
const NOT_CARRIED = new Set([
  'judge',
  'markdownHeadingsMatch',
  'planStructure',
  'corpusBatches',
  'corpusCoverage',
  'corpusReadEvidence',
  'corpusBatchObservations',
  'artifactReadEvidence',
  'researchEvidence',
]);

const gateChecks = (step) => {
  const gate = step.gate;
  if (!gate) return [];
  return Array.isArray(gate) ? gate : (gate.checks ?? []);
};

const declaresFile = (contract) => {
  const declared = (contract.deliverables ?? [])
    .flatMap((d) => [{ path: d.path, artifact: d.artifact }, d.textSource ?? {}])
    .filter((d) => d.path)
    .map((d) => ({ path: normalizeContractPath(d.path), artifact: d.artifact === true }));
  // `./` is the project's own files, so it never covers the artifacts drawer.
  return (file, artifact = false) => {
    const f = normalizeContractPath(file);
    return declared.some(
      (d) =>
        d.artifact === artifact &&
        (f === d.path || f.startsWith(`${d.path}/`) || d.path === '' || d.path === '.'),
    );
  };
};

/**
 * The checks the book's own steps already hold a deliverable to. A run held
 * only to the contract never meets those gates, so a check left out of the
 * contract is a bar that run is no longer held to.
 */
export function bookDeliverableChecks(contract, book) {
  const isDeclared = declaresFile(contract);
  const inputs = new Set((contract.inputs ?? []).map((i) => normalizeContractPath(i.path)));
  const known = (file) =>
    isDeclared(file) || isDeclared(file, true) || inputs.has(normalizeContractPath(file));
  return (book.steps ?? []).flatMap(gateChecks).filter((check) => {
    if (NOT_CARRIED.has(check.kind)) return false;
    if (check.kind === 'commandEvidence') return check.expect === 'pass';
    const files = checkedFiles(check);
    if (!files.length || !files.every((f) => isDeclared(f, check.artifact === true))) return false;
    return (check.sourceFiles ?? []).every(known);
  });
}

/** Whether a contract check holds its file to a book check's bar, perhaps with a wider pattern. */
export function carriesBookCheck(contractCheck, bookCheck) {
  const files = (c) => checkedFiles(c).map(normalizeContractPath).sort().join('|');
  const sized = (c) => c.kind === 'minBytes' || c.kind === 'totalMinBytes';
  // Half the book's floor still rules out a stub, and any size floor rules out an empty file.
  if (bookCheck.kind === 'sniff' && bookCheck.sniff === 'nonempty') {
    return sized(contractCheck) && files(contractCheck).includes(files(bookCheck));
  }
  if (contractCheck.kind !== bookCheck.kind) return false;
  if (bookCheck.kind === 'commandEvidence') return contractCheck.script === bookCheck.script;
  if (files(contractCheck) !== files(bookCheck)) return false;
  if (sized(bookCheck)) return true;
  if (PATTERN_KINDS.has(bookCheck.kind) && typeof bookCheck.pattern === 'string') {
    return (
      contractCheck.pattern === bookCheck.pattern ||
      (!!bookCheck.label && contractCheck.label === bookCheck.label)
    );
  }
  if (bookCheck.kind === 'sniff') return contractCheck.sniff === bookCheck.sniff;
  if (bookCheck.kind === 'jsonPathEquals') return contractCheck.path === bookCheck.path;
  return true;
}

/** Book checks on a deliverable that the contract does not enforce, one line each. */
export function droppedBookChecks(contract, book) {
  const gated = (contract.criteria ?? [])
    .filter((c) => (c.enforce ?? 'gate') === 'gate')
    .flatMap((c) => c.checks ?? []);
  const seen = new Set();
  const problems = [];
  for (const check of bookDeliverableChecks(contract, book)) {
    if (check.kind === 'citationsResolve' && !(check.minCitations > 0)) continue;
    if (check.kind === 'minBytes' && check.bytes < 50) continue;
    if (gated.some((c) => carriesBookCheck(c, check))) continue;
    const key = JSON.stringify(check);
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push(
      `the book's own steps enforce ${key}, and no enforced criterion carries it; add it (a wider pattern under the same label is fine)`,
    );
  }
  return problems;
}

/** Whether a test looks at what the work says, not only that a file of some size is there. */
export function gradesContent(test) {
  const { deliverables = [], checks = [], taskNotes, taskGraph } = test.success ?? {};
  return (
    checks.length > 0 ||
    deliverables.some((d) => d.checks?.length > 0) ||
    [taskNotes, taskGraph].some((facts) =>
      Object.values(facts ?? {}).some((value) => Array.isArray(value) && value.length > 0),
    )
  );
}

/**
 * Whether a book can be run and judged by its result: a sound contract, and a
 * test that reads the work. Without a contract every task from the book falls
 * back to one session per step; with a test that only finds the file, a run
 * that wrote the wrong thing passes.
 */
export function outcomeProblems(book, test) {
  const problems = [];
  if (!book.contract) {
    problems.push('no contract: state the result it promises (docs/craftbook-contracts.md)');
  } else {
    problems.push(...lintContract(book.contract), ...contractBookProblems(book.contract, book));
  }
  if (!test) problems.push('no test.json');
  else if (!gradesContent(test)) {
    problems.push('test.json only looks for files: add checks on what they say (docs/craftbook-contracts.md)');
  }
  return problems;
}
