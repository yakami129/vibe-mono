import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeAppFingerprint, writeGuardLock } from '../scripts/fingerprint.mjs';
import { initE2e } from '../scripts/workspace.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_DIR = path.join(REPO_ROOT, '.agents', 'hooks');

function runHook(scriptName, payload, { cwd, env = {} } = {}) {
  const res = spawnSync(process.execPath, [path.join(HOOKS_DIR, scriptName)], {
    cwd,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  const stdout = (res.stdout || '').trim();
  const json = stdout ? JSON.parse(stdout) : null;
  return { status: res.status, stdout, stderr: res.stderr || '', json };
}

function makeHookWorkspace() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hooks-'));
  fs.cpSync(path.join(REPO_ROOT, 'workspace.manifest.json'), path.join(ws, 'workspace.manifest.json'));
  fs.cpSync(path.join(REPO_ROOT, '.agents', 'skills'), path.join(ws, '.agents', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'repos', 'app', 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'repos', 'app', 'src', 'index.js'), 'export const v = 1;\n');
  initE2e(ws);
  fs.writeFileSync(path.join(ws, 'repos', 'e2e', 'specs', 'login.spec.mjs'), 'export const locked = 1;\n');
  writeGuardLock(ws);
  return ws;
}

test('session-doctor 在主会话注入画像与极简原则，跳过子代理', () => {
  const ws = makeHookWorkspace();
  try {
    const mainRes = runHook('session-doctor.mjs', { cwd: ws, session_id: 's1' }, { cwd: ws });
    assert.equal(mainRes.status, 0);
    assert.equal(mainRes.json?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(mainRes.json.hookSpecificOutput.additionalContext, /vibe-mono 工作空间画像/);
    assert.match(mainRes.json.hookSpecificOutput.additionalContext, /极简实现原则/);

    const subRes = runHook('session-doctor.mjs', { cwd: ws, agent_id: 'sub-1' }, { cwd: ws });
    assert.equal(subRes.status, 0);
    assert.equal(subRes.json, null);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('guard-lock 拦截旧护栏改删，放行业务文件、新增用例与显式授权', () => {
  const ws = makeHookWorkspace();
  try {
    const lockedPath = path.join(ws, 'repos', 'e2e', 'specs', 'login.spec.mjs');

    // Claude Edit 命中旧护栏 -> deny
    const denyEdit = runHook(
      'guard-lock.mjs',
      { cwd: ws, tool_name: 'Edit', tool_input: { file_path: lockedPath } },
      { cwd: ws }
    );
    assert.equal(denyEdit.json?.hookSpecificOutput?.permissionDecision, 'deny');

    // Codex apply_patch 命中旧护栏 -> deny
    const denyPatch = runHook(
      'guard-lock.mjs',
      {
        cwd: ws,
        tool_name: 'apply_patch',
        tool_input: { input: '*** Begin Patch\n*** Update File: repos/e2e/specs/login.spec.mjs\n*** End Patch' },
      },
      { cwd: ws }
    );
    assert.equal(denyPatch.json?.hookSpecificOutput?.permissionDecision, 'deny');

    // Bash 删除整个 specs 目录或重定向覆盖 -> deny
    const denyRm = runHook(
      'guard-lock.mjs',
      { cwd: ws, tool_name: 'Bash', tool_input: { command: 'rm -rf repos/e2e/specs' } },
      { cwd: ws }
    );
    assert.equal(denyRm.json?.hookSpecificOutput?.permissionDecision, 'deny');

    const denyCdSed = runHook(
      'guard-lock.mjs',
      { cwd: ws, tool_name: 'Bash', tool_input: { command: "cd repos/e2e/specs && sed -i '' 's/1/2/' login.spec.mjs" } },
      { cwd: ws }
    );
    assert.equal(denyCdSed.json?.hookSpecificOutput?.permissionDecision, 'deny');

    // 修改业务代码 -> allow
    const allowApp = runHook(
      'guard-lock.mjs',
      { cwd: ws, tool_name: 'Write', tool_input: { file_path: path.join(ws, 'repos', 'app', 'src', 'index.js') } },
      { cwd: ws }
    );
    assert.equal(allowApp.json, null);

    // 新建未锁定用例 -> allow
    const allowNewSpec = runHook(
      'guard-lock.mjs',
      { cwd: ws, tool_name: 'Write', tool_input: { file_path: path.join(ws, 'repos', 'e2e', 'specs', 'new.spec.mjs') } },
      { cwd: ws }
    );
    assert.equal(allowNewSpec.json, null);

    // 显式携带授权环境变量 -> allow
    const allowAuth = runHook(
      'guard-lock.mjs',
      { cwd: ws, tool_name: 'Edit', tool_input: { file_path: lockedPath } },
      { cwd: ws, env: { VIBE_MONO_ALLOW_GUARD_UPDATE: '1' } }
    );
    assert.equal(allowAuth.json, null);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('stop-check 实现连续 2 轮无进展熔断与最多 2 轮自修熔断', () => {
  const ws = makeHookWorkspace();
  try {
    fs.writeFileSync(
      path.join(ws, 'repos', 'app', 'package.json'),
      JSON.stringify({ name: 'app', scripts: { typecheck: 'node check.js' } }, null, 2)
    );
    fs.writeFileSync(path.join(ws, 'repos', 'app', 'check.js'), 'console.error("fail-1"); process.exit(1);\n');

    // 场景 A：指纹连续 2 轮无变化 -> 第 1 轮 block，第 2 轮立即熔断放行
    const stagnant1 = runHook('stop-check.mjs', { cwd: ws, session_id: 'sess-stagnant' }, { cwd: ws });
    assert.equal(stagnant1.json?.decision, 'block');
    const stagnant2 = runHook('stop-check.mjs', { cwd: ws, session_id: 'sess-stagnant' }, { cwd: ws });
    assert.ok(stagnant2.json?.systemMessage, '连续 2 轮指纹无进展应熔断放行');
    assert.match(stagnant2.json.systemMessage, /熔断放行/);

    // 场景 B：每轮都改了代码（指纹 A -> B -> C），最多 2 轮自动修复，第 3 轮熔断放行
    const p1 = runHook('stop-check.mjs', { cwd: ws, session_id: 'sess-rounds' }, { cwd: ws });
    assert.equal(p1.json?.decision, 'block');

    fs.writeFileSync(path.join(ws, 'repos', 'app', 'check.js'), 'console.error("fail-2"); process.exit(1);\n');
    const p2 = runHook('stop-check.mjs', { cwd: ws, session_id: 'sess-rounds' }, { cwd: ws });
    assert.equal(p2.json?.decision, 'block');

    fs.writeFileSync(path.join(ws, 'repos', 'app', 'check.js'), 'console.error("fail-3"); process.exit(1);\n');
    const p3 = runHook('stop-check.mjs', { cwd: ws, session_id: 'sess-rounds' }, { cwd: ws });
    assert.ok(p3.json?.systemMessage, '超过 2 轮自动修复应熔断放行');
    assert.match(p3.json.systemMessage, /上限/);

    // 场景 C：修好后应放行且无阻断
    fs.writeFileSync(path.join(ws, 'repos', 'app', 'check.js'), 'process.exit(0);\n');
    const okRes = runHook('stop-check.mjs', { cwd: ws, session_id: 'sess-rounds' }, { cwd: ws });
    assert.equal(okRes.json, null);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('stop-check 只跑轻量静态检查，没有 typecheck/check 时不回退执行 build', () => {
  const ws = makeHookWorkspace();
  try {
    fs.writeFileSync(
      path.join(ws, 'repos', 'app', 'package.json'),
      JSON.stringify({ name: 'app', scripts: { build: 'node -e "process.exit(1)"' } }, null, 2)
    );
    const res = runHook('stop-check.mjs', { cwd: ws, session_id: 'sess-build-only' }, { cwd: ws });
    assert.equal(res.json, null, '只有 build 脚本时应直接放行，不执行完整构建');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('deploy-gate 拦截未验/失败/过期指纹部署，放行 dry-run 与同指纹全绿部署', () => {
  const ws = makeHookWorkspace();
  try {
    // 演练模式与普通命令放行
    assert.equal(
      runHook('deploy-gate.mjs', { cwd: ws, tool_input: { command: 'vercel --prod --dry-run' } }, { cwd: ws }).json,
      null
    );
    assert.equal(
      runHook('deploy-gate.mjs', { cwd: ws, tool_input: { command: 'git push --dry-run origin main' } }, { cwd: ws })
        .json,
      null
    );
    assert.equal(
      runHook('deploy-gate.mjs', { cwd: ws, tool_input: { command: 'echo "git push origin main"' } }, { cwd: ws }).json,
      null
    );

    // 无验收报告 -> deny
    const noReport = runHook(
      'deploy-gate.mjs',
      { cwd: ws, tool_input: { command: 'vercel --prod' } },
      { cwd: ws }
    );
    assert.equal(noReport.json?.hookSpecificOutput?.permissionDecision, 'deny');

    // 验收未通过 -> deny
    const fp = computeAppFingerprint(ws);
    fs.mkdirSync(path.join(ws, 'reports'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'reports', 'latest.json'),
      JSON.stringify({ status: 'failed', appFingerprint: fp.full, appFingerprintShort: fp.short })
    );
    const failedGate = runHook(
      'deploy-gate.mjs',
      { cwd: ws, tool_input: { command: 'wrangler deploy' } },
      { cwd: ws }
    );
    assert.equal(failedGate.json?.hookSpecificOutput?.permissionDecision, 'deny');

    // 同指纹全绿 -> allow
    fs.writeFileSync(
      path.join(ws, 'reports', 'latest.json'),
      JSON.stringify({ status: 'passed', appFingerprint: fp.full, appFingerprintShort: fp.short })
    );
    assert.equal(
      runHook('deploy-gate.mjs', { cwd: ws, tool_input: { command: 'vercel --prod' } }, { cwd: ws }).json,
      null
    );
    assert.equal(
      runHook('deploy-gate.mjs', { cwd: ws, tool_input: { command: 'git push origin main' } }, { cwd: ws }).json,
      null
    );

    // 验收后改一行业务代码导致指纹过期 -> deny
    fs.writeFileSync(path.join(ws, 'repos', 'app', 'src', 'index.js'), 'export const v = 2;\n');
    const staleGate = runHook(
      'deploy-gate.mjs',
      { cwd: ws, tool_input: { command: 'netlify deploy --prod' } },
      { cwd: ws }
    );
    assert.equal(staleGate.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(staleGate.json.hookSpecificOutput.permissionDecisionReason, /指纹/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
