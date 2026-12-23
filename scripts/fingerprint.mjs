import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_FINGERPRINT_IGNORE = [
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.vercel',
  '.wrangler',
  'coverage',
  '.cache',
  '.turbo',
  '.DS_Store',
];

const GUARD_IGNORE = new Set(['.git', 'node_modules', '.DS_Store', '.gitkeep']);

/**
 * 读取 workspace.manifest.json；若缺失则返回默认结构以便独立调用。
 */
export function loadManifest(rootDir = process.cwd()) {
  const manifestPath = path.join(rootDir, 'workspace.manifest.json');
  const fallback = {
    schemaVersion: 1,
    name: 'vibe-mono',
    repos: {
      app: { path: 'repos/app', role: 'application' },
      e2e: {
        path: 'repos/e2e',
        role: 'guard',
        specsDir: 'specs',
        defaultCommand: 'npx playwright test --workers=1 --retries=0',
      },
    },
    probe: {
      startScripts: ['dev', 'start', 'preview'],
      buildScripts: ['typecheck', 'build'],
      fingerprintIgnore: DEFAULT_FINGERPRINT_IGNORE,
    },
    deploy: { channels: {} },
    paths: {
      guardLock: '.workspace/guard.lock.json',
      checkpoints: '.workspace/checkpoints.json',
      state: '.workspace/state.json',
      behaviors: 'docs/behaviors.yaml',
      currentSpec: 'docs/current-spec.md',
      prototypesDir: 'docs/prototypes',
      latestReportJson: 'reports/latest.json',
      latestReportHtml: 'reports/latest.html',
    },
  };

  if (!fs.existsSync(manifestPath)) {
    return fallback;
  }

  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return {
    ...fallback,
    ...parsed,
    repos: {
      app: { ...fallback.repos.app, ...(parsed.repos?.app || {}) },
      e2e: { ...fallback.repos.e2e, ...(parsed.repos?.e2e || {}) },
    },
    probe: {
      ...fallback.probe,
      ...(parsed.probe || {}),
      fingerprintIgnore: Array.isArray(parsed.probe?.fingerprintIgnore)
        ? parsed.probe.fingerprintIgnore
        : fallback.probe.fingerprintIgnore,
    },
    deploy: {
      ...fallback.deploy,
      ...(parsed.deploy || {}),
      channels: { ...(parsed.deploy?.channels || {}) },
    },
    paths: { ...fallback.paths, ...(parsed.paths || {}) },
  };
}

function compareLex(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function walkFiles(baseDir, ignoreSet, currentRel = '', out = []) {
  const fullDir = currentRel ? path.join(baseDir, currentRel) : baseDir;
  const entries = fs.readdirSync(fullDir, { withFileTypes: true });
  entries.sort((a, b) => compareLex(a.name, b.name));

  for (const entry of entries) {
    if (ignoreSet.has(entry.name)) continue;
    const rel = currentRel ? path.join(currentRel, entry.name) : entry.name;
    const fullPath = path.join(baseDir, rel);
    if (entry.isDirectory()) {
      walkFiles(baseDir, ignoreSet, rel, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push({ relPosix: toPosix(rel), fullPath, isSymlink: entry.isSymbolicLink() });
    }
  }
  return out;
}

function readGitQuiet(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

export function writeFileAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

/**
 * 计算 repos/app 全工作区确定性 SHA-256 指纹（HEAD + 暂存区 + 工作区与未跟踪业务文件）。
 */
export function computeAppFingerprint(rootDir = process.cwd(), opts = {}) {
  const manifest = opts.manifest || loadManifest(rootDir);
  const appRel = manifest.repos.app.path;
  const appDir = path.resolve(rootDir, appRel);
  const ignoreSet = new Set(opts.ignore || manifest.probe.fingerprintIgnore || DEFAULT_FINGERPRINT_IGNORE);

  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    return {
      exists: false,
      appDir,
      appRel,
      full: null,
      short: null,
      fileCount: 0,
      gitHead: null,
      isGitRepo: false,
    };
  }

  const isGitRepo = fs.existsSync(path.join(appDir, '.git'));
  const gitHead = isGitRepo ? readGitQuiet(appDir, ['rev-parse', 'HEAD']) : null;
  const stagedDiff = isGitRepo ? readGitQuiet(appDir, ['diff', '--cached', '--raw', '--no-renames']) : null;

  const files = walkFiles(appDir, ignoreSet);
  files.sort((a, b) => compareLex(a.relPosix, b.relPosix));

  const hash = createHash('sha256');
  hash.update(`app-fp-v1\n`);
  hash.update(`git:${isGitRepo ? '1' : '0'}:${gitHead || 'none'}\n`);
  if (stagedDiff) {
    hash.update(`staged:${stagedDiff}\n`);
  }

  for (const item of files) {
    if (item.isSymlink) {
      const target = fs.readlinkSync(item.fullPath);
      const buf = Buffer.from(target, 'utf8');
      hash.update(`L\0${item.relPosix}\0${buf.length}\0`);
      hash.update(buf);
      hash.update('\n');
    } else {
      const buf = fs.readFileSync(item.fullPath);
      hash.update(`F\0${item.relPosix}\0${buf.length}\0`);
      hash.update(buf);
      hash.update('\n');
    }
  }

  const full = hash.digest('hex');
  return {
    exists: true,
    appDir,
    appRel,
    full,
    short: full.slice(0, 8),
    fileCount: files.length,
    gitHead,
    isGitRepo,
  };
}

/**
 * 计算 repos/e2e/specs/** 的文件清单与各自 SHA-256。
 */
export function computeGuardLock(rootDir = process.cwd(), opts = {}) {
  const manifest = opts.manifest || loadManifest(rootDir);
  const e2eDir = path.resolve(rootDir, manifest.repos.e2e.path);
  const specsRel = path.posix.join(toPosix(manifest.repos.e2e.path), toPosix(manifest.repos.e2e.specsDir || 'specs'));
  const specsDir = path.resolve(e2eDir, manifest.repos.e2e.specsDir || 'specs');

  if (!fs.existsSync(specsDir) || !fs.statSync(specsDir).isDirectory()) {
    const emptyHash = createHash('sha256').update('guard-lock-v1\n').digest('hex');
    return {
      exists: false,
      e2eExists: fs.existsSync(e2eDir),
      specsDir,
      specsRel,
      files: {},
      fileCount: 0,
      lockHash: emptyHash,
      shortHash: emptyHash.slice(0, 8),
    };
  }

  const items = walkFiles(specsDir, GUARD_IGNORE);
  items.sort((a, b) => compareLex(a.relPosix, b.relPosix));

  const files = {};
  const totalHash = createHash('sha256');
  totalHash.update('guard-lock-v1\n');

  for (const item of items) {
    const fileHash = createHash('sha256');
    if (item.isSymlink) {
      fileHash.update(`L\0${fs.readlinkSync(item.fullPath)}`);
    } else {
      fileHash.update(fs.readFileSync(item.fullPath));
    }
    const digest = fileHash.digest('hex');
    files[item.relPosix] = digest;
    totalHash.update(`${item.relPosix}:${digest}\n`);
  }

  const lockHash = totalHash.digest('hex');
  return {
    exists: true,
    e2eExists: fs.existsSync(e2eDir),
    specsDir,
    specsRel,
    files,
    fileCount: Object.keys(files).length,
    lockHash,
    shortHash: lockHash.slice(0, 8),
  };
}

export function getGuardLockPath(rootDir = process.cwd(), manifest = loadManifest(rootDir)) {
  return path.resolve(rootDir, manifest.paths.guardLock || '.workspace/guard.lock.json');
}

/**
 * 写入护栏锁文件（.workspace/guard.lock.json）。
 */
export function writeGuardLock(rootDir = process.cwd(), opts = {}) {
  const manifest = opts.manifest || loadManifest(rootDir);
  const current = computeGuardLock(rootDir, { manifest });
  const lockPath = getGuardLockPath(rootDir, manifest);
  const record = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    specsRel: current.specsRel,
    lockHash: current.lockHash,
    shortHash: current.shortHash,
    fileCount: current.fileCount,
    files: current.files,
  };
  writeFileAtomic(lockPath, `${JSON.stringify(record, null, 2)}\n`);
  return { lockPath, ...record };
}

/**
 * 校验当前 repos/e2e/specs/** 与护栏锁相比是否被篡改（允许新增未锁定用例，严禁修改或删除已锁定旧用例）。
 */
export function verifyGuardLock(rootDir = process.cwd(), opts = {}) {
  const manifest = opts.manifest || loadManifest(rootDir);
  const lockPath = getGuardLockPath(rootDir, manifest);
  const current = computeGuardLock(rootDir, { manifest });

  if (!fs.existsSync(lockPath)) {
    return {
      ok: false,
      tampered: false,
      exactMatch: false,
      lockExists: false,
      lockPath,
      reason: '尚未生成护栏锁文件（.workspace/guard.lock.json），请先执行初始化或写入护栏锁。',
      lockHash: null,
      currentHash: current.lockHash,
      currentShortHash: current.shortHash,
      added: Object.keys(current.files).sort(compareLex),
      modified: [],
      deleted: [],
      lockedFiles: {},
    };
  }

  let locked;
  try {
    locked = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      tampered: true,
      exactMatch: false,
      lockExists: true,
      lockPath,
      reason: `护栏锁文件损坏，无法解析 JSON：${err.message}`,
      lockHash: null,
      currentHash: current.lockHash,
      currentShortHash: current.shortHash,
      added: [],
      modified: [],
      deleted: [],
      lockedFiles: {},
    };
  }

  const lockedFiles = locked && typeof locked.files === 'object' && locked.files ? locked.files : {};
  const added = [];
  const modified = [];
  const deleted = [];

  for (const [relPath, oldDigest] of Object.entries(lockedFiles)) {
    if (!(relPath in current.files)) {
      deleted.push(relPath);
    } else if (current.files[relPath] !== oldDigest) {
      modified.push(relPath);
    }
  }
  for (const relPath of Object.keys(current.files)) {
    if (!(relPath in lockedFiles)) {
      added.push(relPath);
    }
  }

  added.sort(compareLex);
  modified.sort(compareLex);
  deleted.sort(compareLex);

  const tampered = modified.length > 0 || deleted.length > 0;
  const exactMatch = !tampered && added.length === 0;
  let reason = '护栏锁校验通过。';
  if (tampered) {
    const parts = [];
    if (modified.length > 0) parts.push(`被修改：${modified.join('、')}`);
    if (deleted.length > 0) parts.push(`被删除：${deleted.join('、')}`);
    reason = `检测到已锁定旧护栏被改动（${parts.join('；')}）。`;
  } else if (added.length > 0) {
    reason = `旧护栏完好；检测到 ${added.length} 个待锁定的新增用例。`;
  }

  return {
    ok: !tampered,
    tampered,
    exactMatch,
    lockExists: true,
    lockPath,
    reason,
    lockHash: locked.lockHash || null,
    lockShortHash: locked.shortHash || (locked.lockHash ? locked.lockHash.slice(0, 8) : null),
    currentHash: current.lockHash,
    currentShortHash: current.shortHash,
    added,
    modified,
    deleted,
    lockedFiles,
  };
}

function parseCliArgs(argv) {
  const args = {
    app: false,
    guard: false,
    writeLock: false,
    verifyLock: false,
    json: false,
    root: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--app') args.app = true;
    else if (token === '--guard') args.guard = true;
    else if (token === '--write-lock') args.writeLock = true;
    else if (token === '--verify-lock') args.verifyLock = true;
    else if (token === '--json') args.json = true;
    else if (token === '--root' && argv[i + 1]) args.root = path.resolve(argv[++i]);
  }
  return args;
}

function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const noneSpecified = !args.app && !args.guard && !args.writeLock && !args.verifyLock;

  if (args.writeLock) {
    const res = writeGuardLock(args.root);
    if (args.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`已写入护栏锁：${res.lockPath}（${res.fileCount} 个用例，hash=${res.shortHash}）`);
    return;
  }

  if (args.verifyLock) {
    const res = verifyGuardLock(args.root);
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.ok ? '[PASS]' : '[FAIL]'} ${res.reason}`);
      if (res.modified.length) console.log(`  修改：${res.modified.join(', ')}`);
      if (res.deleted.length) console.log(`  删除：${res.deleted.join(', ')}`);
      if (res.added.length) console.log(`  新增：${res.added.join(', ')}`);
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (args.guard && !args.app) {
    const res = computeGuardLock(args.root);
    if (args.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`护栏用例数：${res.fileCount}，hash：${res.shortHash}（${res.lockHash}）`);
    return;
  }

  const appFp = computeAppFingerprint(args.root);
  if (noneSpecified) {
    const guardFp = computeGuardLock(args.root);
    const payload = { app: appFp, guard: guardFp };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        appFp.exists
          ? `repos/app 指纹：${appFp.short}（${appFp.full}，${appFp.fileCount} 个文件）`
          : 'repos/app 尚未创建'
      );
      console.log(
        guardFp.exists
          ? `repos/e2e/specs 锁指纹：${guardFp.shortHash}（${guardFp.fileCount} 个用例）`
          : 'repos/e2e/specs 尚未创建'
      );
    }
    return;
  }

  if (args.json) {
    console.log(JSON.stringify(appFp, null, 2));
  } else if (appFp.exists) {
    console.log(`${appFp.short} ${appFp.full}`);
  } else {
    console.log('repos/app 尚未创建');
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
