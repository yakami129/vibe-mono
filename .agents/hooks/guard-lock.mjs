import fs from 'node:fs';
import path from 'node:path';
import { getGuardLockPath, loadManifest } from '../../scripts/fingerprint.mjs';
import {
  emitAllow,
  emitPreToolDeny,
  extractTargetPaths,
  findWorkspaceRoot,
  readStdinJson,
} from './lib/hook-utils.mjs';

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function isSameOrAncestor(ancestorDir, targetPath) {
  const normAnc = path.resolve(ancestorDir);
  const normTarget = path.resolve(targetPath);
  if (normAnc === normTarget) return true;
  const rel = path.relative(normAnc, normTarget);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function main() {
  if (process.env.VIBE_MONO_ALLOW_GUARD_UPDATE === '1') {
    emitAllow();
    return;
  }

  const payload = readStdinJson();
  const baseCwd = payload.cwd || process.cwd();
  const rootDir = findWorkspaceRoot(baseCwd);
  if (!rootDir) {
    emitAllow();
    return;
  }

  const manifest = loadManifest(rootDir);
  const lockPath = getGuardLockPath(rootDir, manifest);
  if (!fs.existsSync(lockPath)) {
    emitAllow();
    return;
  }

  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    emitPreToolDeny('护栏锁文件 .workspace/guard.lock.json 已损坏，为防止误改旧护栏已拦截写入。请先核查锁文件。');
    return;
  }

  const lockedFiles = lock && typeof lock.files === 'object' && lock.files ? Object.keys(lock.files) : [];
  if (lockedFiles.length === 0) {
    emitAllow();
    return;
  }

  const e2eDir = path.resolve(rootDir, manifest.repos.e2e.path);
  const specsDir = path.resolve(e2eDir, manifest.repos.e2e.specsDir || 'specs');
  const lockedSet = new Set(lockedFiles.map((f) => toPosix(f)));
  const lockedAbsPaths = lockedFiles.map((f) => path.resolve(specsDir, f));

  const targets = extractTargetPaths(payload, baseCwd);
  for (const item of targets) {
    const absTarget = path.resolve(item.path);

    // 1. 直接命中某个已锁定旧护栏文件
    const relToSpecs = toPosix(path.relative(specsDir, absTarget));
    if (relToSpecs && !relToSpecs.startsWith('..') && !path.isAbsolute(relToSpecs) && lockedSet.has(relToSpecs)) {
      emitPreToolDeny(
        `开发态禁止修改已锁定旧护栏（${manifest.repos.e2e.path}/${manifest.repos.e2e.specsDir || 'specs'}/${relToSpecs}），请修复 repos/app 业务代码或走用户授权更新流程（由用户显式设置 VIBE_MONO_ALLOW_GUARD_UPDATE=1）。`
      );
      return;
    }

    // 2. 破坏性命令试图删改整个护栏目录或包含已锁定用例的父目录
    if (item.destructive && lockedAbsPaths.some((p) => isSameOrAncestor(absTarget, p))) {
      emitPreToolDeny(
        `开发态禁止删除或移动包含已锁定旧护栏的目录（${toPosix(path.relative(rootDir, absTarget) || absTarget)}）。请修复业务代码或联系用户确认授权。`
      );
      return;
    }
  }

  emitAllow();
}

main();
