/**
 * The parts of a craftbook that describe its recipe where only its purpose
 * belongs, and the small repairs a new version may carry.
 *
 * A book's description opens every task made from it. Books generated from an
 * archetype spec had their phase list appended there, so a goal-only run was
 * handed the recipe it is meant to work without, and a stepwise run read each
 * step twice (the kickoff already lists the steps).
 */

const GENERATED_PARAGRAPHS = [
  /^A gallery craftbook generated from an archetype spec\./,
  /^This book is a DECLARATIVE FANOUT host\./,
  /^(?:Phases|Steps):$/,
  /^\d+\. .+ → /,
  /^The gates never advance with an unmet criterion/,
  /^The evaluate step holds the gate/,
  /^Deliverables marked "artifact" land in the project's artifacts drawer/,
  /^Working files under \{\{workPath\}\}/,
];

/** The description without the generator's own account of the recipe. */
export function withoutGeneratedRecipe(description) {
  const paragraphs = description.trim().split(/\n{2,}/);
  const kept = paragraphs.filter(
    (paragraph) => !GENERATED_PARAGRAPHS.some((pattern) => pattern.test(paragraph.trim())),
  );
  return kept.length === paragraphs.length ? description : kept.join('\n\n').trim();
}

/** Step ids read better than positions, and survive a reordered book. */
function child(node, key, at) {
  const found = Array.isArray(node)
    ? (node.find((entry) => entry?.id === key) ?? node[Number(key)])
    : node?.[key];
  if (found === undefined) throw new Error(`${at}: nothing at "${key}"`);
  return found;
}

/**
 * Apply reviewed repairs to a copy of a book. Each one is
 * `{ at: "steps.extract.gate.checks.0.file", value }`, or `find`/`replace` to
 * change part of a string. A repair that no longer fits is an error, so a
 * stale one can never release a half-fixed book.
 */
export function withRepairs(book, repairs = []) {
  const copy = structuredClone(book);
  for (const { at, value, find, replace } of repairs) {
    const keys = at.split('.');
    const last = keys.pop();
    const parent = keys.reduce((node, key) => child(node, key, at), copy);
    if (find === undefined) {
      parent[last] = value;
      continue;
    }
    const current = child(parent, last, at);
    if (typeof current !== 'string' || !current.includes(find)) {
      throw new Error(`${at}: does not contain "${find}"`);
    }
    parent[last] = current.replaceAll(find, () => replace);
  }
  return copy;
}
