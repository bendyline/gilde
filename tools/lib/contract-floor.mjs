/** Which gezel builds may run a book by its contract alone. */

/** The first build that reads contracts. */
const READS_CONTRACTS = '1.26295';

/**
 * The first build that runs these three goal-only without harm: it keeps a
 * book with tool hooks on its steps (the hooks live on them), gives the one
 * goal step every library the steps asked for, and does not parse a Python,
 * shell or SQL deliverable as TypeScript.
 */
const RUNS_ANY_BOOK = '1.26357';

const PARSED_CODE = /\.(?:[cm]?[jt]sx?|json|ya?ml|html?)$/i;
const CODE_KINDS = new Set(['code-module', 'code-with-tests']);

export function gezelVersionCmp(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

export function contractFloor(book) {
  const needsNewBuild =
    book.hooks?.length > 0 ||
    (book.steps ?? []).some((step) => step.libraries?.length > 0) ||
    (book.contract?.deliverables ?? []).some(
      (d) => CODE_KINDS.has(d.kind) && !PARSED_CODE.test(d.path),
    );
  return needsNewBuild ? RUNS_ANY_BOOK : READS_CONTRACTS;
}
