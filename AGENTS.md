# AGENTS.md — the contract for AI contributors

Many gilde contributions are authored by AI agents. This file is the
precise, mechanical contract. Follow it and your PR will pass CI on the
first try.

## Building Gezel apps

A Gezel app combines only the parts it needs: a project type, custom page,
gezel role templates, craftbooks, scripts, data, and project defaults. Start with
the public [app authoring guide](https://github.com/bendyline/gezel/blob/main/docs/handboek/technical/building-ai-apps-inside-gezel.md),
[page API guide](https://github.com/bendyline/gezel/blob/main/docs/handboek/technical/gezel-page-apis.md), and
[page style guide](https://github.com/bendyline/gezel/blob/main/docs/handboek/technical/gezel-app-page-style-guide.md).
Organize every page by the [app UX guide](https://github.com/bendyline/gezel/blob/main/docs/handboek/technical/gezel-app-ux-guide.md):
Home and noun tabs, actions as keys that open dialogs, row actions, and inline settings.
Then read [this catalog's page contract](docs/page-authoring.md).

Use the shared `window.gezel` APIs and injected fonts. Keep type-owned pages
separate from user files. Write the data/permission contract before adding roles
or scripts, and validate against the generated schemas. Gilde content belongs
in `data/`; missing shared capabilities belong in the Gezel runtime. A valid
payload and a working standalone demo are not proof of a working live app:
test adoption, permissions, page actions, and any crew/craftbook workflow.

## Layout grammar

```
data/<kind-dir>/<shard>/<id>/manifest.json                    identity
data/<kind-dir>/<shard>/<id>/versions/<semver>/...            released content
data/<kind-dir>/raw-index.json                                generated listing (item files verbatim)
data/<kind-dir>/index.json                                    generated legacy listing
authoring/<family>/                                            generator inputs
```

- `<kind-dir>` is one of: `chat-models`, `image-models`, `image-loras`,
  `video-models`, `knowledge-catalogs`, `page-libraries`, `toolsets`,
  `connector-types`, `project-types`, `gezel-templates`, `craftbook-templates`. The community tier mirrors this under
  `data/community/toolsets/`.
- `<id>`: lowercase, matches `[a-z0-9][a-z0-9-]*`. The item's directory
  name must equal the `id` field inside its manifests.
- `<shard>`: exactly the first two characters of the id, lowercased.
  `meeting-notes-digest` lives under `me/meeting-notes-digest/`.
- Version directory names are valid semver and must equal the `version`
  field of the file(s) inside. Every version carries `releasedAt` (ISO
  8601).
- A new project-type version reaches existing projects on its own within
  its major (CONTRIBUTING.md, "Project type versions reach existing
  projects"): keep seed format stamps within a major, give a param added
  within a major a `default`, and make a data-shape change a new major.

## Identity vs version

The identity `manifest.json` holds what is true across versions:
`schemaVersion`, `kind` (singular, e.g. `chat-model`), `id`, `name`,
`description`, `tags`, `maintainer`, optional chat-model `maker` when the
maintainer is a converter rather than the core-model creator, `license`, plus kind-specific fields
(models: `parameterSize`, `contextWindow`, `tuning`, `style`; templates:
`role`; craftbooks: lifecycle `role`). `yankedVersions` (optional) lists
released versions that must not be installed — entries must name version
directories that actually exist.

The `versions/<semver>/` directory holds the released payload:

- chat/image/video models: `manifest.json` with the engine source blocks
  (`llamaCpp`, `mlx`, `ollama`, `ds4` for chat; `downloadUrl`/`source` for
  image/video). Every `sha256` is 64 lowercase hex chars; download URLs
  point at `https://huggingface.co/...`.
- image/video models: every safetensors weight file also carries `tensors`,
  the element count at each stored precision read from the file's header.
  Gezel prices the model's memory from it before downloading anything, and
  hides a model only when the facts prove it cannot run. Never write it by
  hand: once the files, shas and sizes are in place, run
  `npm run pin-weight-tensors -- <version manifest.json>`. `npm run validate`
  refuses a newest version without it. GGUF files need none.
- gezel-templates: `manifest.json` + `about.md` (the role's prose).
- project-types: `manifest.json` + `about.md`, `mission.md`, optional
  `game.json`, `pages/**`.
- craftbook-templates (V2): **no version manifest.json** — instead
  `craftbook.json` (the full doc) and `test.json` (the eval sidecar).

## Craftbook rules

`craftbook.json` must be fully resolved:

- Identity `role` is one of `project-starter`, `maintenance-review`, or
  `general`. Use `project-starter` only for greenfield recipes that assume a
  blank workspace; established codebases intentionally hide that shelf.
- `entryStepId` names an existing step.
- Every step has an explicit, unique `id`.
- No `deliverable` shorthand anywhere — write the expanded steps.
- `toolsets` should reference real toolset ids where they are local
  (unknown references are a warning, not an error).

Every live craftbook carries a `contract` (the result it promises) and a
`test.json` that reads what the work says. `npm run check` refuses a book
without them. Read [docs/craftbook-contracts.md](docs/craftbook-contracts.md)
before writing either.

## Generated-family authoring

`authoring/` holds maintained inputs for catalog families whose released
payloads are expanded by a generator. It is not an alternate runtime catalog:
generated `manifest.json`, `craftbook.json`, and `test.json` still belong
under `data/`, and the index builder reads only `data/`.

It does ship in the npm package, unlike `tools/`. Downstream regeneration
checks resolve these inputs from the installed package and go quiet rather
than fail without them, so `tools/check-package-size.mjs` asserts the pinned
sources are in the tarball. That same guardrail caps `authoring/` at a byte
budget: `files` grants the whole directory, so a new family ships
automatically unless the budget forces the decision. Adding one means raising
`MAX_AUTHORING_BYTES` on purpose, not discovering it in a release.

For `authoring/gstack/`:

- `wave.json` owns release metadata and the source-to-craftbook mapping.
- `snapshots/` is a frozen upstream capture; do not casually rewrite it.
- `overlays/` owns Gezel-native workflow curation.
- `evals/` owns the source form of each generated `test.json`.
- `persona-drafts/` is review-only and never ships as a gezel template
  without a separate curated release.

Run the Gezel-side importer documented in `authoring/gstack/README.md`, then
commit source and generated output together. Never hand-edit an emitted
released version or generate from a different Gilde revision.

For `authoring/knowledge-keywords/`:

- `rules.json` owns each knowledge catalog's hand-written `terms` and the
  rules that pick phrases from its articles.
- `npm run build-knowledge-keywords` writes `keywords.json` beside each
  catalog's identity `manifest.json`; Gezel matches those phrases against
  what a person types to suggest a catalog they have not installed. Never
  hand-edit `keywords.json`: change `rules.json` and regenerate.
- Regenerate after adding a knowledge catalog or a new catalog version. See
  `authoring/knowledge-keywords/README.md`.

## Project page demo contract

Every latest project-type page under `pages/**` must also run outside the
Gezel preview host. Generated standalone pages are the live demos embedded on
gezel.com and the fastest way to dogfood a project type in a browser.

- For API v1 pages, use `window.gezel || window.makeDemoGezel(...)`; the preview
  host/exporter supplies the bootstrap, components and fonts. Never copy these
  into app source. Use `gezel.page.mode`. Do not parse capability
  URLs or infer a live bridge merely from being inside an iframe.
- Add `<meta name="gezel-demo" content="standalone" />` and a visible element
  marked `data-gezel-demo-banner` that explains sample data stays in the page.
- In demo mode, render representative deterministic
  sample data immediately. Do not leave the page empty or show a read-only/error
  state.
- Keep the page's meaningful controls usable in demo mode. Mutations stay in
  memory, and a `Reset demo` control restores the initial sample state.
- A page with a conversation scripts its companion for the demo: a
  `demo-chat.js` beside the entry page, passed as `chat: window.demoChat`
  (see [the sample conversation](docs/page-authoring.md#the-sample-conversation)).
  Each suggestion does real work through the app's tools. Re-read state in
  replies and reactions; a queued reaction may run after the page moved on.
- Demo mode must not fetch private project URLs, post messages to an arbitrary
  parent, require credentials, or use external network assets.
- Live behavior uses the injected shared API: the embedded host relays calls;
  app-serve uses its authenticated transport. Never replace a live error with samples.

`npm run check-page-demos` enforces the structural markers on every current
project-type page. Browser interaction checks remain part of review for pages
with controls.

## Never edit

- Catalog-root `raw-index.json` and `index.json` files (the paths shown in the
  layout grammar) are generated and Git-ignored. `npm run build` writes them
  locally, and npm's `prepack` lifecycle regenerates them for published
  tarballs. Never add them to a commit. Nested project payloads named
  `index.json` are authored content and remain tracked.
- `schemas/` — generated from gezel core's Zod schemas, refreshed from the
  gezel repo.
- `data/community/` — bot-managed MCP-registry imports. What may be listed
  there is decided by `tools/lib/community-policy.mjs`; to exclude an entry,
  change the policy (or its `DENIED_TOOLSET_IDS`), then `npm run fix`.
- Released `versions/<v>/` directories — add a new version instead;
  yank via `yankedVersions`.

## Image LoRAs

An `image-loras` item is a style or a speed shortcut for image models the
catalog already ships. People see them as **Styles** and **Fast mode**.

- **Content policy.** Family-safe styles (watercolor, papercut, pixel art,
  ink, 3D render, coloring book) and speed LoRAs (Lightning, LCM, distills)
  only. Never an NSFW or "uncensored" LoRA, never one that copies a real
  person, a face or a celebrity, and never one whose card or sample images
  suggest adult content. `validate` refuses the obvious words; review is what
  keeps the rest out.
- **Files.** Hugging Face only, `.safetensors` only (the engine would also load
  pickle files), sha256-pinned, with `tensors` from `npm run pin-weight-tensors`.
- **Fit.** `baseModels` lists the image-model ids it was checked on. A LoRA fits
  a model version, not a quantization, so list each quantization. A LoRA id
  never equals an image-model id.
- **Recipe.** `prompt.prefix`/`suffix` carries trigger words, or the edit
  instruction the style was trained on; the engine adds them for the person. A
  `speed` LoRA states `render.steps`, plus `cfg`, `sampler` and `scheduler` when
  it needs them.
- **License.** Name it, with `licenseClass` and `commercialUse` as for models. A
  LoRA inherits its base model's terms: every Krea 2 LoRA is
  `commercial-restricted`.
- **Admission.** Before a LoRA enters the catalog:
  - an image-bench grid, with and without it on each base model
    (`pnpm --filter @bendyline/gezel-evals run image-bench -- --models <base>
    --arms base,fast` or `--arms base,style:<id>`), shows the effect and keeps
    the subject;
  - a person has looked at its outputs and at its card's sample images;
  - the version's `notes` say where and when it was checked: hardware, date,
    and what the bench showed.

## Page libraries

A `page-libraries` item is a JavaScript library that pages a gezel writes load
from the person's computer, with no network (gezel `docs/page-libraries.md`).
One item per library. Each version of the item lists its **lines**: one pinned
npm release each, answering a range of the versions a page may ask for.

- **Lines follow what models write.** A line answers `answers.from` up to
  `answers.before`, in the forms a page loads it in: `module` (an ES module),
  `classic` (a plain `<script>` setting a global), `style`. At most one line per
  form is the `default`. three has a current module line and a 0.128 line for
  the plain-script `r128` pattern models still emit.
- **Pins.** `source` names the npm package, exact version and the tarball's
  SHA-256. The line's `version` equals the package version: it is the address
  pages load from.
- **Files.** `include` lists the files and folders taken from the package;
  nothing else is installed. Leave out wasm decoders, Node builds and other
  weight a page never loads. Every request a form maps must be included.
- **Spellings.** `packages` (npm names), `paths` and `cdnjs.files` (other
  spellings of a file), `urls` (whole addresses such as `d3js.org/d3.v7.min.js`).
- **Requires.** A line's module files may import only the line's own packages
  and what `requires` lists. A package whose module build re-exports other
  packages (d3's `.mjs`) is offered as a plain script until a build of our own
  exists.
- **License.** MIT, ISC, BSD or Apache-2.0 only, with `notice` naming the
  license file, which is copied into every exported page.
- **A new release** is a new item version listing every line it keeps; never
  edit a released version.

## Validation loop

```
npm run validate       full-tree structural + schema validation
npm run check-authoring  generated-family source/output consistency
npm run build          regenerate ignored indexes for local use
npm run lint-models    chat-model completeness lint
npm run check-page-demos  latest project pages carry the standalone contract
```

Findings print as:

```
ERROR data/chat-models/qw/qwen3.5-2b-q4/manifest.json #/tuning — missing-tuning: <message>
```

That is: severity, file path, JSON pointer to the offending field, rule
name, message. Fix the field the pointer names, re-run, repeat until
clean, and paste the final summary line into your PR description.

## Style

- JSON files: two-space indent, trailing newline, key order as authored
  (`npm run format` fixes this mechanically).
- Markdown prose (`about.md`): plain, warm, no emojis.
- Keep diffs minimal — do not reformat files you did not change.

File explorers should reuse the shared file card and file adder, with explicit `pages.imports` destinations and standalone in-memory import/reset support. Follow [the component authoring contract](docs/page-authoring.md#shared-file-components-and-scoped-imports).
