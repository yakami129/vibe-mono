import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLAUDE_SETTINGS_REL, CODEX_HOOKS_REL, MANIFEST_REL, syncHooks } from '../scripts/sync-hooks.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_SKILLS = ['setup', 'shape', 'build', 'verify', 'ship', 'rollback'];

test('仓库双端 Hook 配置与清单完全同步', () => {
  const res = syncHooks(REPO_ROOT, { check: true });
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.results.map((r) => r.status),
    ['ok', 'ok']
  );

  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync-hooks.mjs'), '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
});

test('sync-hooks 能检测漂移并在重跑后恢复一致', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-sync-'));
  try {
    const manifestSrc = path.join(REPO_ROOT, MANIFEST_REL);
    const manifestDst = path.join(tmpDir, MANIFEST_REL);
    fs.mkdirSync(path.dirname(manifestDst), { recursive: true });
    fs.copyFileSync(manifestSrc, manifestDst);

    // 缺失时 --check 应失败
    const missingCheck = syncHooks(tmpDir, { check: true });
    assert.equal(missingCheck.ok, false);
    assert.ok(missingCheck.results.every((r) => r.status === 'missing'));

    // 生成后应通过
    const gen = syncHooks(tmpDir, { check: false });
    assert.equal(gen.ok, true);
    assert.equal(syncHooks(tmpDir, { check: true }).ok, true);

    // 手动篡改 .codex/hooks.json 后应检测漂移
    const codexPath = path.join(tmpDir, CODEX_HOOKS_REL);
    fs.writeFileSync(codexPath, `${fs.readFileSync(codexPath, 'utf8')}\n`, 'utf8');
    const drift = syncHooks(tmpDir, { check: true });
    assert.equal(drift.ok, false);
    assert.equal(drift.results.find((r) => r.target === CODEX_HOOKS_REL).status, 'drift');
    assert.equal(drift.results.find((r) => r.target === CLAUDE_SETTINGS_REL).status, 'ok');

    const cliFail = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'sync-hooks.mjs'), '--check', '--root', tmpDir],
      { encoding: 'utf8' }
    );
    assert.equal(cliFail.status, 1);

    // 重新同步恢复
    syncHooks(tmpDir, { check: false });
    assert.equal(syncHooks(tmpDir, { check: true }).ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AGENTS.md 与 6 个主技能满足行数与显式调用约束', () => {
  const agentsContent = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  assert.ok(agentsContent.trim().split(/\r?\n/).length <= 120, 'AGENTS.md 不得超过 120 行');

  const claudeContent = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
  assert.ok(claudeContent.includes('AGENTS.md'), 'CLAUDE.md 必须指向 AGENTS.md');
  assert.ok(claudeContent.trim().split(/\r?\n/).length <= 20, 'CLAUDE.md 必须保持极短指针');

  for (const name of MAIN_SKILLS) {
    const skillPath = path.join(REPO_ROOT, '.agents', 'skills', name, 'SKILL.md');
    const openaiPath = path.join(REPO_ROOT, '.agents', 'skills', name, 'agents', 'openai.yaml');
    assert.ok(fs.existsSync(skillPath), `缺少 ${skillPath}`);
    assert.ok(fs.existsSync(openaiPath), `缺少 ${openaiPath}`);

    const skillText = fs.readFileSync(skillPath, 'utf8');
    assert.ok(skillText.trim().split(/\r?\n/).length <= 120, `${name}/SKILL.md 不得超过 120 行`);
    assert.match(skillText, /^---\n[\s\S]*disable-model-invocation:\s*true[\s\S]*\n---/m);
    assert.match(skillText, /^description:\s*.+/m);

    const openaiText = fs.readFileSync(openaiPath, 'utf8');
    assert.match(openaiText, /allow_implicit_invocation:\s*false/);
  }
});

test('仓库不含内部仓库名或个人路径', () => {
  const forbidden = ['infcode' + '-mono', '/Users/' + 'alan'];
  const skipDirs = new Set(['.git', 'node_modules', 'repos', 'reports']);

  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(full);
      } else if (entry.isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        for (const token of forbidden) {
          assert.equal(text.includes(token), false, `${path.relative(REPO_ROOT, full)} 不应包含敏感或内部字样`);
        }
      }
    }
  }

  scan(REPO_ROOT);
});
