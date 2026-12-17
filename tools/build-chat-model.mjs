#!/usr/bin/env node
/**
 * Generate a chat-model identity plus immutable version payload from a
 * Gilde-owned authoring recipe. A model may carry Ollama, llama.cpp, MLX,
 * and/or ds4 sources.
 *
 * Reads a config JSON of editorial fields plus the per-provider
 * source pointers, fetches what it can from the Hugging Face Hub
 * API, and writes
 * `data/chat-models/<prefix>/<id>/manifest.json` and its matching
 * `versions/<version>/manifest.json` in this checkout.
 *
 * Config shape:
 *
 *   {
 *     "id": "qwen3.5-9b",
 *     "name": "Qwen 3.5 (9B)",
 *     "description": "...",
 *     "tags": ["alibaba", "multimodal", "vision", "tools"],
 *     "category": "general",
 *     "maintainer": { "name": "Alibaba", "url": "..." },
 *     "maker": { "name": "Alibaba", "url": "..." }, // optional when different from maintainer
 *     "version": "1.0.0",
 *     "updatedAt": "2026-04-26T00:00:00Z",
 *     "license": "Apache-2.0",
 *     "parameterSize": "9B",
 *     "approxSizeBytes": 6600000000,    // top-level rough estimate for UI display
 *     "supportsTools": true,
 *     "contextWindow": 256000,
 *     "upstream": "https://...",
 *     "versionMinGezelVersion": "1.26228", // optional, gates this version only
 *
 *     "ollama":   { "tag": "qwen3.5:9b" },
 *     "llamaCpp": { "huggingfaceRepo": "...-GGUF", "filename": "...gguf", "quantization": "Q4_K_M",
 *                   "excludeBackends": ["metal"], "excludeReason": "..." }, // exclusion optional
 *     "ds4": {
 *       "huggingfaceRepo": "...", "filename": "...gguf",
 *       "visionEncoder": { "huggingfaceRepo": "...", "filename": "...gguf" },
 *       "mtp": { "exactSampling": true }
 *     },
 *     "mlx":      { "huggingfaceRepo": "mlx-community/...", "subdir": "6bit", "quantization": "6bit",
 *                   "builtInMtp": true, // optional: the build's own shards carry its MTP layer
 *                   "ssdEmbeddings": true } // optional: residentBytes was measured with the
 *                                           // embedding tables served from SSD
 *   }
 *
 * Any provider block may be omitted. The generator:
 *   - copies `ollama` verbatim (just a tag — Ollama owns lifecycle)
 *   - looks up the GGUF in the HF tree to fill in sha256 + size
 *   - walks the MLX repo tree, selects install files, hashes the
 *     non-LFS configs, builds the per-file sha256 list
 *
 * Rebuilds are non-lossy: when a manifest already exists on disk it stays
 * authoritative for the tuning/behaviour fields (`style`, `behaviors`,
 * `tuning`, `evalHints`) that eval runs evolve in place, and for the
 * `revision` pins that `pin-revisions.ts` owns. Only the provider file data
 * (sha256 / size / file lists) is refreshed from HF. Pass `--reseed` to let
 * the config overwrite base + editorial fields on purpose. See
 * `tools/lib/manifest-assembly.mjs`.
 *
 * Usage:
 *   npm run build-chat-model -- \
 *     --config authoring/chat-models/qwen3.5-9b-q4.json [--reseed] [--release]
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyJsonMergePatch, assembleManifest } from './lib/manifest-assembly.mjs';
import { selectMlxFiles } from './lib/mlx-source.mjs';

const HF_HUB_BASE = 'https://huggingface.co';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const GILDE_DATA_DIR = resolve(__dirname, '..', 'data');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') out.config = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--reseed') out.reseed = true;
    else if (a === '--release') out.release = true;
  }
  if (!out.config) {
    console.error(
      'usage: build-chat-model.mjs --config <file> [--dry-run] [--reseed] [--release]',
    );
    process.exit(2);
  }
  return out;
}

async function fetchCommit(repo, rev = 'main') {
  const url = `${HF_HUB_BASE}/api/models/${repo}/revision/${rev}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HF model fetch ${url} failed: ${res.status} ${res.statusText}`);
  }
  const data = await res.json();
  if (typeof data.sha !== 'string' || data.sha.length === 0) {
    throw new Error(`HF model fetch ${url} did not return a commit sha`);
  }
  return data.sha;
}

async function fetchTree(repo, rev = 'main') {
  const out = [];
  async function walk(subpath) {
    const url = `${HF_HUB_BASE}/api/models/${repo}/tree/${rev}${subpath ? `/${subpath}` : ''}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`HF tree fetch ${url} failed: ${res.status} ${res.statusText}`);
    }
    const entries = await res.json();
    for (const e of entries) {
      if (e.type === 'directory') {
        await walk(e.path);
        continue;
      }
      if (e.type !== 'file') continue;
      const lfsOid = e.lfs?.oid;
      const sha256 = lfsOid ?? e.oid ?? '';
      if (!sha256) continue;
      out.push({
        path: e.path,
        sizeBytes: e.size ?? 0,
        sha256,
        lfsBacked: Boolean(lfsOid),
      });
    }
  }
  await walk('');
  return out;
}

async function fetchAndHash(repo, path, rev = 'main') {
  const url = `${HF_HUB_BASE}/${repo}/resolve/${rev}/${path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HF resolve ${url} failed: ${res.status} ${res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { sha256: createHash('sha256').update(buf).digest('hex'), sizeBytes: buf.length };
}

/**
 * Fetch a repo file as text. Used for `chatTemplateFrom`, where the point is
 * to capture the CONTENT of an upstream template rather than a pin to it —
 * the whole reason the field exists is that the quant repos we install from
 * shipped a stale copy of exactly this file.
 */
async function fetchText(repo, path, rev = 'main') {
  const url = `${HF_HUB_BASE}/${repo}/resolve/${rev}/${path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HF resolve ${url} failed: ${res.status} ${res.statusText}`);
  }
  return await res.text();
}

async function buildLlamaCppBlock(cfg, pinCurrent = false, engine = 'llamaCpp') {
  const {
    huggingfaceRepo,
    filename,
    shardsDir,
    shardsPrefix,
    quantization,
    mmprojFilename,
    visionEncoderFilename,
    visionEncoder: visionEncoderConfig,
    draftModelFilename,
    draftModel: draftModelConfig,
    residentBytes,
    excludeBackends,
    excludeReason,
  } = cfg;
  if ((excludeBackends || excludeReason) && engine !== 'llamaCpp') {
    throw new Error(`${engine} config cannot set \`excludeBackends\`; it is a llamaCpp source field`);
  }
  if (excludeReason && !excludeBackends?.length) {
    throw new Error(`${engine} config sets \`excludeReason\` without \`excludeBackends\``);
  }
  const backendExclusion = excludeBackends?.length
    ? { excludeBackends, ...(excludeReason ? { excludeReason } : {}) }
    : {};
  const shardForms = [shardsDir, shardsPrefix].filter(Boolean).length;
  if (!filename && shardForms === 0) {
    throw new Error(
      `${engine} config must set one of \`filename\`, \`shardsDir\`, or \`shardsPrefix\``,
    );
  }
  if (filename && shardForms > 0) {
    throw new Error(
      `${engine} config must set only one of \`filename\`, \`shardsDir\`, or \`shardsPrefix\``,
    );
  }
  if (shardForms > 1) {
    throw new Error(`${engine} config must set only one of \`shardsDir\` or \`shardsPrefix\``);
  }
  console.log(`[hf] fetching tree for ${engine} GGUF source ${huggingfaceRepo}…`);
  const revision = pinCurrent ? await fetchCommit(huggingfaceRepo) : undefined;
  const tree = await fetchTree(huggingfaceRepo, revision);

  let mmproj;
  if (mmprojFilename) {
    const f = tree.find((e) => e.path === mmprojFilename);
    if (!f) {
      throw new Error(`mmproj file ${mmprojFilename} not found in ${huggingfaceRepo}`);
    }
    if (!f.lfsBacked) {
      throw new Error(`mmproj file ${mmprojFilename} is not LFS-backed; sha256 unavailable`);
    }
    mmproj = { filename: mmprojFilename, sha256: f.sha256, sizeBytes: f.sizeBytes };
  }

  let visionEncoder;
  if (visionEncoderFilename || visionEncoderConfig) {
    if (engine !== 'ds4') {
      throw new Error('visionEncoder / visionEncoderFilename is only valid for the ds4 source');
    }
    if (visionEncoderFilename && visionEncoderConfig) {
      throw new Error('ds4 config must set only one of visionEncoder / visionEncoderFilename');
    }
    const encoderFilename = visionEncoderConfig?.filename ?? visionEncoderFilename;
    const encoderRepo = visionEncoderConfig?.huggingfaceRepo ?? huggingfaceRepo;
    const encoderRevision = pinCurrent
      ? await fetchCommit(encoderRepo)
      : visionEncoderConfig?.revision;
    const encoderTree =
      encoderRepo === huggingfaceRepo && encoderRevision === revision
        ? tree
        : await fetchTree(encoderRepo, encoderRevision);
    const f = encoderTree.find((e) => e.path === encoderFilename);
    if (!f) {
      throw new Error(`vision encoder ${encoderFilename} not found in ${encoderRepo}`);
    }
    if (!f.lfsBacked) {
      throw new Error(
        `vision encoder ${encoderFilename} is not LFS-backed; sha256 unavailable`,
      );
    }
    visionEncoder = {
      ...(encoderRepo !== huggingfaceRepo ? { huggingfaceRepo: encoderRepo } : {}),
      ...(encoderRevision && (encoderRepo !== huggingfaceRepo || encoderRevision !== revision)
        ? { revision: encoderRevision }
        : {}),
      filename: encoderFilename,
      sha256: f.sha256,
      sizeBytes: f.sizeBytes,
    };
  }

  let draftModel;
  if (draftModelFilename || draftModelConfig) {
    if (draftModelFilename && draftModelConfig) {
      throw new Error(`${engine} config must set only one of draftModel / draftModelFilename`);
    }
    // A drafter published in its own repo (NVIDIA ships Nemotron 3.5 Bolt's
    // LiLiCorr drafter apart from the GGUF) carries that repo and its own
    // revision; a parent commit means nothing in another repository.
    const draftFilename = draftModelConfig?.filename ?? draftModelFilename;
    const draftRepo = draftModelConfig?.huggingfaceRepo ?? huggingfaceRepo;
    if (draftRepo !== huggingfaceRepo && engine !== 'llamaCpp') {
      throw new Error(`${engine} draftModel must live in the source repo ${huggingfaceRepo}`);
    }
    // A drafter in the source repo may sit at a later commit than the shards
    // (Unsloth added Qwen 3.8 Flash Next's MTP head after the build an entry
    // pins). A release re-pins it with its parent.
    const draftRevision =
      draftRepo === huggingfaceRepo
        ? pinCurrent
          ? revision
          : (draftModelConfig?.revision ?? revision)
        : pinCurrent
          ? await fetchCommit(draftRepo)
          : draftModelConfig?.revision;
    const draftTree =
      draftRepo === huggingfaceRepo && draftRevision === revision
        ? tree
        : await fetchTree(draftRepo, draftRevision);
    const f = draftTree.find((e) => e.path === draftFilename);
    if (!f) {
      throw new Error(`draft model ${draftFilename} not found in ${draftRepo}`);
    }
    if (!f.lfsBacked) {
      throw new Error(`draft model ${draftFilename} is not LFS-backed; sha256 unavailable`);
    }
    draftModel = {
      ...(draftRepo !== huggingfaceRepo ? { huggingfaceRepo: draftRepo } : {}),
      ...(draftRevision && (draftRepo !== huggingfaceRepo || draftRevision !== revision)
        ? { revision: draftRevision }
        : {}),
      filename: draftFilename,
      sha256: f.sha256,
      sizeBytes: f.sizeBytes,
      // A drafter measured on some llama-server backends only. Elsewhere Gezel
      // neither fetches it nor counts it as part of the install.
      ...(draftModelConfig?.backends ? { backends: draftModelConfig.backends } : {}),
      // Measured, never derived: GPU memory against the same launch without
      // speculation. Gezel estimates from the file size when it is absent.
      ...(draftModelConfig?.residentBytes ? { residentBytes: draftModelConfig.residentBytes } : {}),
    };
  }

  if (shardsDir || shardsPrefix) {
    const matcher = shardsDir
      ? (path) => path.startsWith(`${shardsDir.replace(/\/$/, '')}/`)
      : (path) => path.startsWith(shardsPrefix) && !path.slice(shardsPrefix.length).includes('/');
    const shards = tree
      .filter((f) => matcher(f.path) && f.path.endsWith('.gguf'))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (shards.length < 2) {
      const where = shardsDir
        ? `${huggingfaceRepo}/${shardsDir}`
        : `${huggingfaceRepo} (prefix=${shardsPrefix})`;
      throw new Error(`expected >= 2 GGUF shards in ${where}, found ${shards.length}`);
    }
    for (const s of shards) {
      if (!s.lfsBacked) {
        throw new Error(`shard ${s.path} is not LFS-backed; sha256 unavailable`);
      }
    }
    const approxSizeBytes = shards.reduce((sum, s) => sum + s.sizeBytes, 0);
    return {
      huggingfaceRepo,
      ...(revision ? { revision } : {}),
      shards: shards.map((s) => ({
        name: s.path,
        sha256: s.sha256,
        sizeBytes: s.sizeBytes,
      })),
      approxSizeBytes,
      ...(quantization ? { quantization } : {}),
      ...(residentBytes ? { residentBytes } : {}),
      ...(mmproj ? { mmproj } : {}),
      ...(visionEncoder ? { visionEncoder } : {}),
      ...(draftModel ? { draftModel } : {}),
      ...backendExclusion,
    };
  }

  const file = tree.find((f) => f.path === filename);
  if (!file) {
    throw new Error(`GGUF file ${filename} not found in ${huggingfaceRepo}`);
  }
  if (!file.lfsBacked) {
    throw new Error(`GGUF file ${filename} is not LFS-backed; sha256 unavailable`);
  }
  return {
    huggingfaceRepo,
    ...(revision ? { revision } : {}),
    filename,
    sha256: file.sha256,
    approxSizeBytes: file.sizeBytes,
    ...(quantization ? { quantization } : {}),
    ...(residentBytes ? { residentBytes } : {}),
    ...(mmproj ? { mmproj } : {}),
    ...(visionEncoder ? { visionEncoder } : {}),
    ...(draftModel ? { draftModel } : {}),
    ...backendExclusion,
  };
}

/**
 * ds4 (DwarfStar) source block. The install payload is structurally identical
 * to llama.cpp's (HF repo + filename/shards + sha256 + size), so it reuses that
 * builder and then layers on the streaming/launch hints that only ds4 reads:
 * `residentBytes`, `residentWeightBytes`, `cacheExpertsBytes`,
 * `ssdStreaming`, `ssdStreamingSupported`, `ssdStreamingBackends`,
 * `prefillChunk`, `maxLaunchCtx`, model-embedded `mtp`, the optional
 * context-footprint slope, and the per-mode measurements
 * `fullResidencyMemory` / `streamingMemory`.
 *
 * These are hand-measured per model, not derivable from the HF tree — a
 * model's resident footprint is the sum of its non-routed tensors, which you
 * read out of the GGUF, and the safe cache/context budgets follow from it. They
 * pass through from the config verbatim.
 */
async function buildDs4Block(cfg, pinCurrent = false) {
  const {
    residentBytes,
    residentWeightBytes,
    kvBytesPerToken,
    residentCtxTokens,
    cacheExpertsBytes,
    ssdStreaming,
    ssdStreamingSupported,
    ssdStreamingBackends,
    fullResidencyMemory,
    streamingMemory,
    prefillChunk,
    maxLaunchCtx,
    mtp,
    ...installCfg
  } = cfg;
  const base = await buildLlamaCppBlock(installCfg, pinCurrent, 'ds4');
  if (base.mmproj || base.draftModel) {
    throw new Error(
      'ds4 config must not set `mmprojFilename` or `draftModelFilename`; use `visionEncoderFilename` for ds4 vision',
    );
  }
  return {
    ...base,
    ...(residentBytes ? { residentBytes } : {}),
    ...(residentWeightBytes ? { residentWeightBytes } : {}),
    ...(kvBytesPerToken ? { kvBytesPerToken } : {}),
    ...(residentCtxTokens ? { residentCtxTokens } : {}),
    ...(cacheExpertsBytes ? { cacheExpertsBytes } : {}),
    ...(ssdStreaming !== undefined ? { ssdStreaming } : {}),
    ...(ssdStreamingSupported !== undefined ? { ssdStreamingSupported } : {}),
    ...(ssdStreamingBackends ? { ssdStreamingBackends } : {}),
    ...(fullResidencyMemory ? { fullResidencyMemory } : {}),
    ...(streamingMemory ? { streamingMemory } : {}),
    ...(prefillChunk ? { prefillChunk } : {}),
    ...(maxLaunchCtx ? { maxLaunchCtx } : {}),
    ...(mtp ? { mtp } : {}),
  };
}

async function buildMlxBlock(cfg, pinCurrent = false) {
  const {
    huggingfaceRepo,
    subdir,
    quantization,
    chatTemplate,
    chatTemplateOverride,
    chatTemplateFrom,
    residentBytes,
    disabledReason,
    drafter,
    builtInMtp,
    ssdEmbeddings,
  } = cfg;
  const sourceLabel = subdir ? `${huggingfaceRepo}/${subdir}` : huggingfaceRepo;
  console.log(`[hf] fetching tree for MLX source ${sourceLabel}…`);
  const revision = pinCurrent ? await fetchCommit(huggingfaceRepo) : undefined;
  const tree = await fetchTree(huggingfaceRepo, revision);
  const installFiles = selectMlxFiles(tree, subdir);
  if (installFiles.length === 0) {
    throw new Error(`no MLX install files found in ${sourceLabel}`);
  }
  const nonLfs = installFiles.filter((f) => !f.lfsBacked);
  if (nonLfs.length > 0) {
    console.log(`[hf]   hashing ${nonLfs.length} non-LFS file(s) for SHA-256…`);
    for (const f of nonLfs) {
      const { sha256, sizeBytes } = await fetchAndHash(huggingfaceRepo, f.repoPath, revision);
      f.sha256 = sha256;
      f.sizeBytes = sizeBytes;
      f.lfsBacked = true;
    }
  }
  const approxSizeBytes = installFiles.reduce((s, f) => s + f.sizeBytes, 0);

  let resolvedDrafter;
  if (drafter) {
    const draftRepo = drafter.huggingfaceRepo;
    console.log(`[hf] fetching tree for MLX ${drafter.kind ?? 'mtp'} drafter ${draftRepo}…`);
    const draftRevision = pinCurrent ? await fetchCommit(draftRepo) : undefined;
    const draftTree = await fetchTree(draftRepo, draftRevision);
    const draftFiles = selectMlxFiles(draftTree);
    if (draftFiles.length === 0) {
      throw new Error(`no MLX drafter files found in ${draftRepo}`);
    }
    const draftNonLfs = draftFiles.filter((f) => !f.lfsBacked);
    if (draftNonLfs.length > 0) {
      console.log(`[hf]   hashing ${draftNonLfs.length} non-LFS drafter file(s) for SHA-256…`);
      for (const f of draftNonLfs) {
        const { sha256, sizeBytes } = await fetchAndHash(draftRepo, f.repoPath, draftRevision);
        f.sha256 = sha256;
        f.sizeBytes = sizeBytes;
        f.lfsBacked = true;
      }
    }
    const draftApproxSizeBytes = draftFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
    resolvedDrafter = {
      huggingfaceRepo: draftRepo,
      ...(draftRevision ? { revision: draftRevision } : {}),
      kind: drafter.kind ?? 'mtp',
      files: draftFiles.map((f) => ({
        name: f.path,
        sha256: f.sha256,
        sizeBytes: f.sizeBytes,
      })),
      approxSizeBytes: draftApproxSizeBytes,
      ...(drafter.residentBytes ? { residentBytes: drafter.residentBytes } : {}),
    };
  }

  // `chatTemplateFrom` names the repo that owns the CORRECT template; we
  // inline its bytes so the published manifest is self-contained and the
  // daemon never has to reach a gated repo at install time. Refreshing is
  // then a plain rebuild, which is the point — a template pasted by hand
  // into a recipe is one nobody re-checks when upstream fixes it again.
  let resolvedOverride = chatTemplateOverride;
  if (chatTemplateFrom) {
    if (resolvedOverride) {
      throw new Error('mlx: set only one of chatTemplateOverride / chatTemplateFrom');
    }
    const { repo, path = 'chat_template.jinja', revision: tplRev } =
      typeof chatTemplateFrom === 'string' ? { repo: chatTemplateFrom } : chatTemplateFrom;
    console.log(`[hf] fetching chat template from ${repo}/${path}…`);
    resolvedOverride = await fetchText(repo, path, tplRev ?? 'main');
    if (resolvedOverride.trim().length === 0) {
      throw new Error(`chatTemplateFrom ${repo}/${path} resolved to an empty template`);
    }
  }

  return {
    huggingfaceRepo,
    ...(subdir ? { subdir } : {}),
    ...(revision ? { revision } : {}),
    ...(quantization ? { quantization } : {}),
    approxSizeBytes,
    files: installFiles.map((f) => ({
      name: f.path,
      sha256: f.sha256,
      sizeBytes: f.sizeBytes,
    })),
    ...(residentBytes ? { residentBytes } : {}),
    ...(chatTemplate ? { chatTemplate } : {}),
    ...(resolvedOverride ? { chatTemplateOverride: resolvedOverride } : {}),
    ...(disabledReason ? { disabledReason } : {}),
    ...(resolvedDrafter ? { drafter: resolvedDrafter } : {}),
    ...(builtInMtp === true ? { builtInMtp: true } : {}),
    ...(ssdEmbeddings === true ? { ssdEmbeddings: true } : {}),
  };
}

function deriveSubdir(id) {
  return id.slice(0, 2).toLowerCase();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const configPath = resolve(args.config);
  const cfg = JSON.parse(await readFile(configPath, 'utf-8'));

  const REQUIRED = [
    'id',
    'name',
    'description',
    'tags',
    'category',
    'maintainer',
    'version',
    'updatedAt',
    'license',
    'parameterSize',
    'approxSizeBytes',
    'supportsTools',
    'contextWindow',
    'upstream',
  ];
  for (const k of REQUIRED) {
    if (!(k in cfg)) throw new Error(`config missing required field: ${k}`);
  }

  if (!cfg.ollama && !cfg.llamaCpp && !cfg.mlx && !cfg.ds4) {
    throw new Error(
      'config must include at least one of {ollama, llamaCpp, mlx, ds4} blocks (got none)',
    );
  }

  const subdir = deriveSubdir(cfg.id);
  const outPath = resolve(GILDE_DATA_DIR, 'chat-models', subdir, cfg.id, 'manifest.json');
  const versionPath = resolve(
    GILDE_DATA_DIR,
    'chat-models',
    subdir,
    cfg.id,
    'versions',
    cfg.version,
    'manifest.json',
  );
  if (existsSync(versionPath) && !args.dryRun) {
    throw new Error(
      `${cfg.id}@${cfg.version} already exists. Gilde versions are immutable; bump the recipe version instead of overwriting ${versionPath}`,
    );
  }

  // Fetch fresh provider blocks (sha256 / size / file lists) from HF.
  const providerBlocks = {};
  if (cfg.ollama) providerBlocks.ollama = { tag: cfg.ollama.tag };
  if (cfg.llamaCpp) {
    providerBlocks.llamaCpp = await buildLlamaCppBlock(cfg.llamaCpp, Boolean(args.release));
  }
  if (cfg.mlx) providerBlocks.mlx = await buildMlxBlock(cfg.mlx, Boolean(args.release));
  if (cfg.ds4) providerBlocks.ds4 = await buildDs4Block(cfg.ds4, Boolean(args.release));

  // The manifest on disk is authoritative for tuning/behaviour fields (eval
  // runs evolve them in place) and for the `revision` pins (pin-revisions.ts
  // owns those). assembleManifest preserves both so a rebuild only refreshes
  // provider file data — never silently drops a tuning block. `--reseed`
  // flips precedence so the config can deliberately overwrite editorial.
  let existing = null;
  if (existsSync(outPath)) {
    existing = JSON.parse(await readFile(outPath, 'utf-8'));
  }
  const assembled = assembleManifest({
    cfg,
    providerBlocks,
    existing,
    reseed: Boolean(args.reseed),
  });
  let { manifest } = assembled;
  const { preservedFromManifest, carriedRevisions } = assembled;

  // A release refresh adopts the config's release identity while preserving
  // all other eval-evolved editorial data. `releasePatch` is an optional
  // JSON Merge Patch for surgical changes such as enabling a verified MTP
  // spec; null removes obsolete keys (for example an older draft-simple
  // configuration).
  if (args.release) {
    manifest = applyJsonMergePatch(manifest, {
      version: cfg.version,
      updatedAt: cfg.updatedAt,
      approxSizeBytes: cfg.approxSizeBytes,
      ...(cfg.releasePatch && typeof cfg.releasePatch === 'object' ? cfg.releasePatch : {}),
    });
  }

  if (existing && preservedFromManifest.length > 0) {
    const how = args.reseed
      ? 'kept (config had no value)'
      : 'preserved over config (use --reseed to override)';
    console.log(`[merge] ${how}: ${preservedFromManifest.join(', ')}`);
  }
  if (carriedRevisions.length > 0) {
    console.log(`[merge] carried revision pin: ${carriedRevisions.join(', ')}`);
  }

  if (args.dryRun) {
    console.log('--dry-run; would write to', outPath);
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  const blocks = ['ollama', 'llamaCpp', 'mlx', 'ds4'].filter((b) => Boolean(manifest[b]));
  console.log(`[hf] wrote ${outPath} (${blocks.join(', ')})`);

  // An entry with no `versions/<v>/manifest.json` is dropped by build-index as
  // `no-eligible-versions` — with no error, so the model just never appears.
  // Writing it here keeps the two files in lockstep; the alternative (hand-
  // authoring the sibling) is exactly what silently fails.
  const versionManifest = {
    schemaVersion: 1,
    version: manifest.version,
    releasedAt: manifest.updatedAt,
    ...(cfg.versionMinGezelVersion
      ? { minGezelVersion: cfg.versionMinGezelVersion }
      : {}),
    approxSizeBytes: manifest.approxSizeBytes,
    ...Object.fromEntries(blocks.map((b) => [b, manifest[b]])),
  };
  await mkdir(dirname(versionPath), { recursive: true });
  await writeFile(versionPath, `${JSON.stringify(versionManifest, null, 2)}\n`, 'utf-8');
  console.log(`[hf] wrote ${versionPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
