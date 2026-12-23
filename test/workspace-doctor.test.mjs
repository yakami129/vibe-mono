import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  initE2e,
  linkApp,
  listCheckpoints,
  restoreCheckpoint,
  runDoctor,
  runStatus,
  saveCheckpoint,
} from '../scripts/workspace.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-ws-'));
  fs.cpSync(path.join(REPO_ROOT, 'workspace.manifest.json'), path.join(dir, 'workspace.manifest.json'));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'docs', 'behaviors.yaml'), path.join(dir, 'docs', 'behaviors.yaml'));
  fs.cpSync(path.join(REPO_ROOT, '.agents'), path.join(dir, '.agents'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, '.claude'), path.join(dir, '.claude'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, '.codex'), path.join(dir, '.codex'), { recursive: true });
  return dir;
}

test('模板仓运行 doctor 退出码为 0 并按责任分类', () => {
  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'workspace.mjs'), 'doctor'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.match(cli.stdout, /\[PASS\]/);
  assert.match(cli.stdout, /\[WARN\]/);
  assert.match(cli.stdout, /【AI 可代劳】/);
  assert.match(cli.stdout, /【需本人操作】/);
});

test('link-app 安全复制保留原目录，init-e2e 初始化独立护栏仓与锁', () => {
  const ws = makeTempWorkspace();
  const srcApp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-src-app-'));
  try {
    fs.writeFileSync(
      path.join(srcApp, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { dev: 'node index.js' } }, null, 2)
    );
    fs.writeFileSync(path.join(srcApp, 'index.js'), 'console.log("v1");\n');

    const linked = linkApp(ws, srcApp);
    assert.equal(linked.ok, true);
    assert.equal(linked.sourceHadGit, false);
    assert.equal(fs.existsSync(path.join(srcApp, '.git')), false, '原目录不应被初始化 .git');
    assert.equal(fs.existsSync(path.join(ws, 'repos', 'app', '.git')), true, '副本应拥有独立 .git');
    assert.equal(fs.existsSync(path.join(ws, '.workspace', 'state.json')), true);

    const e2e = initE2e(ws);
    assert.equal(e2e.ok, true);
    assert.equal(fs.existsSync(path.join(ws, 'repos', 'e2e', '.git')), true);
    assert.equal(fs.existsSync(path.join(ws, 'repos', 'e2e', 'playwright.config.mjs')), true);
    assert.equal(fs.existsSync(path.join(ws, '.workspace', 'guard.lock.json')), true);

    // 幂等再执行一次不应报错
    const e2eAgain = initE2e(ws);
    assert.equal(e2eAgain.ok, true);
    assert.equal(e2eAgain.created.length, 0);

    const status = runStatus(ws);
    assert.equal(status.appFingerprint.exists, true);
    assert.equal(status.guardLock.ok, true);
    assert.equal(status.linkedApp.sourcePath, path.resolve(srcApp));

    const doc = runDoctor(ws);
    assert.equal(doc.ok, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(srcApp, { recursive: true, force: true });
  }
});

test('checkpoint save/list/restore 只回滚 repos/app，绝不触碰 repos/e2e', () => {
  const ws = makeTempWorkspace();
  const srcApp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cp-src-'));
  try {
    fs.writeFileSync(path.join(srcApp, 'app.js'), 'export const version = "v1";\n');
    linkApp(ws, srcApp);
    initE2e(ws);

    const e2eSpecPath = path.join(ws, 'repos', 'e2e', 'specs', 'home.spec.mjs');
    const e2eOriginal = '// 护栏脚本内容\nconsole.log("guard-v1");\n';
    fs.writeFileSync(e2eSpecPath, e2eOriginal, 'utf8');

    const cp1 = saveCheckpoint(ws, '改版前稳定版');
    assert.ok(cp1.id.startsWith('cp-'));

    // 改动业务代码并新增未跟踪文件，同时改动 e2e 文件模拟独立演进
    fs.writeFileSync(path.join(ws, 'repos', 'app', 'app.js'), 'export const version = "v2-broken";\n');
    fs.writeFileSync(path.join(ws, 'repos', 'app', 'temp-extra.txt'), 'untracked-junk\n');
    const e2eUpdated = '// 护栏新增内容\nconsole.log("guard-v2");\n';
    fs.writeFileSync(e2eSpecPath, e2eUpdated, 'utf8');

    const restoreRes = restoreCheckpoint(ws, cp1.id);
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.backup.auto, true);

    // 验证 repos/app 已完整恢复且未跟踪垃圾文件被清掉
    assert.equal(
      fs.readFileSync(path.join(ws, 'repos', 'app', 'app.js'), 'utf8'),
      'export const version = "v1";\n'
    );
    assert.equal(fs.existsSync(path.join(ws, 'repos', 'app', 'temp-extra.txt')), false);

    // 验证 repos/e2e 毫发无损
    assert.equal(fs.readFileSync(e2eSpecPath, 'utf8'), e2eUpdated);

    const list = listCheckpoints(ws);
    assert.equal(list.length, 2);
    assert.equal(list[1].auto, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(srcApp, { recursive: true, force: true });
  }
});

test('旧护栏被篡改时 doctor 返回 FAIL 且退出码为 1', () => {
  const ws = makeTempWorkspace();
  try {
    initE2e(ws);
    const specFile = path.join(ws, 'repos', 'e2e', 'specs', 'core.spec.mjs');
    fs.writeFileSync(specFile, 'test("core", () => {});\n', 'utf8');
    initE2e(ws); // 写入包含 core.spec.mjs 的初始锁

    fs.writeFileSync(specFile, 'test("core", () => { /* tampered */ });\n', 'utf8');
    const doc = runDoctor(ws);
    assert.equal(doc.ok, false);
    assert.equal(doc.checks.find((c) => c.id === 'guard-lock').level, 'FAIL');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
