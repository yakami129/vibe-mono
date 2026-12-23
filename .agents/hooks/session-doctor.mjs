import fs from 'node:fs';
import path from 'node:path';
import { computeAppFingerprint, loadManifest, verifyGuardLock } from '../../scripts/fingerprint.mjs';
import {
  emitAllow,
  emitSessionContext,
  findWorkspaceRoot,
  isSubagentPayload,
  readStdinJson,
} from './lib/hook-utils.mjs';

function loadKeepItSimpleSummary(rootDir) {
  const skillPath = path.join(rootDir, '.agents', 'skills', '_internal', 'keep-it-simple', 'SKILL.md');
  if (!fs.existsSync(skillPath)) return '';
  const raw = fs.readFileSync(skillPath, 'utf8');
  const withoutFrontmatter = raw.replace(/^---[\s\S]*?---\s*/, '').trim();
  const lines = withoutFrontmatter.split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines.slice(0, 10).join('\n');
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
  const e2eDir = path.resolve(rootDir, manifest.repos.e2e.path);
  const lock = verifyGuardLock(rootDir, { manifest });
  const reportPath = path.resolve(rootDir, manifest.paths.latestReportJson);

  let reportLine = '最近验收：暂无报告（reports/latest.json）';
  if (fs.existsSync(reportPath)) {
    try {
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      const fresh = appFp.exists && report.appFingerprint && report.appFingerprint === appFp.full;
      reportLine = `最近验收：${report.status}（指纹 ${report.appFingerprintShort || '无'}，${fresh ? '与当前代码一致' : '已过期'}）`;
    } catch {
      reportLine = '最近验收：reports/latest.json 解析失败';
    }
  }

  const parts = [
    '【vibe-mono 工作空间画像】',
    `- 业务仓（repos/app）：${appFp.exists ? `已接入（指纹 ${appFp.short}，${appFp.fileCount} 个文件）` : '尚未接入（可运行 /setup）'}`,
    `- 护栏仓（repos/e2e）：${fs.existsSync(e2eDir) ? (lock.tampered ? '警告：已锁定旧护栏被改动！' : '已就绪，护栏锁完好') : '尚未初始化'}`,
    `- ${reportLine}`,
    '- 四条铁律：物理双仓隔离 / 禁止改旧护栏 / 断言失败禁放宽测试 / 发布必须同指纹绿灯且人工确认。',
  ];

  const simpleRules = loadKeepItSimpleSummary(rootDir);
  if (simpleRules) {
    parts.push('', '【极简实现原则】', simpleRules);
  }

  emitSessionContext(parts.join('\n'));
}

main();
