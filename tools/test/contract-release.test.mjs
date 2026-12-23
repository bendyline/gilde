import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRepairs, withoutGeneratedRecipe } from '../lib/book-text.mjs';
import { contractFloor } from '../lib/contract-floor.mjs';

test('a description keeps its purpose and drops the generated recipe', () => {
  const description = [
    'Turn a brief into a memo.',
    'A gallery craftbook generated from an archetype spec. Edit the spec, not this file.',
    'Phases:',
    '1. **Outline** (planner) → `outline.md`',
    'Never invent a figure.',
    'The gates never advance with an unmet criterion; the step loops back.',
  ].join('\n\n');
  assert.equal(
    withoutGeneratedRecipe(description),
    'Turn a brief into a memo.\n\nNever invent a figure.',
  );
});

test('a description somebody wrote is returned as it was', () => {
  const description = 'Turn a brief into a memo.\n\n1. Ask who reads it.\n2. Write it.\n';
  assert.equal(withoutGeneratedRecipe(description), description);
});

const book = {
  steps: [{ id: 'extract', prompt: 'Write out/a.md, then check out/a.md.', gate: { checks: [{ file: 'a.md' }] } }],
};

test('repairs change a copy, by step id', () => {
  const repaired = withRepairs(book, [
    { at: 'steps.extract.gate.checks.0.file', value: 'out/b.md' },
    { at: 'steps.extract.prompt', find: 'out/a.md', replace: 'out/b.md' },
  ]);
  assert.equal(repaired.steps[0].gate.checks[0].file, 'out/b.md');
  assert.equal(repaired.steps[0].prompt, 'Write out/b.md, then check out/b.md.');
  assert.equal(book.steps[0].gate.checks[0].file, 'a.md');
});

test('a repair that no longer fits the book is an error', () => {
  assert.throws(() => withRepairs(book, [{ at: 'steps.gone.prompt', value: 'x' }]), /nothing at "gone"/);
  assert.throws(
    () => withRepairs(book, [{ at: 'steps.extract.prompt', find: 'c.md', replace: 'd.md' }]),
    /does not contain "c\.md"/,
  );
});

test('a book needs the build that can run it without its steps', () => {
  const plain = { contract: { deliverables: [{ kind: 'code-module', path: 'src/a.ts' }] }, steps: [{ id: 'a' }] };
  const floor = contractFloor(plain);
  const newer = (extra) => contractFloor({ ...plain, ...extra }) !== floor;
  assert.ok(newer({ hooks: [{ phase: 'PreToolUse' }] }));
  assert.ok(newer({ steps: [{ id: 'a', libraries: ['chart'] }] }));
  assert.ok(newer({ contract: { deliverables: [{ kind: 'code-module', path: 'intake.py' }] } }));
  assert.ok(!newer({ contract: { deliverables: [{ kind: 'markdown-doc', path: 'notes.txt' }] } }));
});
