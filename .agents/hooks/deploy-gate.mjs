import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAppFingerprint, loadManifest, verifyGuardLock } from '../../scripts/fingerprint.mjs';
import {
  emitAllow,
  emitPreToolDeny,
  findWorkspaceRoot,
  readStdinJson,
  splitShellSegments,
} from './lib/hook-utils.mjs';

function tokenize(segment) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return tokens;
}

function hasDryRunFlag(args) {
  return args.some((a) => a === '--dry-run' || a === '-n' || a === '--dryrun');
}

/**
 * 识别生产发布或远程推送命令（自动放行 --dry-run / -n 演练与 echo/printf 打印）。
 */
export function detectProductionDeployCommand(command = '', customProdCommands = []) {
  const segments = splitShellSegments(command);
  const customList = customProdCommands
    .map((c) => String(c || '').trim())
    .filter(Boolean);

  for (const seg of segments) {
    const tokens = tokenize(seg);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx++;
    }
    if (idx >= tokens.length) continue;

    const bin = path.basename(tokens[idx]);
    const args = tokens.slice(idx + 1);

    // 打印语句不视为真实发布
    if (bin === 'echo' || bin === 'printf') continue;

    // 显式演练参数直接放行
    if (hasDryRunFlag(args)) continue;

    // 自定义发布命令匹配
    const normalizedSeg = tokens.slice(idx).join(' ');
    for (const customCmd of customList) {
      if (normalizedSeg === customCmd || normalizedSeg.startsWith(`${customCmd} `)) {
        return { matched: true, label: `自定义发布命令（${customCmd}）`, segment: seg };
      }
    }

    if (bin === 'vercel' && args.some((a) => a === '--prod' || a === '--production')) {
      return { matched: true, label: 'Vercel 生产发布（vercel --prod）', segment: seg };
    }
    if (
      bin === 'wrangler' &&
      (args[0] === 'deploy' || args[0] === 'publish' || (args[0] === 'pages' && args[1] === 'deploy'))
    ) {
      return { matched: true, label: 'Cloudflare 发布（wrangler deploy）', segment: seg };
    }
    if (bin === 'netlify' && args[0] === 'deploy' && args.some((a) => a === '--prod')) {
      return { matched: true, label: 'Netlify 生产发布（netlify deploy --prod）', segment: seg };
    }
    if (bin === 'git' && args[0] === 'push') {
      return { matched: true, label: 'Git 远程推送（git push）', segment: seg };
    }
    if ((bin === 'fly' || bin === 'flyctl') && args[0] === 'deploy') {
      return { matched: true, label: 'Fly.io 发布（fly deploy）', segment: seg };
    }
    if (bin === 'firebase' && args[0] === 'deploy') {
      return { matched: true, label: 'Firebase 发布（firebase deploy）', segment: seg };
    }
    if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && args[0] === 'publish') {
      return { matched: true, label: `${bin} 包发布（${bin} publish）`, segment: seg };
    }
  }

  return { matched: false, label: null, segment: null };
}

function main() {
  const payload = readStdinJson();
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const command =
    typeof input.command === 'string'
      ? input.command
      : typeof input.cmd === 'string'
        ? input.cmd
        : '';

  if (!command) {
    emitAllow();
    return;
  }

  const rootDir = findWorkspaceRoot(payload.cwd || process.cwd());
  if (!rootDir) {
    emitAllow();
    return;
  }

  const manifest = loadManifest(rootDir);
  const customProdCommands = Object.values(manifest.deploy?.channels || {})
    .map((ch) => ch?.prodCommand)
    .filter(Boolean);

  const detection = detectProductionDeployCommand(command, customProdCommands);
  if (!detection.matched) {
    emitAllow();
    return;
  }

  // 1. 校验报告是否存在
  const reportPath = path.resolve(rootDir, manifest.paths.latestReportJson || 'reports/latest.json');
  if (!fs.existsSync(reportPath)) {
    emitPreToolDeny(
      `已拦截「${detection.label}」：尚未找到验收报告（reports/latest.json）。请先完成独立验收（/verify 或 node scripts/guard-run.mjs）并拿到全绿结果。`
    );
    return;
  }

  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch {
    emitPreToolDeny(`已拦截「${detection.label}」：验收报告 reports/latest.json 损坏无法解析，请重新运行验收。`);
    return;
  }

  // 2. 校验结论是否为 passed
  if (report.status !== 'passed') {
    emitPreToolDeny(
      `已拦截「${detection.label}」：最近一次验收结论为「${report.status || '未知'}」，并非全绿 passed。请修复问题并重新验收后再发布。`
    );
    return;
  }

  // 3. 实时重算 repos/app 指纹并与报告核对
  const liveFp = computeAppFingerprint(rootDir, { manifest });
  if (!liveFp.exists || !report.appFingerprint || report.appFingerprint !== liveFp.full) {
    const reportShort = report.appFingerprint ? report.appFingerprint.slice(0, 8) : '无';
    emitPreToolDeny(
      `已拦截「${detection.label}」：当前业务仓源码指纹（${liveFp.short || '无'}）与验收通过时的指纹（${reportShort}）不一致，说明验收后代码已变动。请重新验收后再发布。`
    );
    return;
  }

  // 4. 核对护栏锁未遭篡改
  const lock = verifyGuardLock(rootDir, { manifest });
  if (!lock.ok) {
    emitPreToolDeny(`已拦截「${detection.label}」：护栏锁校验未通过（${lock.reason}）。请先核实护栏状态。`);
    return;
  }

  emitAllow();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
