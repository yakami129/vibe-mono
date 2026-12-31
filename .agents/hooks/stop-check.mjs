import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { computeAppFingerprint, loadManifest } from '../../scripts/fingerprint.mjs';
import {
  emitAllow,
  emitStopBlock,
  emitSystemMessage,
  findWorkspaceRoot,
  getStateDir,
  hashKey,
  isSubagentPayload,
  readJsonState,
  readStdinJson,
  writeJsonStateAtomic,
} from './lib/hook-utils.mjs';

const MAX_AUTO_FIX_ROUNDS = 2;
const MAX_STAGNANT_ROUNDS = 2;

function truncateOutput(text, limit = 600) {
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n...(输出已截断)`;
}

function main() {
  const payload = readStdinJson();
  if (isSubagentPayload(payload)) {
    emitAllow();
    return;
  }

  const rootDir = findWorkspaceRoot(payload.cwd || process.cwd());
  if (!rootDir) {
    emitAllow();
    return;
  }

  const manifest = loadManifest(rootDir);
  const appFp = computeAppFingerprint(rootDir, { manifest });
  if (!appFp.exists) {
    emitAllow();
    return;
  }

  const stateDir = getStateDir(rootDir);
  const sessionKey = hashKey(payload.session_id || 'default');
  const statePath = path.join(stateDir, `stop-${sessionKey}.json`);
  const state = readJsonState(statePath, {
    lastPassedFingerprint: null,
    lastFailedFingerprint: null,
    trippedFingerprint: null,
    failRounds: 0,
    stagnantRounds: 0,
  });

  // 当前指纹与上次通过完全一致，直接放行
  if (state.lastPassedFingerprint === appFp.full) {
    emitAllow();
    return;
  }

  // 已经针对完全相同的故障指纹熔断放行过，避免重复打扰
  if (state.trippedFingerprint === appFp.full) {
    emitAllow();
    return;
  }

  const pkgPath = path.join(appFp.appDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    writeJsonStateAtomic(statePath, {
      ...state,
      lastPassedFingerprint: appFp.full,
      failRounds: 0,
      stagnantRounds: 0,
      trippedFingerprint: null,
    });
    emitAllow();
    return;
  }

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    emitAllow();
    return;
  }

  // 只跑轻量静态检查（typecheck/check），不回退到完整 build，更不跑 E2E。
  const candidateScripts = Array.isArray(manifest.probe.quickCheckScripts)
    ? manifest.probe.quickCheckScripts
    : ['typecheck', 'check'];
  const scriptsToRun = candidateScripts.filter((name) => pkg?.scripts && typeof pkg.scripts[name] === 'string');

  if (scriptsToRun.length === 0) {
    writeJsonStateAtomic(statePath, {
      ...state,
      lastPassedFingerprint: appFp.full,
      failRounds: 0,
      stagnantRounds: 0,
      trippedFingerprint: null,
    });
    emitAllow();
    return;
  }

  const timeoutMs = Number(process.env.VIBE_MONO_STOP_CHECK_TIMEOUT_MS || 25000);
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

  for (const scriptName of scriptsToRun) {
    const res = spawnSync(npmBin, ['run', scriptName], {
      cwd: appFp.appDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env },
    });

    const failed = Boolean(res.error) || res.status !== 0;
    if (!failed) continue;

    const sameAsLast = state.lastFailedFingerprint === appFp.full;
    const failRounds = (state.failRounds || 0) + 1;
    const stagnantRounds = sameAsLast ? (state.stagnantRounds || 0) + 1 : 1;
    const detail = res.error
      ? res.error.code === 'ETIMEDOUT'
        ? `执行超时（>${timeoutMs}ms）`
        : res.error.message
      : truncateOutput(`${res.stderr || ''}\n${res.stdout || ''}`) || `退出码 ${res.status}`;

    // 熔断条件：连续 2 轮指纹无进展，或自动修复已超过 2 轮
    if (stagnantRounds >= MAX_STAGNANT_ROUNDS || failRounds > MAX_AUTO_FIX_ROUNDS) {
      const reasonKind =
        stagnantRounds >= MAX_STAGNANT_ROUNDS
          ? '连续 2 轮代码指纹无变化'
          : `已达到自动修复上限（${MAX_AUTO_FIX_ROUNDS} 轮）`;
      writeJsonStateAtomic(statePath, {
        lastPassedFingerprint: state.lastPassedFingerprint,
        lastFailedFingerprint: appFp.full,
        trippedFingerprint: appFp.full,
        failRounds: 0,
        stagnantRounds: 0,
        lastScript: scriptName,
      });
      emitSystemMessage(
        `【静态快检已熔断放行】repos/app 的 \`npm run ${scriptName}\` 仍未通过（${reasonKind}，指纹 ${appFp.short}）。请先查看下方卡点再决定下一步：\n${detail}`
      );
      return;
    }

    writeJsonStateAtomic(statePath, {
      lastPassedFingerprint: state.lastPassedFingerprint,
      lastFailedFingerprint: appFp.full,
      trippedFingerprint: null,
      failRounds,
      stagnantRounds,
      lastScript: scriptName,
    });
    emitStopBlock(
      `repos/app 的 \`npm run ${scriptName}\` 轻量静态检查未通过（第 ${failRounds}/${MAX_AUTO_FIX_ROUNDS} 轮自动修复，指纹 ${appFp.short}）。请先修复以下问题再结束本轮：\n${detail}`
    );
    return;
  }

  writeJsonStateAtomic(statePath, {
    lastPassedFingerprint: appFp.full,
    lastFailedFingerprint: null,
    trippedFingerprint: null,
    failRounds: 0,
    stagnantRounds: 0,
  });
  emitAllow();
}

main();
