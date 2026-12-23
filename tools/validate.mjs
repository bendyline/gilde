#!/usr/bin/env node
/**
 * Full-tree validation for the gilde content repo. Collects ALL findings
 * (never fail-fast), renders them human-readable (default), as GitHub
 * workflow annotations (--github), or as JSON (--json). Errors exit 1;
 * warnings alone exit 0.
 *
 * Layers:
 *   1. Parse/hygiene - text/binary formats, extension allowlist, JSON parses, size caps
 *   2. Schema        - ajv (draft 2020-12) against schemas/*.schema.json
 *   3. Layout        - shard/id/kind/version-folder invariants
 *   4. Cross-checks  - craftbook graph, file references, model sources
 *   5. Community     - permissive-license and content policy for data/community/**
 *                      (content rules: lib/community-policy.mjs)
 *
 * Severity triage rule: a finding is an ERROR when it would also break
 * gezel's runtime (the Zod parse or the catalog merge); schema-only
 * strictness (the exported JSON Schema disagreeing with the tolerant
 * runtime) is a WARN. See the schema layer for the mechanics.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { communityPolicyViolation, loadCommunityToolset } from './lib/community-policy.mjs';
import { outcomeProblems } from './lib/contract-lint.mjs';
import { PERMISSIVE_LICENSES } from './lib/licenses.mjs';
import { discoverVersionFolders, loadIdentity } from './lib/manifest-merge.mjs';
import { loadSchema, zodParse } from './lib/jsonshape.mjs';

// Page libraries run inside every page that loads them and are copied into
// exported pages, so only permissive licenses, and every line must say which
// of its files carries the notice that travels with a copy.
const PAGE_LIBRARY_LICENSES = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);
import { makeCollector, render } from './lib/report.mjs';
import { safetensorsWeightFiles } from './lib/safetensors.mjs';
import { collectSeedExemptFiles } from './lib/seeds.mjs';
import { isSemver, safeCompare } from './lib/semver.mjs';
import { FILE_INDEX_FILENAME } from './lib/file-index.mjs';
import { DIR_KIND, KIND_DIR, isOsJunk, listItems, presentKinds } from './lib/walk.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const ONE_MB = 1024 * 1024;
const TEXT_EXTENSIONS = new Set(['.json', '.md', '.html', '.svg']);
const ALLOWED_EXTENSIONS = new Set([...TEXT_EXTENSIONS, '.webp']);
// Page bundles are ordinary local websites with scripts and styles.
// Keep these additions page-scoped.
// Bundled media samples belong only to project-page payloads.
const PAGE_EXTENSIONS = new Set([...ALLOWED_EXTENSIONS, '.js', '.css', '.webm', '.wav']);
const PAGE_PATH = /[\\/]project-types[\\/][^\\/]+[\\/][^\\/]+[\\/]versions[\\/][^\\/]+[\\/]pages[\\/]/;
// A craftbook's samples (the input it can try with nothing of the person's
// own) are real-world text files: a spreadsheet, a small code folder, a
// transcript. They are allowed only under versions/<v>/samples/ and still pass
// the UTF-8, no-NUL and size checks below.
const SAMPLE_EXTENSIONS = new Set([
  ...TEXT_EXTENSIONS,
  '.csv',
  '.tsv',
  '.txt',
  '.js',
  '.mjs',
  '.ts',
  '.py',
  '.css',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.vtt',
  '.srt',
]);
const SAMPLE_PATH = /[\\/]craftbook-templates[\\/][^\\/]+[\\/][^\\/]+[\\/]versions[\\/][^\\/]+[\\/]samples[\\/]/;
const HF_URL_PREFIX = 'https://huggingface.co/';
// Image LoRAs are family-safe styles and speed shortcuts only (AGENTS.md).
const IMAGE_LORA_DENYLIST = [
  /\bnsfw\b/i,
  /uncensor/i,
  /\bnud(e|ity)\b/i,
  /\bexplicit\b/i,
  /\bhentai\b/i,
  /realistic[\s-]+(person|people|portrait|face)/i,
  /face[\s-]*swap/i,
  /head[\s-]*swap/i,
  /\blikeness\b/i,
  /\bcelebrit/i,
  /\bdeepfake/i,
];
const URI_TEMPLATE_VARIABLE = /\{[A-Za-z_][A-Za-z0-9_-]*\}/g;
// Runtime-managed system toolsets ship with the app rather than as gilde
// catalog identities. Craftbooks may depend on them exactly like builtin.*
// groups without creating an unresolvable content reference.
const SYSTEM_TOOLSET_IDS = new Set(['@playwright/mcp']);

function parseArgs(argv) {
  const out = { mode: 'human', root: join(REPO_ROOT, 'data') };
  for (const raw of argv) {
    if (raw === '--github') out.mode = 'github';
    else if (raw === '--json') out.mode = 'json';
    else if (raw.startsWith('--root=')) out.root = resolve(raw.slice('--root='.length));
    else {
      console.error(`validate: unknown arg ${raw}`);
      console.error('usage: node tools/validate.mjs [--github] [--json] [--root=data]');
      process.exit(2);
    }
  }
  return out;
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    if (isOsJunk(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, out);
    else out.push(p);
  }
  return out;
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2));
  const dataRoot = args.root;
  const c = makeCollector(REPO_ROOT);
  const jsonCache = new Map();

  const readJson = (path) => {
    let cached = jsonCache.get(path);
    if (cached === undefined) {
      try {
        cached = { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) };
      } catch (err) {
        cached = { ok: false, error: err.message };
      }
      jsonCache.set(path, cached);
    }
    return cached;
  };

  // ── Layer 1: parse/hygiene over every file in the tree ─────────────
  const seedExempt = collectSeedExemptFiles(dataRoot);
  const allFiles = walkFiles(dataRoot);
  for (const path of allFiles) {
    const name = basename(path);
    const ext = extname(path).toLowerCase();
    // .gitkeep is a conventional git placeholder for otherwise-empty
    // directories; allowed by name rather than widening the extension list.
    const allowed = SAMPLE_PATH.test(path) ? SAMPLE_EXTENSIONS : PAGE_PATH.test(path) ? PAGE_EXTENSIONS : ALLOWED_EXTENSIONS;
    if (name !== '.gitkeep' && !allowed.has(ext)) {
      c.error(path, '', 'ext-not-allowed', `extension "${ext || name}" is not in ${[...allowed].map((value) => value.slice(1)).join('/')}`);
      continue;
    }
    const buf = readFileSync(path);
    if (name !== 'index.json' && name !== FILE_INDEX_FILENAME && buf.length > ONE_MB) {
      c.error(path, '', 'file-too-large', `${buf.length} bytes exceeds the 1 MB cap`);
    }
    if (ext === '.webp') {
      const isWebp =
        buf.length >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP';
      if (!isWebp) c.error(path, '', 'invalid-webp', 'missing RIFF/WEBP header');
      continue;
    }
    if (ext === '.wav' || ext === '.webm') {
      const valid = ext === '.wav'
        ? buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE'
        : buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      if (!valid) c.error(path, '', 'invalid-media', 'missing WAV or WebM container header');
      continue;
    }
    if (buf.includes(0)) {
      c.error(path, '', 'binary-file', 'contains NUL bytes');
      continue;
    }
    try {
      utf8Strict.decode(buf);
    } catch {
      c.error(path, '', 'not-utf8', 'not valid UTF-8');
      continue;
    }
    if (ext === '.json' && !seedExempt.has(path)) {
      const parsed = readJson(path);
      if (!parsed.ok) c.error(path, '', 'json-parse-failed', parsed.error);
    }
  }

  // ── Layer 2 setup: ajv, one compilation per schema ─────────────────
  const ajv = new Ajv2020.default({ strict: false, allErrors: true });
  addFormats.default(ajv);
  // Registry-authored HTTP MCP URLs may contain runtime-substituted
  // variables such as https://{host}/mcp or ?key={api_key}. Validate the
  // expanded shape as a URI while still rejecting malformed templates and
  // ordinary invalid URLs. The runtime intentionally accepts these strings.
  const strictUriFormat = ajv.formats.uri;
  ajv.formats.uri = (value) => {
    if (strictUriFormat(value)) return true;
    const expanded = value.replace(URI_TEMPLATE_VARIABLE, 'template-value');
    return expanded !== value && !/[{}]/.test(expanded) && strictUriFormat(expanded);
  };
  const validators = new Map();
  const validatorFor = (schemaName) => {
    let v = validators.get(schemaName);
    if (!v) {
      v = ajv.compile(loadSchema(schemaName));
      validators.set(schemaName, v);
    }
    return v;
  };
  // On a failed oneOf, ajv reports every branch's complaints. Surface
  // format-keyword errors first (formats are the only place the exported
  // schema is stricter than the runtime parse, so they are usually the
  // real cause), then the deepest instancePath (the branch the payload
  // was actually trying to be).
  const ajvErrors = (validate) =>
    [...(validate.errors ?? [])]
      .sort(
        (a, b) =>
          (b.keyword === 'format') - (a.keyword === 'format') ||
          b.instancePath.length - a.instancePath.length,
      )
      .slice(0, 3)
      .map((e) => `${e.instancePath || '/'} ${e.message}`)
      .join('; ');

  /**
   * Validate a payload against an exported schema. When ajv rejects but
   * the runtime-equivalent parse (lib/jsonshape.mjs, which mirrors what
   * gezel's Zod actually enforces) accepts, the schema is being stricter
   * than the runtime - that is a WARN per the triage rule, not an ERROR.
   */
  const checkSchema = (path, schemaName, payload, pointerPrefix = '') => {
    const validate = validatorFor(schemaName);
    if (validate(payload)) return true;
    const detail = ajvErrors(validate);
    if (zodParse(loadSchema(schemaName), payload).ok) {
      c.warn(path, pointerPrefix, 'schema-stricter-than-runtime', `${schemaName}: ${detail}`);
      return true;
    }
    c.error(path, pointerPrefix, 'schema', `${schemaName}: ${detail}`);
    return false;
  };

  // Toolset ids for craftbook toolset-need resolution (WARN-level).
  const knownToolsetIds = new Set();
  for (const root of [dataRoot, join(dataRoot, 'community')]) {
    for (const item of listItems(root, 'toolset')) knownToolsetIds.add(item.id);
  }

  // Deep scan for field-shape sanity that applies wherever the field
  // occurs (sha256 pins, HF download URLs, size fields).
  const deepScan = (path, value, pointer = '') => {
    if (Array.isArray(value)) {
      value.forEach((v, i) => deepScan(path, v, `${pointer}/${i}`));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, v] of Object.entries(value)) {
      const p = `${pointer}/${key}`;
      if (key === 'sha256' && (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v))) {
        c.error(path, p, 'bad-sha256', 'sha256 must be 64 lowercase hex chars');
      } else if (key === 'downloadUrl' && (typeof v !== 'string' || !v.startsWith(HF_URL_PREFIX))) {
        c.error(path, p, 'non-hf-download-url', `download URLs must start with ${HF_URL_PREFIX}`);
      } else if (key === 'revision' && typeof v === 'string' && !/^[0-9a-f]{40}$/.test(v)) {
        c.warn(path, p, 'unpinned-revision', 'prefer a full 40-char commit SHA (branches/tags can drift the sha256 pins)');
      } else if (
        (key === 'approxSizeBytes' || key === 'residentBytes' || key === 'cacheExpertsBytes') &&
        typeof v === 'number' &&
        (v < 1e6 || v > 1e13)
      ) {
        c.warn(path, p, 'size-out-of-range', `${v} outside the plausible [1e6, 1e13] byte range`);
      } else if (key === 'sizeBytes' && typeof v === 'number' && (v < 1 || v > 1e13)) {
        c.warn(path, p, 'size-out-of-range', `${v} outside the plausible [1, 1e13] byte range`);
      }
      deepScan(path, v, p);
    }
  };

  // ── Layers 2-5 per catalog tier / kind / item ──────────────────────
  const tiers = [
    { root: dataRoot, community: false },
    { root: join(dataRoot, 'community'), community: true },
  ];
  for (const tier of tiers) {
    if (!existsSync(tier.root)) continue;
    for (const [kind, kindDir] of presentKinds(tier.root)) {
      const kindRoot = join(tier.root, kindDir);

      // Layout: kind root carries only the two indexes + 2-char shard dirs;
      // shard dirs carry only item dirs.
      for (const entry of readdirSync(kindRoot, { withFileTypes: true })) {
        if (isOsJunk(entry.name)) continue;
        if (entry.isDirectory()) {
          // A shard is the first two chars of an item id; the id grammar
          // ([a-z0-9][a-z0-9.\-:]...) allows ".", "-", ":" from the
          // second char on, so shards like "a-" are legitimate.
          if (!/^[a-z0-9][a-z0-9.:-]$/.test(entry.name)) {
            c.error(join(kindRoot, entry.name), '', 'bad-shard-dir', 'shard dirs are the first 2 chars of an item id');
          } else {
            for (const inner of readdirSync(join(kindRoot, entry.name), { withFileTypes: true })) {
              if (isOsJunk(inner.name)) continue;
              if (!inner.isDirectory()) {
                c.error(join(kindRoot, entry.name, inner.name), '', 'stray-file', 'shard level allows only item directories');
              }
            }
          }
        } else if (entry.name !== 'index.json' && entry.name !== FILE_INDEX_FILENAME) {
          c.error(
            join(kindRoot, entry.name),
            '',
            'stray-file',
            `kind level allows only index.json and ${FILE_INDEX_FILENAME} beside shard dirs`,
          );
        }
      }

      // The generated index for this kind, when a build has produced it.
      const indexPath = join(kindRoot, 'index.json');
      if (existsSync(indexPath)) {
        const idx = readJson(indexPath);
        if (idx.ok) {
          if (checkSchema(indexPath, 'catalog-index', idx.value)) {
            if (idx.value.kind !== kind) {
              c.error(indexPath, '/kind', 'index-kind-mismatch', `index kind "${idx.value.kind}" != directory kind "${kind}"`);
            }
            if (idx.value.count !== idx.value.entries.length) {
              c.error(indexPath, '/count', 'index-count-mismatch', `count ${idx.value.count} != ${idx.value.entries.length} entries`);
            }
          }
        }
      }

      // The file-bundle index is item files verbatim, so it has no schema
      // to check; its envelope is all there is to get wrong.
      const fileIndexPath = join(kindRoot, FILE_INDEX_FILENAME);
      if (existsSync(fileIndexPath)) {
        const idx = readJson(fileIndexPath);
        if (idx.ok) {
          const items = Array.isArray(idx.value?.items) ? idx.value.items : null;
          if (idx.value?.kind !== kind) {
            c.error(fileIndexPath, '/kind', 'index-kind-mismatch', `index kind "${idx.value?.kind}" != directory kind "${kind}"`);
          }
          if (!items || idx.value.count !== items.length) {
            c.error(fileIndexPath, '/count', 'index-count-mismatch', `count ${idx.value?.count} != ${items?.length ?? 'no'} items`);
          }
        }
      }

      for (const item of listItems(tier.root, kind)) {
        const manifestPath = join(item.itemDir, 'manifest.json');
        const parsed = readJson(manifestPath);
        if (!parsed.ok) {
          c.error(manifestPath, '', 'missing-identity', 'item directory has no parseable manifest.json');
          continue;
        }
        const identity = parsed.value;
        checkSchema(manifestPath, `${kind}-identity`, identity);
        deepScan(manifestPath, identity);

        // Layout invariants.
        if (identity.id !== item.id) {
          c.error(manifestPath, '/id', 'id-dir-mismatch', `manifest id "${identity.id}" != directory name "${item.id}"`);
        }
        if (item.shard !== item.id.slice(0, 2).toLowerCase()) {
          c.error(manifestPath, '', 'bad-shard', `item lives in shard "${item.shard}" but id starts with "${item.id.slice(0, 2).toLowerCase()}"`);
        }
        if (identity.kind !== kind) {
          c.error(manifestPath, '/kind', 'kind-dir-mismatch', `manifest kind "${identity.kind}" != directory kind "${kind}"`);
        }
        if (typeof identity.logo === 'string' && !/^https?:\/\//.test(identity.logo)) {
          if (!existsSync(join(item.itemDir, identity.logo))) {
            c.error(manifestPath, '/logo', 'missing-referenced-file', `logo "${identity.logo}" not found in item directory`);
          }
        }

        // Community license + content policy.
        if (tier.community) {
          const license = identity.license;
          if (typeof license !== 'string' || !PERMISSIVE_LICENSES.has(license)) {
            c.error(manifestPath, '/license', 'community-license', `"${license}" is not in the permissive allowlist (${[...PERMISSIVE_LICENSES].join(', ')})`);
          }
          if (kind === 'toolset') {
            const violation = communityPolicyViolation(loadCommunityToolset(item.itemDir));
            if (violation) {
              c.error(manifestPath, '', 'community-policy', `${violation.rule}: ${violation.detail} (npm run prune-community removes it; rules in tools/lib/community-policy.mjs)`);
            }
          }
        }

        // Version folders.
        const versionsDir = join(item.itemDir, 'versions');
        const onDiskVersions = [];
        if (existsSync(versionsDir)) {
          for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
            if (isOsJunk(entry.name)) continue;
            if (!entry.isDirectory()) {
              c.error(join(versionsDir, entry.name), '', 'stray-version-entry', 'versions/ allows only semver-named directories');
              continue;
            }
            if (!isSemver(entry.name)) {
              c.error(join(versionsDir, entry.name), '', 'bad-version-dir', 'version directory name is not a semver');
              continue;
            }
            onDiskVersions.push(entry.name);
            checkVersionDir(
              item,
              kind,
              entry.name,
              join(versionsDir, entry.name),
              (identity.yankedVersions ?? []).includes(entry.name),
            );
          }
        }

        if (kind === 'image-model' || kind === 'image-lora' || kind === 'video-model') {
          checkWeightTensors(kind, item.itemDir, onDiskVersions, identity.yankedVersions ?? []);
        }
        if (kind === 'video-model') {
          checkVideoModelEngine(manifestPath, identity, item.itemDir, onDiskVersions, identity.yankedVersions ?? []);
        }
        if (kind === 'image-lora') checkImageLora(manifestPath, identity, tier.root);
        if (kind === 'knowledge-catalog') checkKnowledgeKeywords(item, onDiskVersions);
        if (kind === 'page-library') checkPageLibraryIdentity(manifestPath, identity);

        // yankedVersions must reference on-disk versions; minSupported
        // must not exceed the highest on-disk version.
        const onDisk = new Set(onDiskVersions);
        for (const y of identity.yankedVersions ?? []) {
          if (!onDisk.has(y)) {
            c.error(manifestPath, '/yankedVersions', 'yanked-unknown-version', `yanked "${y}" has no on-disk version folder`);
          }
        }
        if (typeof identity.minSupportedVersion === 'string' && onDiskVersions.length > 0) {
          const max = onDiskVersions.reduce((a, b) => (safeCompare(a, b) >= 0 ? a : b));
          if (isSemver(identity.minSupportedVersion) && safeCompare(identity.minSupportedVersion, max) > 0) {
            c.error(manifestPath, '/minSupportedVersion', 'min-supported-above-max', `minSupportedVersion ${identity.minSupportedVersion} exceeds highest on-disk version ${max}`);
          }
        }

        // Mirror the runtime's item-resolution outcome: an item that
        // yields no eligible version is silently fine when tombstoned
        // (all versions yanked), a warning otherwise.
        const runtimeIdentity = loadIdentity(item.itemDir, kind, item.id);
        if (runtimeIdentity) {
          const folders = discoverVersionFolders(item.itemDir, kind);
          const yanked = new Set(runtimeIdentity.yankedVersions);
          const eligible = folders.filter((f) => {
            if (yanked.has(f.version)) return false;
            if (runtimeIdentity.minSupportedVersion && safeCompare(f.version, runtimeIdentity.minSupportedVersion) < 0) return false;
            return true;
          });
          const tombstoned = folders.length > 0 && folders.every((f) => yanked.has(f.version));
          if (eligible.length === 0 && !tombstoned) {
            c.warn(manifestPath, '', 'no-eligible-versions', 'no version folder passes the payload/yank/min-supported filters; the item is invisible to consumers');
          }
        }
      }
    }
  }

  /**
   * The newest version of an image or video model pins `tensors` on every
   * safetensors weight file: gezel prices the model's memory from them before
   * downloading it, and without them can only warn, never hide a model the
   * machine cannot run. Older versions predate the field and are immutable.
   */
  /**
   * A knowledge catalog's optional keywords.json (written by
   * tools/build-knowledge-keywords.mjs): its shape, that it names its own
   * catalog and a real release, and that every case-sensitive phrase is
   * one the file actually matches.
   */
  function checkKnowledgeKeywords(item, versions) {
    const path = join(item.itemDir, 'keywords.json');
    if (!existsSync(path)) return;
    const parsed = readJson(path);
    if (!parsed.ok) return;
    const keywords = parsed.value;
    if (!checkSchema(path, 'knowledge-catalog-keywords', keywords)) return;
    if (keywords.catalogId !== item.id) {
      c.error(path, '/catalogId', 'keywords-catalog-mismatch', `catalogId "${keywords.catalogId}" != directory name "${item.id}"`);
    }
    if (keywords.sourceVersion !== undefined && !versions.includes(keywords.sourceVersion)) {
      c.error(path, '/sourceVersion', 'keywords-unknown-version', `sourceVersion "${keywords.sourceVersion}" has no on-disk version folder`);
    }
    const phrases = new Set(keywords.terms ?? []);
    for (const line of keywords.articles ?? []) for (const phrase of line.split(' | ')) phrases.add(phrase);
    for (const [i, phrase] of (keywords.matchCase ?? []).entries()) {
      if (!phrases.has(phrase)) {
        c.error(path, `/matchCase/${i}`, 'keywords-unused-match-case', `"${phrase}" is not among the file's terms or article phrases`);
      }
    }
  }

  function checkWeightTensors(kind, itemDir, versions, yankedVersions) {
    const live = versions.filter((v) => !yankedVersions.includes(v));
    if (live.length === 0) return;
    const newest = live.reduce((a, b) => (safeCompare(a, b) >= 0 ? a : b));
    const manifestPath = join(itemDir, 'versions', newest, 'manifest.json');
    const parsed = readJson(manifestPath);
    if (!parsed.ok) return;
    for (const file of safetensorsWeightFiles(kind, parsed.value)) {
      if (!file.holder.tensors) {
        c.error(
          manifestPath,
          file.pointer,
          'missing-weight-tensors',
          'safetensors weight file has no `tensors` facts - run `npm run pin-weight-tensors -- <this manifest>`',
        );
      }
    }
  }

  /**
   * A video model's engine and the fields that only make sense with it. An
   * `sd-cpp` entry must carry a `minGezelVersion`: a build that predates the
   * engine drops the field as not understood and would hand GGUF files to the
   * diffusers server. Its newest version names the sd-server slot of every
   * file, with the slots its family cannot render without.
   */
  function checkVideoModelEngine(manifestPath, identity, itemDir, versions, yankedVersions) {
    const sdCpp = identity.engine === 'sd-cpp';
    if (sdCpp) {
      if (typeof identity.minGezelVersion !== 'string') {
        c.error(manifestPath, '/minGezelVersion', 'video-sd-cpp-floor', 'an sd-cpp video model must set minGezelVersion; older builds would run it on diffusers');
      }
      if (identity.load !== undefined) {
        c.error(manifestPath, '/load', 'video-load-diffusers-only', '`load` configures the diffusers server; an sd-cpp entry renders through sdCpp');
      }
      if (identity.family === 'ltx') {
        c.error(manifestPath, '/family', 'video-sd-cpp-family', 'sd.cpp does not render LTX-Video 0.9.x');
      }
      if (identity.architecture === undefined) {
        c.error(manifestPath, '/architecture', 'video-missing-architecture', 'an sd-cpp video model must name its architecture; gezel sizes and prices it from that');
      }
    } else {
      for (const field of ['sdCpp', 'promptFormat']) {
        if (identity[field] !== undefined) {
          c.error(manifestPath, `/${field}`, 'video-sd-cpp-only', `\`${field}\` only applies to engine "sd-cpp"`);
        }
      }
      if (identity.family === 'lingbot') {
        c.error(manifestPath, '/family', 'video-sd-cpp-family', 'LingBot-Video renders only on engine "sd-cpp"');
      }
      if (identity.architecture === undefined) {
        c.warn(manifestPath, '/architecture', 'video-missing-architecture', 'no architecture: gezel falls back to its family default when sizing and pricing it');
      }
    }
    if (identity.imageToVideoOnly === true && identity.supportsImageToVideo !== true) {
      c.error(manifestPath, '/imageToVideoOnly', 'video-i2v-only-needs-i2v', 'imageToVideoOnly implies supportsImageToVideo: true');
    }
    if (!sdCpp) return;

    const live = versions.filter((v) => !yankedVersions.includes(v));
    if (live.length === 0) return;
    const newest = live.reduce((a, b) => (safeCompare(a, b) >= 0 ? a : b));
    const versionPath = join(itemDir, 'versions', newest, 'manifest.json');
    const parsed = readJson(versionPath);
    if (!parsed.ok) return;
    const files = Array.isArray(parsed.value.source?.files) ? parsed.value.source.files : [];
    const roles = new Map();
    const names = new Set();
    for (const [i, file] of files.entries()) {
      const pointer = `/source/files/${i}`;
      if (typeof file.role !== 'string') {
        c.error(versionPath, `${pointer}/role`, 'video-sd-cpp-role', 'every file of an sd-cpp video model names its sd-server slot');
      } else if (roles.has(file.role)) {
        c.error(versionPath, `${pointer}/role`, 'video-sd-cpp-duplicate-role', `role "${file.role}" is already filled by ${roles.get(file.role)}`);
      } else {
        roles.set(file.role, file.name);
      }
      if (names.has(file.name)) {
        c.error(versionPath, `${pointer}/name`, 'video-sd-cpp-duplicate-name', `"${file.name}" is listed twice; files share one folder on disk`);
      }
      names.add(file.name);
      if (!/\.(gguf|safetensors)$/i.test(file.name ?? '')) {
        c.error(versionPath, `${pointer}/name`, 'video-sd-cpp-format', 'sd-cpp video files are GGUF or safetensors weights');
      }
    }
    if (!roles.has('diffusion_model')) {
      c.error(versionPath, '/source/files', 'video-sd-cpp-role', 'an sd-cpp video model needs a diffusion_model file');
    }
    const decoder = roles.has('vae') || roles.has('tae');
    const required = {
      wan: ['t5xxl'],
      lingbot: ['llm'],
      ltx2: ['llm', 'embeddings_connectors'],
    }[identity.family] ?? [];
    for (const role of required) {
      if (!roles.has(role)) {
        c.error(versionPath, '/source/files', 'video-sd-cpp-role', `family "${identity.family}" needs a ${role} file`);
      }
    }
    if (!decoder) {
      c.error(versionPath, '/source/files', 'video-sd-cpp-role', 'an sd-cpp video model needs a vae or tae file to decode frames');
    }
    // sd.cpp master-1050's tiny video decoder does not reorder a LingBot
    // latent before decoding (TAEHV::decode lists only wan, hunyuan, ltx and
    // minimax), so a LingBot render with a tae crashes after sampling. Gezel
    // loads the tae alone on Metal, so the entry must not ship one.
    if (identity.family === 'lingbot' && roles.has('tae')) {
      c.error(versionPath, '/source/files', 'video-sd-cpp-role', 'a LingBot model cannot use a tae: sd.cpp crashes decoding it; ship the vae');
    }
    if (identity.family === 'lingbot' && !roles.has('vae')) {
      c.error(versionPath, '/source/files', 'video-sd-cpp-role', 'a LingBot model needs the Wan 2.1 vae');
    }
  }

  /** Per-version-directory checks (schema, payload/folder agreement, kind rules). */
  /**
   * An image LoRA names the image models it was checked on, never shares an
   * id with one (the app keys downloads by id), and stays inside the content
   * policy in AGENTS.md: styles and speed only, nothing explicit, nothing
   * that copies a real person.
   */
  function checkPageLibraryIdentity(manifestPath, identity) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(identity.id)) {
      c.error(manifestPath, '/id', 'page-library-id', 'a page library id is lowercase letters, digits, . _ - (it is a path segment pages load from)');
    }
  }

  function checkPageLibraryVersion(manifestPath, version) {
    const lines = Array.isArray(version.lines) ? version.lines : [];
    const versions = new Set();
    const defaults = { module: 0, classic: 0, style: 0 };
    for (const [i, line] of lines.entries()) {
      const at = `/lines/${i}`;
      if (versions.has(line.version)) {
        c.error(manifestPath, `${at}/version`, 'page-library-duplicate-line', `two lines are ${line.version}; a page's address names one`);
      }
      versions.add(line.version);
      if (line.source?.version !== line.version) {
        c.error(manifestPath, `${at}/source/version`, 'page-library-source-version', 'the line is served under its version, so it must be the package version it installs');
      }
      if (!PAGE_LIBRARY_LICENSES.has(line.license)) {
        c.error(manifestPath, `${at}/license`, 'page-library-license', `"${line.license}" is not a permissive license this catalog accepts for page libraries`);
      }
      if (!line.notice) {
        c.error(manifestPath, `${at}/notice`, 'page-library-notice', 'name the license file inside the package; it is copied with every exported page');
      }
      if (!line.module && !line.classic && !line.style) {
        c.error(manifestPath, at, 'page-library-no-form', 'a line needs a module, classic or style form');
      }
      for (const form of ['module', 'classic', 'style']) {
        if (line[form]?.default) defaults[form] += 1;
        for (const [request, path] of Object.entries(line[form]?.entries ?? {})) {
          if (request.endsWith('/') !== String(path).endsWith('/')) {
            c.error(manifestPath, `${at}/${form}/entries`, 'page-library-folder-entry', `"${request}" and "${path}" must both name folders or both name files`);
          }
          // A folder entry may be taken in part: three's `examples/jsm/` leaves out the wasm decoders.
          const included = (line.include ?? []).some((entry) =>
            entry.endsWith('/') ? String(path).startsWith(entry) || entry.startsWith(String(path)) : entry === path || (String(path).endsWith('/') && entry.startsWith(String(path))),
          );
          if (!included) {
            c.error(manifestPath, `${at}/${form}/entries`, 'page-library-entry-not-included', `"${path}" is not in include, so it would never be installed`);
          }
        }
      }
    }
    for (const [i, line] of lines.entries()) {
      for (const [request, spec] of Object.entries(line.globals ?? {})) {
        const included = (line.include ?? []).some((entry) => (entry.endsWith('/') ? String(spec.file).startsWith(entry) : entry === spec.file));
        if (!included) {
          c.error(manifestPath, `/lines/${i}/globals/${request}`, 'page-library-global-not-included', `"${spec.file}" is not in include, so the module written over it would load nothing`);
        }
        if (!line.module) {
          c.error(manifestPath, `/lines/${i}/globals`, 'page-library-global-no-module', 'a line with globals needs a module form, which they answer');
        }
      }
      // A CommonJS file runs inside a module the shelf writes; its requires
      // must be answerable on the page.
      const answered = new Set([...(line.packages ?? []), ...Object.keys(line.requires ?? {})]);
      for (const [request, spec] of Object.entries(line.commonjs ?? {})) {
        const where = `/lines/${i}/commonjs/${request}`;
        const included = (line.include ?? []).some((entry) => (entry.endsWith('/') ? String(spec.file).startsWith(entry) : entry === spec.file));
        if (!included) {
          c.error(manifestPath, where, 'page-library-commonjs-not-included', `"${spec.file}" is not in include, so the module written around it would load nothing`);
        }
        if (line.globals?.[request]) {
          c.error(manifestPath, where, 'page-library-commonjs-duplicate', `"${request}" is also a global module; a request is written one way`);
        }
        if (!line.module) {
          c.error(manifestPath, `/lines/${i}/commonjs`, 'page-library-commonjs-no-module', 'a line with commonjs needs a module form, which they answer');
        }
        for (const name of spec.imports ?? []) {
          const pkg = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0];
          if (!answered.has(pkg)) {
            c.error(manifestPath, `${where}/imports`, 'page-library-commonjs-import', `"${name}" is neither this line's package nor in its requires`);
          }
        }
      }
    }
    for (const [form, count] of Object.entries(defaults)) {
      if (count > 1) {
        c.error(manifestPath, '/lines', 'page-library-default', `${count} lines are the ${form} default; at most one may be`);
      }
    }
  }

  function checkImageLora(manifestPath, identity, tierRoot) {
    const imageModelIds = new Set(listItems(tierRoot, 'image-model').map((m) => m.id));
    for (const [i, base] of (identity.baseModels ?? []).entries()) {
      if (!imageModelIds.has(base)) {
        c.error(manifestPath, `/baseModels/${i}`, 'image-lora-unknown-base', `"${base}" is not an image-model in this catalog`);
      }
    }
    if (imageModelIds.has(identity.id)) {
      c.error(manifestPath, '/id', 'image-lora-id-collision', `"${identity.id}" is also an image-model id; LoRA ids must differ`);
    }
    if (identity.purpose === 'speed' && !Number.isInteger(identity.render?.steps)) {
      c.error(manifestPath, '/render/steps', 'image-lora-speed-steps', 'a speed LoRA must state the steps it renders in');
    }
    if (typeof identity.license !== 'string' || identity.license.trim() === '') {
      c.error(manifestPath, '/license', 'image-lora-license', 'an image LoRA must name its license');
    }
    const text = [identity.id, identity.name, identity.description, ...(identity.tags ?? [])].join(' ');
    const denied = IMAGE_LORA_DENYLIST.find((re) => re.test(text));
    if (denied) {
      c.error(manifestPath, '', 'image-lora-content-policy', `matches ${denied}; only family-safe style and speed LoRAs belong in the catalog (AGENTS.md)`);
    }
  }

  function checkVersionDir(item, kind, versionName, versionDir, yanked) {
    const isCraftbook = kind === 'craftbook-template';
    const docPath = join(versionDir, 'craftbook.json');
    const manifestPath = join(versionDir, 'manifest.json');

    if (isCraftbook && existsSync(docPath)) {
      const parsed = readJson(docPath);
      if (!parsed.ok) return; // hygiene already reported the parse failure
      const doc = parsed.value;
      checkSchema(docPath, 'craftbook-doc', doc);
      deepScan(docPath, doc);
      if (doc.version !== versionName) {
        c.error(docPath, '/version', 'version-folder-mismatch', `payload version "${doc.version}" != folder "${versionName}"`);
      }
      if (typeof doc.releasedAt !== 'string') {
        c.error(docPath, '/releasedAt', 'missing-releasedAt', 'catalog craftbooks must carry releasedAt (the runtime skips the version without it)');
      }
      checkCraftbookDoc(docPath, doc, yanked);

      const testPath = join(versionDir, 'test.json');
      if (existsSync(testPath)) {
        const test = readJson(testPath);
        if (test.ok) {
          // Deliberately WARN-only: the runtime reads test.json through
          // parseCraftbookTestSpec in TOLERANT mode (a spec written by a
          // newer author must still load), so exported-schema strictness
          // here must not gate CI.
          const validate = validatorFor('craftbook-test');
          if (!validate(test.value)) {
            c.warn(testPath, '', 'test-spec-schema', `craftbook-test: ${ajvErrors(validate)} (runtime parses test.json tolerantly - schema findings are advisory)`);
          }
        }
      }
      return;
    }

    if (isCraftbook) {
      // Legacy layout (manifest.json + about.md). None exist in the
      // committed tree; validate it anyway for completeness.
      if (!existsSync(manifestPath)) {
        c.error(versionDir, '', 'missing-version-payload', 'craftbook version has neither craftbook.json nor manifest.json');
        return;
      }
      const parsed = readJson(manifestPath);
      if (!parsed.ok) return;
      checkSchema(manifestPath, 'craftbook-template-version', parsed.value);
      deepScan(manifestPath, parsed.value);
      if (parsed.value.version !== versionName) {
        c.error(manifestPath, '/version', 'version-folder-mismatch', `payload version "${parsed.value.version}" != folder "${versionName}"`);
      }
      return;
    }

    if (!existsSync(manifestPath)) {
      c.error(versionDir, '', 'missing-version-payload', 'version folder has no manifest.json');
      return;
    }
    const parsed = readJson(manifestPath);
    if (!parsed.ok) return;
    const version = parsed.value;
    checkSchema(manifestPath, `${kind}-version`, version);
    deepScan(manifestPath, version);
    if (version.version !== versionName) {
      c.error(manifestPath, '/version', 'version-folder-mismatch', `payload version "${version.version}" != folder "${versionName}"`);
    }
    if (typeof version.releasedAt !== 'string') {
      c.error(manifestPath, '/releasedAt', 'missing-releasedAt', 'version payload must carry releasedAt');
    }

    if (kind === 'chat-model' && !version.ollama && !version.llamaCpp && !version.mlx && !version.ds4) {
      c.error(manifestPath, '', 'chat-model-no-engine-source', 'no ollama / llamaCpp / mlx / ds4 source - the runtime skips the item');
    }
    if (kind === 'page-library') checkPageLibraryVersion(manifestPath, version);
    if (kind === 'knowledge-catalog') {
      const hf = version.huggingface ?? {};
      if (!/^[0-9a-f]{40}$/.test(String(hf.revision ?? ''))) {
        c.error(manifestPath, '/huggingface/revision', 'knowledge-catalog-revision', 'huggingface.revision must be a 40-hex commit sha - the pin is the trust root');
      }
      if (typeof hf.path !== 'string' || hf.path.startsWith('/') || hf.path.split('/').some((seg) => seg === '' || seg === '..')) {
        c.error(manifestPath, '/huggingface/path', 'knowledge-catalog-path', 'huggingface.path must be a relative path inside the dataset repo');
      }
      if (!/^[0-9a-f]{64}$/.test(String(version.sha256 ?? ''))) {
        c.error(manifestPath, '/sha256', 'knowledge-catalog-sha256', 'sha256 must be 64 lowercase hex characters');
      }
      if (!(Number.isInteger(version.archiveBytes) && version.archiveBytes >= 65536)) {
        c.error(manifestPath, '/archiveBytes', 'knowledge-catalog-archive-bytes', 'archiveBytes must be an integer of at least 65536 - a real .gezk is never smaller');
      }
      if (typeof version.formatVersion !== 'string') {
        c.error(manifestPath, '/formatVersion', 'knowledge-catalog-format-version', 'formatVersion (the gezk format the archive was built for) is required');
      }
    }
    if (kind === 'video-model' && !(Array.isArray(version.source?.files) && version.source.files.length > 0)) {
      c.error(manifestPath, '/source/files', 'video-model-no-source-files', 'empty source.files - the runtime skips the item');
    }
    if (kind === 'gezel-template' && typeof version.about === 'string' && version.about.length > 0) {
      if (!existsSync(join(versionDir, version.about))) {
        c.error(manifestPath, '/about', 'missing-referenced-file', `about file "${version.about}" not found in version folder`);
      }
    }
    if (kind === 'project-type') {
      const refs = [
        ['/aboutTemplate', version.aboutTemplate],
        ['/missionTemplate', version.missionTemplate],
        ...(version.workspaceSeed ?? []).map((f, i) => [`/workspaceSeed/${i}`, f]),
        ...(version.artifactsSeed ?? []).map((f, i) => [`/artifactsSeed/${i}`, f]),
      ];
      for (const [pointer, ref] of refs) {
        if (typeof ref === 'string' && !existsSync(join(versionDir, ref))) {
          c.error(manifestPath, pointer, 'missing-referenced-file', `"${ref}" not found in version folder`);
        }
      }
      if (typeof version.pages?.entry === 'string' && !existsSync(join(versionDir, 'pages', version.pages.entry))) {
        c.error(manifestPath, '/pages/entry', 'missing-referenced-file', `pages/${version.pages.entry} not found in version folder`);
      }
      if (!yanked) checkProjectTypeTurns(manifestPath, version);
    }
  }

  /**
   * Port of gezel core's `projectTypeTurnProblems`: turn declarations must
   * name tools the model calls. The runtime drops a page tool's `turn`
   * without a word, and gezel's catalog contract test rejects the release
   * at pin time — flashcards 1.2.2 shipped in 0.3.3 that way.
   */
  function checkProjectTypeTurns(manifestPath, version) {
    const tools = Array.isArray(version.tools) ? version.tools : [];
    const pageTools = new Set(version.pages?.tools ?? []);
    const byName = new Map(tools.map((tool) => [tool?.name, tool]));
    const problem = (i, detail) => c.error(manifestPath, `/tools/${i}`, 'project-type-turn', detail);
    tools.forEach((tool, i) => {
      if (!tool || typeof tool !== 'object') return;
      if ((tool.turn || tool.state) && pageTools.has(tool.name)) {
        problem(i, `${tool.name} is a page tool; turn and state apply to tools the model calls`);
      }
      const turn = tool.reaction?.turn;
      if (turn) {
        const target = byName.get(turn.tool);
        if (!target) problem(i, `${tool.name}: reaction.turn names ${turn.tool}, which is not a tool of this type`);
        else if (pageTools.has(turn.tool)) problem(i, `${tool.name}: reaction.turn names ${turn.tool}, a page tool the model never sees`);
        else if (!target.turn) problem(i, `${tool.name}: reaction.turn names ${turn.tool}, which does not declare turn`);
      }
      if (tool.answer) {
        if (!tool.state) problem(i, `${tool.name}: answer applies only to the state tool`);
        const target = byName.get(tool.answer.tool);
        if (!target || pageTools.has(tool.answer.tool) || !target.turn) {
          problem(i, `${tool.name}: answer names ${tool.answer.tool}, which is not a model tool that declares turn`);
        }
      }
    });
    if (tools.filter((tool) => tool?.state).length > 1) {
      c.error(manifestPath, '/tools', 'project-type-turn', 'more than one tool declares state; a message is answered from one');
    }
  }

  /** Craftbook graph + fully-resolved invariant + toolset refs. */
  function checkCraftbookDoc(path, doc, yanked) {
    const steps = Array.isArray(doc.steps) ? doc.steps : [];
    const ids = new Set();
    steps.forEach((step, i) => {
      if (!step || typeof step !== 'object') return;
      // Fully-resolved invariant: the gilde tooling deliberately does NOT
      // port gezel's expandStepDeliverables (id minting + deliverable ->
      // gate/advanceWhen sugar). That is only sound while every committed
      // book is already fully resolved, so implicit ids, `deliverable`
      // keys, and an implicit entry step are hard errors here.
      if (typeof step.id !== 'string' || step.id.length === 0) {
        c.error(path, `/steps/${i}`, 'craftbook-not-fully-resolved', 'step has no explicit id (gezel would mint one; gilde requires it authored)');
        return;
      }
      if (Object.hasOwn(step, 'deliverable')) {
        c.error(path, `/steps/${i}`, 'craftbook-not-fully-resolved', `step "${step.id}" uses the deliverable sugar; commit the expanded advanceWhen/gate instead`);
      }
      if (ids.has(step.id)) {
        c.error(path, `/steps/${i}/id`, 'duplicate-step-id', `step id "${step.id}" appears more than once`);
      }
      for (const [inputIndex, input] of (step.consumes ?? []).entries()) {
        if (
          input?.artifact === true &&
          !/`read_artifact(?:`|\()/.test(typeof step.prompt === 'string' ? step.prompt : '')
        ) {
          c.error(
            path,
            `/steps/${i}/consumes/${inputIndex}`,
            'artifact-input-missing-explicit-read',
            `step "${step.id}" consumes artifact "${input.file}" but its prompt does not explicitly call \`read_artifact\``,
          );
        }
      }
      ids.add(step.id);
    });
    for (const [i, step] of (doc.spawn?.steps ?? []).entries()) {
      if (step && typeof step === 'object' && Object.hasOwn(step, 'deliverable')) {
        c.error(path, `/spawn/steps/${i}`, 'craftbook-not-fully-resolved', 'spawn step uses the deliverable sugar');
      }
    }
    if (typeof doc.entryStepId !== 'string' || doc.entryStepId.length === 0) {
      c.error(path, '/entryStepId', 'craftbook-not-fully-resolved', 'entryStepId must be explicit (the runtime would default it to the first step)');
    } else if (!ids.has(doc.entryStepId)) {
      c.error(path, '/entryStepId', 'bad-entry-step', `entryStepId "${doc.entryStepId}" is not a step id`);
    }
    for (const [i, need] of (doc.toolsets ?? []).entries()) {
      const toolsetId = need?.toolsetId;
      // builtin.* toolset groups are synthetic - they ship inside the
      // gezel app binary (BUILTIN_TOOLSETS), never as data/ folders, so
      // they are resolvable at runtime despite having no catalog dir.
      // Yanked releases remain immutable and cannot be installed, so a
      // dependency that disappeared (or was misnamed before the yank)
      // should not keep producing an actionable catalog warning.
      if (
        yanked ||
        typeof toolsetId !== 'string' ||
        toolsetId.startsWith('builtin.') ||
        SYSTEM_TOOLSET_IDS.has(toolsetId)
      ) {
        continue;
      }
      if (!knownToolsetIds.has(toolsetId)) {
        c.warn(path, `/toolsets/${i}/toolsetId`, 'unresolvable-toolset-ref', `"${toolsetId}" is not a bundled or community toolset id`);
      }
    }
  }

  // Latest-release authoring convention: task-internal working material
  // belongs in the artifacts drawer. Historical releases remain immutable,
  // so this policy intentionally checks only the newest eligible version.
  // A source deliverable should use a source-oriented path instead of
  // silently putting notes/reviews/reports/tasks into the project workspace.
  //
  // Paths are checked AFTER resolving the book's own param defaults plus
  // the runtime tokens gezel provides ({{task.dir}} et al.): the standard
  // per-task-folder pattern is a `workPath` param whose default is
  // `{{task.dir}}`, so a `{{workPath}}/scope.md` deliverable must resolve
  // to `tasks/0/scope.md` here or 400+ migrated deliverables silently
  // drop out of the accessory rules. Mirrors gezel's
  // packages/catalog/src/artifact-surface.ts — keep the two in sync.
  const RUNTIME_TEMPLATE_SENTINELS = {
    'task.num': '0',
    'task.ref': 'p/0',
    'task.projectId': 'p',
    'task.dir': 'tasks/0',
  };
  const paramDefaultsOf = (doc) =>
    Object.fromEntries(
      Object.entries(doc?.paramSchema?.properties ?? {})
        .filter(([, v]) => typeof v?.default === 'string')
        .map(([k, v]) => [k, v.default]),
    );
  const resolveTemplatePath = (file, defaults) => {
    if (typeof file !== 'string') return file;
    let out = file;
    for (let pass = 0; pass < 8; pass += 1) {
      const next = out.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (whole, key) =>
        Object.hasOwn(RUNTIME_TEMPLATE_SENTINELS, key)
          ? RUNTIME_TEMPLATE_SENTINELS[key]
          : Object.hasOwn(defaults, key)
            ? defaults[key]
            : whole,
      );
      if (next === out) break;
      out = next;
    }
    return out;
  };
  const isAccessoryArtifactPath = (file, defaults = {}) =>
    typeof file === 'string' &&
    /^(?:notes|reviews|reports|tasks)\//.test(
      resolveTemplatePath(file.replaceAll('\\\\', '/').replace(/^\.\//, ''), defaults),
    );
  // {{task.ref}} is `<projectId>/<num>` — a slash. In a file field it nests
  // a project-named directory inside the drawer; the per-task token is
  // {{task.dir}}.
  const hasTaskRefToken = (file) =>
    typeof file === 'string' && /\{\{\s*task\.ref\s*\}\}/.test(file);
  const checkAccessoryStep = (path, step, pointer, defaults) => {
    if (!step || typeof step !== 'object') return;
    const checkRef = (ref, refPointer) => {
      if (!ref) return;
      if (hasTaskRefToken(ref.file)) {
        c.error(
          path,
          refPointer,
          'task-ref-in-path',
          `path "${ref.file}" embeds {{task.ref}}, which contains a slash — use {{task.dir}} (or a workPath param defaulting to it) for per-task paths`,
        );
      }
      if (!isAccessoryArtifactPath(ref.file, defaults) || ref.artifact === true) return;
      c.error(
        path,
        refPointer,
        'accessory-file-must-be-artifact',
        `working file "${ref.file}" must set artifact: true (notes/, reviews/, reports/, and tasks/ never use the project workspace)`,
      );
    };

    if (step.advanceWhen) {
      checkRef(step.advanceWhen, `${pointer}/advanceWhen`);
      // The model needs to be told how to land an artifact deliverable —
      // unless it never writes it at all: an onEnter script or the fanout
      // machinery produces the file runtime-side, and DocBlocks-style
      // binary deliverables land through `save_artifact`, not
      // `write_artifact`.
      const producedWithoutModelWrite =
        (Array.isArray(step.onEnter) && step.onEnter.length > 0) || step.spawnFanout === true;
      if (
        isAccessoryArtifactPath(step.advanceWhen.file, defaults) &&
        step.advanceWhen.artifact === true &&
        !producedWithoutModelWrite &&
        !/`write_artifact(?:`|\()|\bsave_artifact\b/.test(
          typeof step.prompt === 'string' ? step.prompt : '',
        )
      ) {
        c.error(
          path,
          `${pointer}/prompt`,
          'accessory-output-missing-explicit-write',
          `step "${step.id}" produces artifact "${step.advanceWhen.file}" but its prompt does not explicitly call \`write_artifact\``,
        );
      }
    }
    for (const [i, input] of (step.consumes ?? []).entries()) {
      checkRef(input, `${pointer}/consumes/${i}`);
    }
    for (const [i, check] of (step.gate?.checks ?? []).entries()) {
      checkRef(check, `${pointer}/gate/checks/${i}`);
      if (check?.kind === 'markdownHeadingsMatch' && hasTaskRefToken(check.outlineFile)) {
        c.error(
          path,
          `${pointer}/gate/checks/${i}/outlineFile`,
          'task-ref-in-path',
          `path "${check.outlineFile}" embeds {{task.ref}}, which contains a slash — use {{task.dir}} for per-task paths`,
        );
      }
      if (
        check?.kind === 'markdownHeadingsMatch' &&
        isAccessoryArtifactPath(check.outlineFile, defaults) &&
        check.outlineArtifact !== true
      ) {
        c.error(
          path,
          `${pointer}/gate/checks/${i}/outlineFile`,
          'accessory-file-must-be-artifact',
          `working outline "${check.outlineFile}" must set outlineArtifact: true`,
        );
      }
    }
  };

  for (const tier of tiers) {
    if (!existsSync(tier.root)) continue;
    for (const item of listItems(tier.root, 'craftbook-template')) {
      const identity = loadIdentity(item.itemDir, 'craftbook-template', item.id);
      if (!identity) continue;
      const yanked = new Set(identity.yankedVersions ?? []);
      const eligible = discoverVersionFolders(item.itemDir, 'craftbook-template').filter(
        ({ version }) =>
          !yanked.has(version) &&
          (!identity.minSupportedVersion || safeCompare(version, identity.minSupportedVersion) >= 0),
      );
      if (eligible.length === 0) continue;
      const latest = eligible.reduce((a, b) => (safeCompare(a.version, b.version) >= 0 ? a : b));
      const path = join(item.itemDir, 'versions', latest.version, 'craftbook.json');
      const parsed = readJson(path);
      if (!parsed.ok) continue;
      for (const problem of outcomeProblems(parsed.value, readJson(join(item.itemDir, 'versions', latest.version, 'test.json')).value)) {
        c.error(path, '/contract', 'craftbook-result', problem);
      }
      const defaults = paramDefaultsOf(parsed.value);
      if (hasTaskRefToken(parsed.value.spawn?.overFile)) {
        c.error(
          path,
          '/spawn/overFile',
          'task-ref-in-path',
          `path "${parsed.value.spawn.overFile}" embeds {{task.ref}}, which contains a slash — use {{task.dir}} for per-task paths`,
        );
      }
      if (
        isAccessoryArtifactPath(parsed.value.spawn?.overFile, defaults) &&
        parsed.value.spawn?.overArtifact !== true
      ) {
        c.error(
          path,
          '/spawn/overFile',
          'accessory-file-must-be-artifact',
          `fanout input "${parsed.value.spawn.overFile}" must set overArtifact: true`,
        );
      }
      for (const [i, step] of (parsed.value.steps ?? []).entries()) {
        checkAccessoryStep(path, step, `/steps/${i}`, defaults);
      }
      for (const [i, step] of (parsed.value.spawn?.steps ?? []).entries()) {
        checkAccessoryStep(path, step, `/spawn/steps/${i}`, defaults);
      }
    }
  }

  // ── Render + exit ──────────────────────────────────────────────────
  render(c.findings, args.mode);
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  const summary = `validate: ${c.errorCount()} error(s), ${c.warnCount()} warning(s) across ${allFiles.length} files in ${elapsed}s`;
  if (args.mode === 'json') console.error(summary);
  else console.log(summary);
  process.exit(c.errorCount() > 0 ? 1 : 0);
}

main();
