import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeAppFingerprint,
  verifyGuardLock,
  writeGuardLock,
} from '../scripts/fingerprint.mjs';
import { classifyFailure, runGuard } from '../scripts/guard-run.mjs';
import { initE2e } from '../scripts/workspace.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function setupTempProject() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-guard-'));
  fs.cpSync(path.join(REPO_ROOT, 'workspace.manifest.json'), path.join(ws, 'workspace.manifest.json'));
  fs.mkdirSync(path.join(ws, 'repos', 'app', 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'repos', 'app', 'src', 'index.js'), 'export const x = 1;\n');
  initE2e(ws);
  const specPath = path.join(ws, 'repos', 'e2e', 'specs', 'old.spec.mjs');
  fs.writeFileSync(specPath, 'export const oldGuard = true;\n');
  writeGuardLock(ws);
  return ws;
}

test('业务源码改一行指纹必变，node_modules 变更不影响指纹', () => {
  const ws = setupTempProject();
  try {
    const fp1 = computeAppFingerprint(ws);
    assert.equal(fp1.exists, true);
    assert.equal(fp1.short.length, 8);
    assert.equal(fp1.full.length, 64);

    fs.mkdirSync(path.join(ws, 'repos', 'app', 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'repos', 'app', 'node_modules', 'pkg', 'index.js'), 'ignored');
    const fpIgnore = computeAppFingerprint(ws);
    assert.equal(fpIgnore.full, fp1.full);

    fs.writeFileSync(path.join(ws, 'repos', 'app', 'src', 'index.js'), 'export const x = 2;\n');
    const fp2 = computeAppFingerprint(ws);
    assert.notEqual(fp2.full, fp1.full);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('护栏锁允许新增用例，拦截旧用例被修改或删除', () => {
  const ws = setupTempProject();
  try {
    // 新增未锁定用例允许
    fs.writeFileSync(path.join(ws, 'repos', 'e2e', 'specs', 'new.spec.mjs'), 'export const added = 1;\n');
    const addedCheck = verifyGuardLock(ws);
    assert.equal(addedCheck.ok, true);
    assert.equal(addedCheck.tampered, false);
    assert.deepEqual(addedCheck.added, ['new.spec.mjs']);

    // 修改旧用例必须拦截
    fs.writeFileSync(path.join(ws, 'repos', 'e2e', 'specs', 'old.spec.mjs'), 'export const oldGuard = false;\n');
    const modCheck = verifyGuardLock(ws);
    assert.equal(modCheck.ok, false);
    assert.equal(modCheck.tampered, true);
    assert.deepEqual(modCheck.modified, ['old.spec.mjs']);

    // 删除旧用例必须拦截
    fs.rmSync(path.join(ws, 'repos', 'e2e', 'specs', 'old.spec.mjs'));
    const delCheck = verifyGuardLock(ws);
    assert.equal(delCheck.ok, false);
    assert.equal(delCheck.tampered, true);
    assert.deepEqual(delCheck.deleted, ['old.spec.mjs']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('classifyFailure 优先把 expect 超时归为 assertion', () => {
  assert.equal(
    classifyFailure('Error: expect(locator).toBeVisible() failed\nTimeout 5000ms exceeded', 'timedOut'),
    'assertion'
  );
  assert.equal(classifyFailure('Error: page.goto: net::ERR_CONNECTION_REFUSED', 'failed'), 'script-or-env');
});

test('guard-run 严格执行三态裁决、证据检查与 HTML 报告生成', () => {
  const ws = setupTempProject();
  try {
    // 1. 无截图证据必须降级 unverified
    const noShotPath = path.join(ws, 'mock-no-shot.json');
    fs.writeFileSync(
      noShotPath,
      JSON.stringify({
        scenarios: [{ id: 'B-01', title: '首页加载', specFile: 'old.spec.mjs', status: 'passed', screenshots: [] }],
      })
    );
    const rNoShot = runGuard(ws, { mockResultsPath: noShotPath });
    assert.equal(rNoShot.status, 'unverified');
    assert.equal(rNoShot.summary.missingEvidence, 1);

    // 2. 空文件截图（0 字节）也必须降级 unverified
    const emptyShot = path.join(ws, 'repos', 'e2e', 'empty.png');
    fs.writeFileSync(emptyShot, '');
    const emptyShotJson = path.join(ws, 'mock-empty-shot.json');
    fs.writeFileSync(
      emptyShotJson,
      JSON.stringify({
        scenarios: [
          { id: 'B-01', title: '首页加载', specFile: 'old.spec.mjs', status: 'passed', screenshots: ['empty.png'] },
        ],
      })
    );
    assert.equal(runGuard(ws, { mockResultsPath: emptyShotJson }).status, 'unverified');

    // 3. 真实非空截图 + 锁完好 + 指纹一致 -> passed
    const realShot = path.join(ws, 'repos', 'e2e', 'home.png');
    fs.writeFileSync(realShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const passJson = path.join(ws, 'mock-pass.json');
    fs.writeFileSync(
      passJson,
      JSON.stringify({
        scenarios: [
          { id: 'B-01', title: '首页加载', specFile: 'old.spec.mjs', status: 'passed', screenshots: ['home.png'] },
          { id: 'B-02', title: '接口校验', specFile: 'new.spec.mjs', status: 'passed', visual: false, screenshots: [] },
        ],
      })
    );
    const rPass = runGuard(ws, { mockResultsPath: passJson });
    assert.equal(rPass.status, 'passed');
    assert.ok(fs.existsSync(rPass.jsonPath));
    assert.ok(fs.existsSync(rPass.htmlPath));
    const htmlPass = fs.readFileSync(rPass.htmlPath, 'utf8');
    assert.match(htmlPass, /绿灯通过/);
    assert.match(htmlPass, /禁止放宽断言/);
    assert.match(htmlPass, /本次新增行为用例（1）/);
    assert.match(htmlPass, /原有护栏回归用例（1）/);

    // 4. 运行中途源码被改必须降级 unverified
    const rMutated = runGuard(ws, {
      mockResultsPath: passJson,
      afterExecute: () => {
        fs.writeFileSync(path.join(ws, 'repos', 'app', 'src', 'index.js'), 'export const x = 999;\n');
      },
    });
    assert.equal(rMutated.status, 'unverified');

    // 5. 业务断言失败判 failed 并写明根因与禁止放宽印章
    const failJson = path.join(ws, 'mock-fail.json');
    fs.writeFileSync(
      failJson,
      JSON.stringify({
        scenarios: [
          {
            id: 'B-01',
            title: '保存按钮提示',
            specFile: 'old.spec.mjs',
            status: 'failed',
            screenshots: ['home.png'],
            error: 'expect(locator).toHaveText("已保存") 失败：实际显示为空',
          },
        ],
      })
    );
    const rFail = runGuard(ws, { mockResultsPath: failJson });
    assert.equal(rFail.status, 'failed');
    assert.equal(rFail.summary.assertionFailed, 1);
    const htmlFail = fs.readFileSync(rFail.htmlPath, 'utf8');
    assert.match(htmlFail, /业务断言失败/);
    assert.match(htmlFail, /禁止放宽断言/);

    // 6. 旧护栏被改后拒绝放行，直接判 unverified
    fs.writeFileSync(path.join(ws, 'repos', 'e2e', 'specs', 'old.spec.mjs'), '// altered');
    assert.equal(runGuard(ws, { mockResultsPath: passJson }).status, 'unverified');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
