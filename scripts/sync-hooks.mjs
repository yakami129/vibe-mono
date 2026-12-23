import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_REL = '.agents/hooks.manifest.json';
export const CLAUDE_SETTINGS_REL = '.claude/settings.json';
export const CODEX_HOOKS_REL = '.codex/hooks.json';

export function loadHooksManifest(rootDir = process.cwd()) {
  const manifestPath = path.join(rootDir, MANIFEST_REL);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`缺少 Hooks 清单文件：${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest.hooks)) {
    throw new Error(`${MANIFEST_REL} 缺少有效的 hooks 数组`);
  }
  return manifest;
}

function groupByEvent(manifest, mode) {
  const grouped = {};
  for (const item of manifest.hooks) {
    const event = item.event;
    if (!grouped[event]) grouped[event] = [];
    const matcher = mode === 'claude' ? item.claudeMatcher : item.codexMatcher;
    const command =
      mode === 'claude'
        ? `node "\${CLAUDE_PROJECT_DIR:-.}/.agents/hooks/${item.script}"`
        : `node .agents/hooks/${item.script}`;

    const hookDef = { type: 'command', command };
    if (typeof item.timeout === 'number' && item.timeout > 0) {
      hookDef.timeout = item.timeout;
    }
    if (mode === 'codex' && item.statusMessage) {
      hookDef.statusMessage = item.statusMessage;
    }

    const rule = {};
    if (matcher) {
      rule.matcher = matcher;
    }
    rule.hooks = [hookDef];
    grouped[event].push(rule);
  }
  return grouped;
}

export function compileClaudeSettings(manifest) {
  return {
    hooks: groupByEvent(manifest, 'claude'),
  };
}

export function compileCodexHooks(manifest) {
  return {
    hooks: groupByEvent(manifest, 'codex'),
  };
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * 从 .agents/hooks.manifest.json 编译生成（或校验）Claude Code 与 Codex 双端配置。
 */
export function syncHooks(rootDir = process.cwd(), { check = false } = {}) {
  const manifest = loadHooksManifest(rootDir);
  const targets = [
    {
      target: CLAUDE_SETTINGS_REL,
      path: path.join(rootDir, CLAUDE_SETTINGS_REL),
      expected: `${JSON.stringify(compileClaudeSettings(manifest), null, 2)}\n`,
    },
    {
      target: CODEX_HOOKS_REL,
      path: path.join(rootDir, CODEX_HOOKS_REL),
      expected: `${JSON.stringify(compileCodexHooks(manifest), null, 2)}\n`,
    },
  ];

  const results = [];
  let ok = true;

  for (const item of targets) {
    const exists = fs.existsSync(item.path);
    const actual = exists ? fs.readFileSync(item.path, 'utf8') : null;
    if (check) {
      if (!exists) {
        ok = false;
        results.push({ target: item.target, path: item.path, status: 'missing' });
      } else if (actual !== item.expected) {
        ok = false;
        results.push({ target: item.target, path: item.path, status: 'drift' });
      } else {
        results.push({ target: item.target, path: item.path, status: 'ok' });
      }
    } else {
      if (actual === item.expected) {
        results.push({ target: item.target, path: item.path, status: 'ok' });
      } else {
        writeAtomic(item.path, item.expected);
        results.push({ target: item.target, path: item.path, status: 'written' });
      }
    }
  }

  return { ok, check, manifestPath: path.join(rootDir, MANIFEST_REL), results };
}

function parseCliArgs(argv) {
  const args = { check: false, json: false, root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--check') args.check = true;
    else if (token === '--json') args.json = true;
    else if (token === '--root' && argv[i + 1]) args.root = path.resolve(argv[++i]);
  }
  return args;
}

function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const res = syncHooks(args.root, { check: args.check });

  if (args.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (args.check) {
    for (const r of res.results) {
      if (r.status === 'ok') console.log(`[PASS] ${r.target} 与清单完全一致`);
      else if (r.status === 'missing') console.log(`[FAIL] ${r.target} 缺失，请运行 node scripts/sync-hooks.mjs`);
      else console.log(`[FAIL] ${r.target} 与清单存在漂移，请运行 node scripts/sync-hooks.mjs`);
    }
  } else {
    for (const r of res.results) {
      console.log(`[SYNC] ${r.target} -> ${r.status === 'written' ? '已重新生成' : '已是最新'}`);
    }
  }

  if (!res.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
