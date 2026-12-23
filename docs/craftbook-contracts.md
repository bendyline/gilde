# Contracts and tests for craftbooks

Gezel can run a craftbook two ways: one session per step, or one session that
is given the goal and held to the result ("goal only"). Goal only does better
work on most models, and it is possible only when the book says what a good
result is. That statement is the book's `contract`. Every live craftbook needs
one, and `npm run check` refuses a book without it.

## The contract

`contract` sits before `steps` in `craftbook.json`. The schema is
`schemas/craftbook-doc.schema.json`; the full reference is gezel's
`docs/task-strategies.md`.

```json
"contract": {
  "goal": "A one-page brief that answers the question, with every figure traceable to a supplied file.",
  "deliverables": [
    { "id": "brief", "path": "{{workPath}}/brief.md", "artifact": true, "kind": "markdown-doc", "description": "The brief" }
  ],
  "criteria": [
    {
      "id": "sections",
      "kind": "acceptance",
      "text": "The brief has \"Findings\" and \"Open questions\" sections",
      "checks": [{ "kind": "contains", "file": "{{workPath}}/brief.md", "artifact": true, "pattern": "^#{1,3}\\s+.*findings", "flags": "im", "label": "a Findings section" }]
    },
    {
      "id": "plain",
      "kind": "quality",
      "enforce": "advisory",
      "text": "Someone who missed the meeting can follow it",
      "judge": { "rubric": "Can a reader with no background follow the brief?" }
    }
  ]
}
```

- **Judge the result, never the recipe.** A check may read only files the
  contract declares. `scope.md` and `verdict.md` are how one recipe works; a
  goal-only run never writes them.
- **Say in `text` everything a check needs.** The model sees the text, not the
  pattern. If the check wants a heading called "Findings", the text names it.
- **Enforce what good work always passes.** A criterion without `enforce` is a
  gate and needs `checks`. Use `"enforce": "advisory"` for anything that
  depends on judgment, and for citations and figures.
- **Enforce more than size.** A book gated only by `minBytes` is finished as
  soon as the file exists. A book with nothing enforced cannot run goal only.
- **Prefer checks the phone has:** `minBytes`, `contains`, `notContains`,
  `sniff`, `fileCount`, `csvShape`, `tableShape`, `recordSchema`. Any other
  enforced kind takes the book off the phone.
- **Ask for a report when the work is edits.** A book that changes files it
  cannot name ahead of time should declare a short report of what changed.

## The test

`test.json` has to read the work. A test that only looks for a file passes a
run that wrote the wrong thing, and `npm run check` refuses it.

- Write the request the way a person would send it. Do not name the craftbook,
  its steps or the traps.
- Supply files with something to get wrong: an old price, two people with
  similar names, a corrected figure in a later email.
- Check the facts the traps decide, in every wording a good answer might use.
- Grade files the contract declares or the request asks for by name. Write the
  task folder as `{{task.dir}}`, never `{{workPath}}`.
- Never set a length floor above the contract's.

## Tools

```sh
node tools/draft-contract.mjs --missing             # draft contracts into tools/contract-drafts/
node tools/add-contract.mjs --from tools/contract-drafts --tests <folder>          # report
node tools/add-contract.mjs --from tools/contract-drafts --tests <folder> --write  # new versions
```

`add-contract.mjs` writes a new patch version and never touches a released
one. A contract file may also carry `repairs` to the book itself. Drafted tests
come from the Gezel checkout, `pnpm --filter @bendyline/gezel-evals
craftbook:draft-tests`, which proves each one: two good answers that must pass
and planted mistakes that must fail. Before enforcing a content check, run it
against answers written by a model that never saw it (`--solve-only`, then
`--regrade`).
