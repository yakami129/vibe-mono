import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeAppFingerprint,
  computeGuardLock,
  loadManifest,
  verifyGuardLock,
  writeFileAtomic,
  writeGuardLock,
} from './fingerprint.mjs';
import { checkSpecFile } from './spec-check.mjs';
import { syncHooks } from './sync-hooks.mjs';

const GIT_FALLBACK_ENV = {
  GIT_AUTHOR_NAME: 'vibe-mono',
  GIT_AUTHOR_EMAIL: 'vibe-mono@example.invalid',
  GIT_COMMITTER_NAME: 'vibe-mono',
  GIT_COMMITTER_EMAIL: 'vibe-mono@example.invalid',
};

function commandExists(bin, args = ['--version']) {
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 4000,
  });
  if (res.error || res.status !== 0) return { ok: false, version: null };
  const firstLine = `${res.stdout || ''}${res.stderr || ''}`.trim().split(/\r?\n/)[0] || '';
  return { ok: true, version: firstLine };
}

function parseNodeMajorMinor(versionStr) {
  const match = /^v?(\d+)\.(\d+)/.exec(versionStr || '');
  if (!match) return { major: 0, minor: 0 };
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function runGit(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_FALLBACK_ENV, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  }).trim();
}

function hasGitHead(cwd) {
  try {
    runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

function ensureInitialGitRepo(dir, commitMessage) {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    runGit(dir, ['init', '-b', 'main']);
  }
  if (!hasGitHead(dir)) {
    runGit(dir, ['add', '-A']);
    runGit(dir, ['commit', '--allow-empty', '-m', commitMessage]);
  }
}

function detectPlaywright(appDir, e2eDir) {
  const candidates = [
    path.join(e2eDir, 'node_modules', '.bin', 'playwright'),
    path.join(e2eDir, 'node_modules', '@playwright', 'test'),
    path.join(appDir, 'node_modules', '.bin', 'playwright'),
    path.join(appDir, 'node_modules', '@playwright', 'test'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return { ok: true, detail: `已在本地找到（${path.basename(path.dirname(path.dirname(p)))}）` };
    }
  }
  const globalPw = commandExists('playwright', ['--version']);
  if (globalPw.ok) {
    return { ok: true, detail: `全局可用（${globalPw.version}）` };
  }
  return { ok: false, detail: '尚未在 repos/e2e 或全局检测到 Playwright' };
}

/**
 * 只读体检：输出 [PASS]/[WARN]/[FAIL]，并区分「AI 可代劳」与「需本人操作」。
 */
export function runDoctor(rootDir = process.cwd()) {
  const manifest = loadManifest(rootDir);
  const appDir = path.resolve(rootDir, manifest.repos.app.path);
  const e2eDir = path.resolve(rootDir, manifest.repos.e2e.path);
  const checks = [];

  // 1. Node 版本
  const nodeVer = parseNodeMajorMinor(process.version);
  const nodeOk = nodeVer.major > 18 || (nodeVer.major === 18 && nodeVer.minor >= 18);
  checks.push({
    id: 'node',
    level: nodeOk ? 'PASS' : 'FAIL',
    owner: 'user',
    title: 'Node.js 运行环境',
    detail: nodeOk
      ? `当前版本 ${process.version}（满足 >=18.18.0）`
      : `当前版本 ${process.version} 过低，需升级到 Node.js >=18.18.0`,
    action: nodeOk ? null : '请在本机安装或升级 Node.js 20 LTS',
  });

  // 2. Git 可用性
  const gitCheck = commandExists('git', ['--version']);
  checks.push({
    id: 'git',
    level: gitCheck.ok ? 'PASS' : 'FAIL',
    owner: 'user',
    title: 'Git 版本工具',
    detail: gitCheck.ok ? gitCheck.version : '未检测到 git 命令',
    action: gitCheck.ok ? null : '请先安装 Git（macOS 可运行 xcode-select --install）',
  });

  // 3. 双端 Hooks 同步状态
  let hooksRes;
  try {
    hooksRes = syncHooks(rootDir, { check: true });
  } catch (err) {
    hooksRes = { ok: false, results: [], error: err.message };
  }
  checks.push({
    id: 'hooks-sync',
    level: hooksRes.ok ? 'PASS' : 'FAIL',
    owner: 'ai',
    title: 'Claude / Codex 双端 Hooks 配置同步',
    detail: hooksRes.ok
      ? '.claude/settings.json 与 .codex/hooks.json 均与清单一致'
      : hooksRes.error ||
        hooksRes.results
          .filter((r) => r.status !== 'ok')
          .map((r) => `${r.target} (${r.status})`)
          .join('，'),
    action: hooksRes.ok ? null : '运行 `node scripts/sync-hooks.mjs` 重新生成双端配置',
  });

  // 4. 行为清单 docs/behaviors.yaml 校验
  const behaviorsPath = path.resolve(rootDir, manifest.paths.behaviors);
  const specRes = checkSpecFile(behaviorsPath);
  checks.push({
    id: 'behaviors-spec',
    level: specRes.ok ? 'PASS' : 'FAIL',
    owner: 'ai',
    title: '行为清单（docs/behaviors.yaml）',
    detail: specRes.ok
      ? `格式正确，共 ${specRes.count} 条可肉眼核对行为，无模糊虚词`
      : `发现 ${specRes.errors.length} 处问题（首条：第 ${specRes.errors[0].line} 行 ${specRes.errors[0].message}）`,
    action: specRes.ok ? null : '运行 `node scripts/spec-check.mjs` 按提示改写虚词或补齐字段',
  });

  // 5. repos/app 独立 Git 仓
  const appExists = fs.existsSync(appDir);
  const appIsGit = appExists && fs.existsSync(path.join(appDir, '.git'));
  checks.push({
    id: 'app-repo',
    level: appIsGit ? 'PASS' : 'WARN',
    owner: 'ai',
    title: '业务应用仓（repos/app）',
    detail: appIsGit
      ? '已就绪且拥有独立 Git 仓库'
      : appExists
        ? '目录已存在，但尚未初始化独立 Git 仓库'
        : '尚未接入业务项目（模板初始状态）',
    action: appIsGit
      ? null
      : appExists
        ? '在 repos/app/ 内运行 git init 并做初始提交'
        : '运行 `node scripts/workspace.mjs link-app <已有项目路径>` 或在 repos/app/ 新建项目',
  });

  // 6. repos/app 启动脚本与依赖
  const appPkgPath = path.join(appDir, 'package.json');
  const appPkg = readJsonSafe(appPkgPath, null);
  const startScripts = manifest.probe.startScripts || ['dev', 'start', 'preview'];
  const matchedStart =
    appPkg && appPkg.scripts ? startScripts.filter((k) => Boolean(appPkg.scripts[k])) : [];
  const hasAppDeps =
    !appPkg ||
    (!appPkg.dependencies && !appPkg.devDependencies) ||
    fs.existsSync(path.join(appDir, 'node_modules'));
  if (appExists) {
    const startOk = matchedStart.length > 0 && hasAppDeps;
    checks.push({
      id: 'app-start',
      level: startOk ? 'PASS' : 'WARN',
      owner: 'ai',
      title: '业务应用启动配置与依赖',
      detail: startOk
        ? `检测到启动脚本：${matchedStart.join(', ')}，依赖已就绪`
        : !appPkg
          ? 'repos/app 下未找到 package.json（若是纯静态 HTML 页面可忽略）'
          : matchedStart.length === 0
            ? `package.json 缺少常见启动脚本（${startScripts.join(' / ')}）`
            : 'repos/app 存在依赖声明但尚未安装 node_modules',
      action: startOk ? null : '补齐启动脚本或在 repos/app 安装依赖',
    });
  } else {
    checks.push({
      id: 'app-start',
      level: 'WARN',
      owner: 'ai',
      title: '业务应用启动配置与依赖',
      detail: '等待接入 repos/app 后自动探测启动脚本与依赖',
      action: '先接入业务项目，再重新运行 doctor',
    });
  }

  // 7. repos/e2e 独立护栏仓
  const e2eExists = fs.existsSync(e2eDir);
  const e2eIsGit = e2eExists && fs.existsSync(path.join(e2eDir, '.git'));
  checks.push({
    id: 'e2e-repo',
    level: e2eIsGit ? 'PASS' : 'WARN',
    owner: 'ai',
    title: '独立护栏仓（repos/e2e）',
    detail: e2eIsGit
      ? '已就绪且与业务仓物理隔离'
      : e2eExists
        ? '目录已存在，但尚未初始化独立 Git 仓库'
        : '尚未初始化独立护栏仓（模板初始状态）',
    action: e2eIsGit ? null : '运行 `node scripts/workspace.mjs init-e2e` 初始化护栏仓与初始锁',
  });

  // 8. 护栏锁状态
  const lockRes = verifyGuardLock(rootDir, { manifest });
  const lockLevel = lockRes.tampered ? 'FAIL' : lockRes.lockExists ? 'PASS' : 'WARN';
  checks.push({
    id: 'guard-lock',
    level: lockLevel,
    owner: lockRes.tampered ? 'user' : 'ai',
    title: '护栏锁完整性（.workspace/guard.lock.json）',
    detail: lockRes.reason,
    action: lockRes.tampered
      ? '请本人确认旧护栏改动是否为有意更新；未获授权禁止放宽旧测试'
      : lockRes.lockExists
        ? null
        : '运行 `node scripts/workspace.mjs init-e2e` 或 `node scripts/fingerprint.mjs --write-lock`',
  });

  // 9. Playwright 可用性
  const pw = detectPlaywright(appDir, e2eDir);
  checks.push({
    id: 'playwright',
    level: pw.ok ? 'PASS' : 'WARN',
    owner: 'ai',
    title: '浏览器验收工具（Playwright）',
    detail: pw.detail,
    action: pw.ok ? null : '需要真实浏览器验收时，在 repos/e2e/ 安装 @playwright/test 与浏览器内核',
  });

  // 10. 常见部署 CLI 探测（登录态需本人处理）
  const vercelCheck = commandExists('vercel', ['--version']);
  const wranglerCheck = commandExists('wrangler', ['--version']);
  const foundClis = [];
  if (vercelCheck.ok) foundClis.push(`vercel (${vercelCheck.version})`);
  if (wranglerCheck.ok) foundClis.push(`wrangler (${wranglerCheck.version})`);
  checks.push({
    id: 'deploy-cli',
    level: foundClis.length > 0 ? 'PASS' : 'WARN',
    owner: 'user',
    title: '上线发布工具与账号（vercel / wrangler）',
    detail:
      foundClis.length > 0
        ? `检测到：${foundClis.join('，')}（登录状态需在发布前确认）`
        : '未检测到 vercel 或 wrangler CLI（若只做本地开发可暂不安装）',
    action:
      foundClis.length > 0
        ? null
        : '准备线上发布时，请本人按所选平台安装对应 CLI 并完成账号登录授权',
  });

  const summary = {
    pass: checks.filter((c) => c.level === 'PASS').length,
    warn: checks.filter((c) => c.level === 'WARN').length,
    fail: checks.filter((c) => c.level === 'FAIL').length,
  };
  const aiTodo = checks.filter((c) => c.level !== 'PASS' && c.owner === 'ai');
  const userTodo = checks.filter((c) => c.level !== 'PASS' && c.owner === 'user');

  return {
    ok: summary.fail === 0,
    rootDir,
    checkedAt: new Date().toISOString(),
    summary,
    checks,
    aiTodo,
    userTodo,
  };
}

function getCheckpointsPath(rootDir, manifest) {
  return path.resolve(rootDir, manifest.paths.checkpoints || '.workspace/checkpoints.json');
}

function getStatePath(rootDir, manifest) {
  return path.resolve(rootDir, manifest.paths.state || '.workspace/state.json');
}

function readCheckpoints(rootDir, manifest) {
  const cpPath = getCheckpointsPath(rootDir, manifest);
  const data = readJsonSafe(cpPath, { schemaVersion: 1, items: [] });
  return Array.isArray(data?.items) ? data.items : [];
}

function writeCheckpoints(rootDir, manifest, items) {
  const cpPath = getCheckpointsPath(rootDir, manifest);
  writeFileAtomic(cpPath, `${JSON.stringify({ schemaVersion: 1, items }, null, 2)}\n`);
}

/**
 * 查看工作空间当前状态：源码指纹、护栏锁、最近验收结果、最近快照。
 */
export function runStatus(rootDir = process.cwd()) {
  const manifest = loadManifest(rootDir);
  const appFingerprint = computeAppFingerprint(rootDir, { manifest });
  const guardLock = verifyGuardLock(rootDir, { manifest });
  const guardCurrent = computeGuardLock(rootDir, { manifest });
  const reportPath = path.resolve(rootDir, manifest.paths.latestReportJson);
  const latestReport = readJsonSafe(reportPath, null);
  const checkpoints = readCheckpoints(rootDir, manifest);
  const state = readJsonSafe(getStatePath(rootDir, manifest), null);

  const reportMatchesApp = Boolean(
    latestReport &&
      appFingerprint.exists &&
      latestReport.appFingerprint &&
      latestReport.appFingerprint === appFingerprint.full
  );

  return {
    rootDir,
    appFingerprint,
    guardLock: {
      ok: guardLock.ok,
      tampered: guardLock.tampered,
      lockExists: guardLock.lockExists,
      lockShortHash: guardLock.lockShortHash,
      currentShortHash: guardCurrent.shortHash,
      fileCount: guardCurrent.fileCount,
      added: guardLock.added,
      modified: guardLock.modified,
      deleted: guardLock.deleted,
      reason: guardLock.reason,
    },
    latestReport: latestReport
      ? {
          status: latestReport.status,
          appFingerprint: latestReport.appFingerprint,
          appFingerprintShort: latestReport.appFingerprint ? latestReport.appFingerprint.slice(0, 8) : null,
          matchesCurrentApp: reportMatchesApp,
          verifiedAt: latestReport.verifiedAt || null,
          summary: latestReport.summary || null,
        }
      : null,
    latestCheckpoint: checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null,
    checkpointCount: checkpoints.length,
    linkedApp: state?.linkedApp || null,
  };
}

/**
 * 初始化独立护栏仓 repos/e2e（幂等），生成最小 Playwright 骨架并写入初始护栏锁。
 */
export function initE2e(rootDir = process.cwd()) {
  const manifest = loadManifest(rootDir);
  const e2eDir = path.resolve(rootDir, manifest.repos.e2e.path);
  const specsDir = path.join(e2eDir, manifest.repos.e2e.specsDir || 'specs');
  const created = [];

  fs.mkdirSync(specsDir, { recursive: true });

  const files = [
    {
      rel: '.gitignore',
      content: 'node_modules/\ntest-results/\nplaywright-report/\n.DS_Store\n',
    },
    {
      rel: 'package.json',
      content: `${JSON.stringify(
        {
          name: 'vibe-mono-e2e',
          version: '0.1.0',
          private: true,
          type: 'module',
          scripts: {
            test: manifest.repos.e2e.defaultCommand || 'npx playwright test --workers=1 --retries=0',
          },
        },
        null,
        2
      )}\n`,
    },
    {
      rel: 'playwright.config.mjs',
      content: `// 最小 Playwright 护栏配置骨架（默认单 worker、零重试、失败与完成留截图证据）
export default {
  testDir: './specs',
  workers: 1,
  retries: 0,
  timeout: 30000,
  reporter: [['list'], ['json', { outputFile: 'test-results/results.json' }]],
  use: {
    baseURL: process.env.VIBE_APP_URL || 'http://127.0.0.1:3000',
    screenshot: 'on',
    trace: 'retain-on-failure',
  },
};
`,
    },
    {
      rel: 'README.md',
      content: `# 独立护栏仓（repos/e2e）

本仓库与 \`repos/app\` 物理隔离，专门存放验收用例（\`specs/\`）与实测截图证据。

- 开发业务代码时，严禁修改或删除已被 \`.workspace/guard.lock.json\` 锁定的旧用例。
- 需要新增验收用例时，请在 \`specs/\` 下新建文件，验收通过并经用户确认后再更新护栏锁。
- 执行 \`npm test\` 前请确保 \`repos/app\` 已启动（可通过 \`VIBE_APP_URL\` 指定地址）。
`,
    },
    {
      rel: path.join(manifest.repos.e2e.specsDir || 'specs', '.gitkeep'),
      content: '',
    },
  ];

  for (const f of files) {
    const target = path.join(e2eDir, f.rel);
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, f.content, 'utf8');
      created.push(f.rel);
    }
  }

  ensureInitialGitRepo(e2eDir, 'chore: init independent e2e guard repo');
  const lock = writeGuardLock(rootDir, { manifest });

  return {
    ok: true,
    e2eDir,
    specsDir,
    created,
    lock,
  };
}

/**
 * 仅对 repos/app 创建安全快照（使用独立临时 GIT_INDEX_FILE，绝不干扰当前工作区或 repos/e2e）。
 */
export function saveCheckpoint(rootDir = process.cwd(), label = '手动快照', opts = {}) {
  const manifest = loadManifest(rootDir);
  const appDir = path.resolve(rootDir, manifest.repos.app.path);
  if (!fs.existsSync(appDir) || !fs.existsSync(path.join(appDir, '.git'))) {
    throw new Error('repos/app 尚未初始化为独立 Git 仓，无法创建安全快照。请先接入项目。');
  }

  const cleanLabel = String(label || '手动快照').trim() || '手动快照';
  const ts = new Date();
  const compact = ts.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const suffix = Math.random().toString(36).slice(2, 6);
  const id = `cp-${compact}-${suffix}`;
  const refName = `refs/tags/vibe-cp/${id}`;

  const tmpIndex = path.join(os.tmpdir(), `vibe-cp-idx-${process.pid}-${Date.now()}-${suffix}`);
  let commitSha;
  try {
    runGit(appDir, ['add', '-A'], { GIT_INDEX_FILE: tmpIndex });
    const treeSha = runGit(appDir, ['write-tree'], { GIT_INDEX_FILE: tmpIndex });
    const args = ['commit-tree', treeSha];
    if (hasGitHead(appDir)) {
      args.push('-p', 'HEAD');
    }
    args.push('-m', `checkpoint: ${cleanLabel}`);
    commitSha = runGit(appDir, args);
    runGit(appDir, ['update-ref', refName, commitSha]);
  } finally {
    if (fs.existsSync(tmpIndex)) {
      fs.rmSync(tmpIndex, { force: true });
    }
  }

  const fp = computeAppFingerprint(rootDir, { manifest });
  const record = {
    id,
    label: cleanLabel,
    createdAt: ts.toISOString(),
    commitSha,
    refName,
    appFingerprint: fp.full,
    appFingerprintShort: fp.short,
    auto: Boolean(opts.auto),
  };

  const items = readCheckpoints(rootDir, manifest);
  items.push(record);
  writeCheckpoints(rootDir, manifest, items);
  return record;
}

export function listCheckpoints(rootDir = process.cwd()) {
  const manifest = loadManifest(rootDir);
  return readCheckpoints(rootDir, manifest);
}

/**
 * 仅恢复 repos/app 到指定快照；恢复前先自动留兜底快照，绝不触碰 repos/e2e。
 */
export function restoreCheckpoint(rootDir = process.cwd(), id) {
  if (!id || !String(id).trim()) {
    throw new Error('请指定要恢复的快照 ID（可用 checkpoint list 查看）。');
  }
  const manifest = loadManifest(rootDir);
  const appDir = path.resolve(rootDir, manifest.repos.app.path);
  if (!fs.existsSync(appDir) || !fs.existsSync(path.join(appDir, '.git'))) {
    throw new Error('repos/app 尚未初始化为独立 Git 仓，无法恢复快照。');
  }

  const items = readCheckpoints(rootDir, manifest);
  const target = items.find((item) => item.id === id);
  if (!target) {
    throw new Error(`未找到快照 ID：${id}。请先运行 checkpoint list 查看可用快照。`);
  }

  // 确认 ref/commit 在 repos/app 中仍然有效
  runGit(appDir, ['cat-file', '-e', `${target.commitSha}^{commit}`]);

  // 恢复前强制留一份兜底快照，避免误操作不可逆
  const backup = saveCheckpoint(rootDir, `恢复前自动备份（目标：${target.label}）`, { auto: true });

  runGit(appDir, ['read-tree', '--reset', '-u', target.commitSha]);
  runGit(appDir, ['clean', '-fd', '-e', 'node_modules']);

  const afterFp = computeAppFingerprint(rootDir, { manifest });
  return {
    ok: true,
    restored: target,
    backup,
    afterFingerprint: afterFp,
  };
}

/**
 * 将本机已有项目安全复制到 repos/app（原目录保持不动），并记录来源到 .workspace/state.json。
 */
export function linkApp(rootDir = process.cwd(), sourcePath, opts = {}) {
  if (!sourcePath) {
    throw new Error('请提供已有项目路径：node scripts/workspace.mjs link-app <已有项目路径>');
  }
  const manifest = loadManifest(rootDir);
  const absSource = path.resolve(sourcePath);
  const appDir = path.resolve(rootDir, manifest.repos.app.path);

  if (!fs.existsSync(absSource) || !fs.statSync(absSource).isDirectory()) {
    throw new Error(`源项目目录不存在或不是文件夹：${absSource}`);
  }
  if (absSource === appDir) {
    throw new Error('源目录不能就是 repos/app 本身。');
  }
  const relToSrc = path.relative(absSource, appDir);
  if (relToSrc && !relToSrc.startsWith('..') && !path.isAbsolute(relToSrc)) {
    throw new Error('源目录不能包含 repos/app，避免递归复制。');
  }

  if (fs.existsSync(appDir)) {
    const entries = fs.readdirSync(appDir);
    if (entries.length > 0 && !opts.force) {
      throw new Error('repos/app 目录非空，为防止覆盖已有代码已中止；若确需覆盖请加 --force。');
    }
    if (opts.force) {
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  }

  fs.mkdirSync(path.dirname(appDir), { recursive: true });
  fs.cpSync(absSource, appDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => path.basename(src) !== '.DS_Store',
  });

  const sourceHadGit = fs.existsSync(path.join(absSource, '.git'));
  ensureInitialGitRepo(appDir, 'chore: link existing app into vibe-mono workspace');

  const fp = computeAppFingerprint(rootDir, { manifest });
  const statePath = getStatePath(rootDir, manifest);
  const existingState = readJsonSafe(statePath, { schemaVersion: 1 });
  const nextState = {
    ...existingState,
    schemaVersion: 1,
    linkedApp: {
      sourcePath: absSource,
      linkedAt: new Date().toISOString(),
      sourceHadGit,
      copiedTo: manifest.repos.app.path,
      initialFingerprint: fp.full,
    },
  };
  writeFileAtomic(statePath, `${JSON.stringify(nextState, null, 2)}\n`);

  return {
    ok: true,
    appDir,
    sourcePath: absSource,
    sourceHadGit,
    appFingerprint: fp,
    statePath,
  };
}

function formatDoctorText(res) {
  const lines = [];
  lines.push('=== vibe-mono 工作空间体检报告 ===');
  for (const c of res.checks) {
    lines.push(`[${c.level}] ${c.title}：${c.detail}`);
  }
  lines.push('');
  lines.push(`汇总：通过 ${res.summary.pass} 项 / 提示 ${res.summary.warn} 项 / 失败 ${res.summary.fail} 项`);

  if (res.aiTodo.length > 0) {
    lines.push('');
    lines.push('【AI 可代劳】');
    for (const item of res.aiTodo) {
      lines.push(`- ${item.title}：${item.action}`);
    }
  }
  if (res.userTodo.length > 0) {
    lines.push('');
    lines.push('【需本人操作】');
    for (const item of res.userTodo) {
      lines.push(`- ${item.title}：${item.action}`);
    }
  }
  return lines.join('\n');
}

function formatStatusText(res) {
  const lines = ['=== vibe-mono 工作空间状态 ==='];
  lines.push(
    res.appFingerprint.exists
      ? `业务仓指纹：${res.appFingerprint.short}（${res.appFingerprint.fileCount} 个业务文件）`
      : '业务仓指纹：repos/app 尚未接入'
  );
  lines.push(`护栏锁状态：${res.guardLock.ok ? '[PASS]' : '[WARN/FAIL]'} ${res.guardLock.reason}`);
  if (res.latestReport) {
    const matchText = res.latestReport.matchesCurrentApp ? '与当前代码一致' : '已过期（代码已变更）';
    lines.push(
      `最近验收：${res.latestReport.status}（指纹 ${res.latestReport.appFingerprintShort || '无'}，${matchText}）`
    );
  } else {
    lines.push('最近验收：尚无验收报告（reports/latest.json）');
  }
  lines.push(
    res.latestCheckpoint
      ? `最近快照：${res.latestCheckpoint.id}「${res.latestCheckpoint.label}」（共 ${res.checkpointCount} 个）`
      : '最近快照：尚无安全快照'
  );
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = { json: false, force: false, root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--json') flags.json = true;
    else if (token === '--force') flags.force = true;
    else if (token === '--root' && argv[i + 1]) flags.root = path.resolve(argv[++i]);
    else positional.push(token);
  }
  return { positional, flags };
}

function runCli() {
  const { positional, flags } = parseCliArgs(process.argv.slice(2));
  const cmd = positional[0] || 'doctor';

  try {
    if (cmd === 'doctor') {
      const res = runDoctor(flags.root);
      console.log(flags.json ? JSON.stringify(res, null, 2) : formatDoctorText(res));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'status') {
      const res = runStatus(flags.root);
      console.log(flags.json ? JSON.stringify(res, null, 2) : formatStatusText(res));
      return;
    }

    if (cmd === 'init-e2e') {
      const res = initE2e(flags.root);
      console.log(
        flags.json
          ? JSON.stringify(res, null, 2)
          : `[PASS] 已初始化独立护栏仓：${res.e2eDir}\n护栏锁已写入：${res.lock.lockPath}（hash=${res.lock.shortHash}）`
      );
      return;
    }

    if (cmd === 'link-app') {
      const res = linkApp(flags.root, positional[1], { force: flags.force });
      console.log(
        flags.json
          ? JSON.stringify(res, null, 2)
          : `[PASS] 已将项目安全复制到 repos/app（原目录未改动）\n初始指纹：${res.appFingerprint.short}`
      );
      return;
    }

    if (cmd === 'checkpoint') {
      const sub = positional[1];
      if (sub === 'save') {
        const label = positional.slice(2).join(' ') || '手动快照';
        const res = saveCheckpoint(flags.root, label);
        console.log(
          flags.json
            ? JSON.stringify(res, null, 2)
            : `[PASS] 已保存安全快照：${res.id}「${res.label}」（指纹 ${res.appFingerprintShort}）`
        );
        return;
      }
      if (sub === 'list') {
        const items = listCheckpoints(flags.root);
        if (flags.json) {
          console.log(JSON.stringify(items, null, 2));
        } else if (items.length === 0) {
          console.log('暂无历史安全快照。');
        } else {
          for (const item of [...items].reverse()) {
            const tag = item.auto ? ' [自动兜底]' : '';
            console.log(`- ${item.id}${tag}  ${item.label}  (${item.createdAt}, 指纹 ${item.appFingerprintShort})`);
          }
        }
        return;
      }
      if (sub === 'restore') {
        const res = restoreCheckpoint(flags.root, positional[2]);
        console.log(
          flags.json
            ? JSON.stringify(res, null, 2)
            : `[PASS] 已将 repos/app 恢复到 ${res.restored.id}「${res.restored.label}」\n恢复前已自动备份：${res.backup.id}\n独立护栏仓 repos/e2e 未受任何影响。`
        );
        return;
      }
      throw new Error('用法：checkpoint <save "标签" | list | restore <id>>');
    }

    throw new Error(`未知子命令：${cmd}。可选：doctor / status / init-e2e / link-app / checkpoint`);
  } catch (err) {
    if (flags.json) console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    else console.error(`[FAIL] ${err.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
