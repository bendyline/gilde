#!/usr/bin/env node
/**
 * Guardrail: refuse to publish an @bendyline/gilde tarball that has grown
 * past sane bounds (fat model blobs would land here first), that ships the
 * community tier as loose files instead of its pack, that has picked up build-time tooling
 * the package is not meant to carry, or that is missing the authoring sources
 * downstream regeneration checks resolve from the installed package.
 *
 * Usage:
 *   node tools/check-package-size.mjs
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, KIND_DIR } from './lib/walk.mjs';

const MAX_TARBALL_BYTES = 60 * 1024 * 1024;
// About 1.5x the 2026-12-20 measurement (208.5 MiB, after the community tier
// grew to 36.6k toolsets): room for ordinary registry growth, still a stop for
// a duplicated tier or model blobs.
const MAX_UNPACKED_BYTES = 320 * 1024 * 1024;
// authoring/ is ~0.9 MiB (one family). Headroom for a couple more, low enough
// that a bulk import trips it before it reaches consumers.
const MAX_AUTHORING_BYTES = 4 * 1024 * 1024;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const result = spawnSync(npmCommand, ['pack', '--dry-run', '--json'], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  env: process.env,
  // Windows cannot spawn .cmd shims directly (EINVAL); the shell is needed
  // only to dispatch this fixed npm command and receives no user input.
  shell: process.platform === 'win32',
});

if (result.status !== 0) {
  console.error(
    (result.stderr ?? '').trim() ||
      result.error?.message ||
      `${npmCommand} pack --dry-run failed.`,
  );
  process.exit(1);
}

let report;
try {
  // Lifecycle output from `prepack` may precede npm's JSON on stdout. Find
  // the first line-starting JSON value that consumes the rest of the output.
  let parsed;
  for (let offset = 0; offset < result.stdout.length; offset++) {
    if (offset > 0 && result.stdout[offset - 1] !== '\n') continue;
    if (result.stdout[offset] !== '[' && result.stdout[offset] !== '{') continue;
    try {
      parsed = JSON.parse(result.stdout.slice(offset));
      break;
    } catch {
      // This was lifecycle output rather than npm's final JSON; keep looking.
    }
  }
  if (!parsed) throw new Error('npm pack emitted no JSON report');
  if (Array.isArray(parsed)) report = parsed[0];
  else if (Array.isArray(parsed?.files)) report = parsed;
  else report = Object.values(parsed ?? {}).find((entry) => Array.isArray(entry?.files));
} catch {
  console.error(`Could not parse npm pack output: ${String(result.stdout).slice(0, 200)}`);
  process.exit(1);
}

const tarball = Number(report?.size);
const unpacked = Number(report?.unpackedSize);
if (!Number.isFinite(tarball) || !Number.isFinite(unpacked)) {
  console.error('npm pack report is missing size/unpackedSize.');
  process.exit(1);
}

const mb = (n) => (n / (1024 * 1024)).toFixed(1) + ' MiB';
console.log(`tarball:  ${mb(tarball)} (limit ${mb(MAX_TARBALL_BYTES)})`);
console.log(`unpacked: ${mb(unpacked)} (limit ${mb(MAX_UNPACKED_BYTES)})`);
console.log(`files:    ${report.entryCount ?? 'unknown'}`);

let failed = false;
const packaged = Array.isArray(report.files)
  ? report.files.map((entry) => ({ path: String(entry.path), size: Number(entry.size) || 0 }))
  : [];
const packagedPaths = new Set(packaged.map((entry) => entry.path));

// Catalog indexes are generated during `prepack`, not committed to Git. Keep
// the package contract explicit so an ignore-rule or lifecycle regression
// cannot silently publish a tarball that the catalog loader cannot list.
const catalogRoots = KINDS.map((kind) => `data/${KIND_DIR[kind]}`);
for (const root of catalogRoots) {
  for (const filename of ['raw-index.json', 'index.json']) {
    const required = `${root}/${filename}`;
    if (!packagedPaths.has(required)) {
      console.error(`FAIL: generated catalog index is missing from the package: ${required}`);
      failed = true;
    }
  }
}

// The community tier ships as one content pack (tools/pack-community.mjs, which
// also refuses to pack without its indexes). Its ~45k loose files were nearly
// half of a Gezel npm install's files.
if (!packagedPaths.has('data/community/content.pack')) {
  console.error('FAIL: the community tier is missing its pack: data/community/content.pack');
  failed = true;
}
// Gezel reads a packed directory only through its pack, and its bundle check
// wants the pack alone in it.
const looseCommunity = packaged.filter(
  (entry) =>
    entry.path.startsWith('data/community/') && entry.path !== 'data/community/content.pack',
);
if (looseCommunity.length > 0) {
  console.error(
    `FAIL: ${looseCommunity.length} loose community files would ship beside the pack (first: ${looseCommunity[0].path})`,
  );
  failed = true;
}

// `authoring/` ships on purpose: Gezel's regen fidelity suite resolves these
// inputs from the installed package and silently skips without them. Keep the
// exact-pinned anchors present...
for (const required of [
  'authoring/gstack/README.md',
  'authoring/gstack/LICENSE.gstack',
  'authoring/gstack/wave.json',
  'authoring/gstack/snapshots/spec/SKILL.md',
  'authoring/gstack/overlays/spec.json',
  'authoring/gstack/evals/spec.json',
  'authoring/chat-models/README.md',
  'authoring/chat-models/muse-glimmer-30b-q4.json',
]) {
  if (!packagedPaths.has(required)) {
    console.error(`FAIL: required exact-pinned authoring source is missing: ${required}`);
    failed = true;
  }
}

// ...but `files: ["authoring"]` is a whole-directory grant, so a new family
// would ship with no packaging decision at the door. This budget is the door:
// raise it deliberately when a family genuinely belongs in consumers' installs.
const authoringBytes = packaged
  .filter((entry) => entry.path.startsWith('authoring/'))
  .reduce((total, entry) => total + entry.size, 0);
console.log(`authoring: ${mb(authoringBytes)} (limit ${mb(MAX_AUTHORING_BYTES)})`);
if (authoringBytes > MAX_AUTHORING_BYTES) {
  console.error(
    'FAIL: authoring/ exceeds its package budget. Confirm the new source tree must ship ' +
      'to consumers, then raise MAX_AUTHORING_BYTES in this file.',
  );
  failed = true;
}

// Build machinery never ships, whatever `files` grows to say.
for (const forbidden of ['tools/', 'docs/', 'reports/', '.github/']) {
  const leaked = packaged.filter((entry) => entry.path.startsWith(forbidden));
  if (leaked.length > 0) {
    console.error(
      `FAIL: build-time tooling must not be published: ${leaked.length} file(s) under ${forbidden} (e.g. ${leaked[0].path})`,
    );
    failed = true;
  }
}
if (tarball > MAX_TARBALL_BYTES) {
  console.error('FAIL: tarball exceeds the 60 MB limit.');
  failed = true;
}
if (unpacked > MAX_UNPACKED_BYTES) {
  console.error('FAIL: unpacked size exceeds the 200 MB limit.');
  failed = true;
}
process.exit(failed ? 1 : 0);
