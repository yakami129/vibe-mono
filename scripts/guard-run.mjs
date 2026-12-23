import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeAppFingerprint,
  loadManifest,
  verifyGuardLock,
  writeFileAtomic,
} from './fingerprint.mjs';

const ASSERTION_PATTERNS = [
  /expect\s*\(/i,
  /AssertionError/i,
  /\btoBeVisible\b/,
  /\btoHaveText\b/,
  /\btoContain\b/,
  /\btoEqual\b/,
  /\btoBe\(/,
  /\btoHaveCount\b/,
  /\btoHaveURL\b/,
  /断言/,
];

const ENV_OR_SCRIPT_PATTERNS = [
  /ECONNREFUSED/i,
  /ERR_CONNECTION_REFUSED/i,
  /ENOTFOUND/i,
  /net::ERR_/i,
  /Executable doesn't exist/i,
  /browserType\.launch/i,
  /Target page, context or browser has been closed/i,
  /Cannot find module/i,
  /\bSyntaxError\b/,
  /\bReferenceError\b/,
  /is not a function/i,
  /\btimedOut\b/i,
  /\bTimeout\b/,
  /command not found/i,
];

/**
 * 失败归因分诊：优先识别断言失败（避免 Playwright expect 超时误判成环境问题）。
 */
export function classifyFailure(errorText = '', status = 'failed') {
  const text = String(errorText || '');
  for (const re of ASSERTION_PATTERNS) {
    if (re.test(text)) return 'assertion';
  }
  if (status === 'timedOut') return 'script-or-env';
  for (const re of ENV_OR_SCRIPT_PATTERNS) {
    if (re.test(text)) return 'script-or-env';
  }
  return 'assertion';
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeSpecRel(specFile, e2eDir, specsDirName) {
  if (!specFile) return '';
  let rel = String(specFile).replace(/\\/g, '/');
  if (path.isAbsolute(specFile)) {
    const specsAbs = path.join(e2eDir, specsDirName);
    rel = path.relative(specsAbs, specFile).replace(/\\/g, '/');
  } else {
    const prefix = `${specsDirName.replace(/\\/g, '/')}/`;
    if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
  }
  return rel.replace(/^\.\//, '');
}

function collectPlaywrightSuites(suites, out = []) {
  for (const suite of suites || []) {
    for (const spec of suite.specs || []) {
      const specFile = spec.file || suite.file || '';
      const tests = spec.tests || [];
      for (const test of tests) {
        const lastResult = Array.isArray(test.results) && test.results.length > 0
          ? test.results[test.results.length - 1]
          : {};
        const statusRaw = lastResult.status || (spec.ok ? 'passed' : 'failed');
        const status = statusRaw === 'passed' ? 'passed' : statusRaw === 'timedOut' ? 'timedOut' : 'failed';
        const screenshots = (lastResult.attachments || [])
          .filter((a) => a && a.path && (/image/i.test(a.contentType || '') || /screenshot/i.test(a.name || '')))
          .map((a) => a.path);
        const errorText =
          lastResult.error?.message ||
          (Array.isArray(lastResult.errors) ? lastResult.errors.map((e) => e.message || String(e)).join('\n') : '');
        const visual = !/\[no-visual\]/i.test(`${suite.title || ''} ${spec.title || ''}`);
        out.push({
          id: spec.id || `${specFile}:${spec.title}`,
          title: [suite.title, spec.title].filter(Boolean).join(' / ') || spec.title || '未命名用例',
          specFile,
          status,
          visual,
          screenshots,
          error: errorText,
          durationMs: Number(lastResult.duration || 0),
        });
      }
    }
    if (Array.isArray(suite.suites)) {
      collectPlaywrightSuites(suite.suites, out);
    }
  }
  return out;
}

function parseResultsJson(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw.scenarios)) {
    return raw.scenarios.map((s, idx) => ({
      id: s.id || `S-${idx + 1}`,
      title: s.title || s.name || `场景 ${idx + 1}`,
      specFile: s.specFile || s.file || '',
      status: s.status === 'passed' ? 'passed' : s.status === 'timedOut' ? 'timedOut' : 'failed',
      visual: s.visual === false ? false : true,
      screenshots: Array.isArray(s.screenshots)
        ? s.screenshots
        : s.screenshot
          ? [s.screenshot]
          : [],
      error: s.error || '',
      durationMs: Number(s.durationMs || 0),
    }));
  }
  if (Array.isArray(raw.suites)) {
    return collectPlaywrightSuites(raw.suites);
  }
  return [];
}

function resolveScreenshotExists(shotPath, rootDir, e2eDir) {
  if (!shotPath) return false;
  const candidates = path.isAbsolute(shotPath)
    ? [shotPath]
    : [path.resolve(e2eDir, shotPath), path.resolve(rootDir, shotPath)];
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && st.size > 0) return true;
    } catch {
      // ignore missing
    }
  }
  return false;
}

function isPhysicallyIsolated(appDir, e2eDir) {
  const normApp = path.resolve(appDir);
  const normE2e = path.resolve(e2eDir);
  if (normApp === normE2e) return false;
  const rel1 = path.relative(normApp, normE2e);
  if (rel1 && !rel1.startsWith('..') && !path.isAbsolute(rel1)) return false;
  const rel2 = path.relative(normE2e, normApp);
  if (rel2 && !rel2.startsWith('..') && !path.isAbsolute(rel2)) return false;
  return true;
}

function renderScenarioCard(s) {
  const badgeColor = s.status === 'passed' ? '#0f766e' : '#b91c1c';
  const badgeBg = s.status === 'passed' ? '#ccfbf1' : '#fee2e2';
  const badgeLabel = s.status === 'passed' ? '通过' : s.triage === 'script-or-env' ? '脚本/环境问题' : '业务断言失败';
  const shotNote = !s.visual
    ? '非视觉用例（已显式标记 visual: false）'
    : s.evidenceOk
      ? `截图证据完好（${s.screenshots.length} 张）`
      : '缺少有效截图证据（已触发降级）';
  const errorBlock =
    s.status !== 'passed' && s.error
      ? `<div class="err-box"><strong>失败原因（白话提示）：</strong>${escapeHtml(s.error)}</div>`
      : '';
  return `<div class="scenario-card">
    <div class="scenario-head">
      <div>
        <span class="badge" style="color:${badgeColor};background:${badgeBg};">${escapeHtml(badgeLabel)}</span>
        <span class="scenario-title">${escapeHtml(s.title)}</span>
      </div>
      <span class="meta">${escapeHtml(s.specFile || '未标注文件')}</span>
    </div>
    <div class="scenario-meta">${escapeHtml(shotNote)}</div>
    ${errorBlock}
  </div>`;
}

/**
 * 渲染零外部依赖的单文件中文离线 HTML 验收报告。
 */
export function renderHtmlReport(report) {
  const theme =
    report.status === 'passed'
      ? { bg: '#ecfdf5', border: '#10b981', text: '#065f46', label: '绿灯通过（可进入发布确认）' }
      : report.status === 'failed'
        ? { bg: '#fef2f2', border: '#ef4444', text: '#991b1b', label: '红灯未过（发现业务缺陷，禁止发布）' }
        : { bg: '#fffbeb', border: '#f59e0b', text: '#92400e', label: '黄灯未验证（证据不足或护栏异常，拒绝放行）' };

  const existing = (report.scenarios || []).filter((s) => s.group === 'existing');
  const added = (report.scenarios || []).filter((s) => s.group === 'new');
  const reasonsHtml =
    report.reasons && report.reasons.length > 0
      ? `<ul class="reasons">${report.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`
      : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>vibe-mono 独立验收报告</title>
  <style>
    :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
    body { margin: 0; padding: 24px; background: #f8fafc; color: #0f172a; line-height: 1.6; }
    .container { max-width: 960px; margin: 0 auto; }
    .banner { border: 2px solid ${theme.border}; background: ${theme.bg}; color: ${theme.text}; border-radius: 12px; padding: 20px 24px; display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; }
    .banner h1 { margin: 0 0 6px; font-size: 22px; }
    .stamp { border: 2px solid #b91c1c; color: #b91c1c; background: #fff; font-weight: 700; padding: 8px 14px; border-radius: 8px; font-size: 13px; letter-spacing: 0.5px; transform: rotate(-2deg); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin: 18px 0; }
    .stat { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; }
    .stat .label { font-size: 12px; color: #64748b; }
    .stat .value { font-size: 16px; font-weight: 700; margin-top: 4px; word-break: break-all; }
    section { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px 20px; margin-bottom: 16px; }
    section h2 { margin: 0 0 12px; font-size: 17px; }
    .reasons { margin: 8px 0 0; padding-left: 20px; }
    .scenario-card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
    .scenario-head { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; align-items: center; }
    .scenario-title { font-weight: 600; margin-left: 6px; }
    .badge { display: inline-block; font-size: 12px; font-weight: 600; padding: 2px 8px; border-radius: 999px; }
    .meta, .scenario-meta { font-size: 12px; color: #64748b; margin-top: 4px; }
    .err-box { margin-top: 8px; padding: 10px 12px; border-radius: 6px; background: #fef2f2; color: #7f1d1d; font-size: 13px; white-space: pre-wrap; }
    .empty { color: #64748b; font-size: 14px; }
    footer { text-align: center; color: #94a3b8; font-size: 12px; margin-top: 20px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="banner">
      <div>
        <h1>${escapeHtml(theme.label)}</h1>
        <div>验收时间：${escapeHtml(report.verifiedAt)}</div>
        ${reasonsHtml}
      </div>
      <div class="stamp">禁止放宽断言</div>
    </div>

    <div class="grid">
      <div class="stat">
        <div class="label">业务仓源码指纹（repos/app）</div>
        <div class="value">${escapeHtml(report.appFingerprintShort || '无')}</div>
        <div class="meta">${escapeHtml(report.appFingerprint || '尚未生成')}</div>
      </div>
      <div class="stat">
        <div class="label">护栏锁校验（repos/e2e）</div>
        <div class="value">${report.guardLockOk ? '完好未篡改' : '异常 / 未锁'}</div>
        <div class="meta">锁指纹：${escapeHtml((report.guardLockHash || '无').slice(0, 8))}</div>
      </div>
      <div class="stat">
        <div class="label">用例统计</div>
        <div class="value">共 ${report.summary.total} 条</div>
        <div class="meta">通过 ${report.summary.passed} · 断言失败 ${report.summary.assertionFailed} · 环境/脚本 ${report.summary.envFailed} · 缺截图 ${report.summary.missingEvidence}</div>
      </div>
    </div>

    <section>
      <h2>本次新增行为用例（${added.length}）</h2>
      ${added.length ? added.map(renderScenarioCard).join('') : '<div class="empty">本轮无新增未锁定用例。</div>'}
    </section>

    <section>
      <h2>原有护栏回归用例（${existing.length}）</h2>
      ${existing.length ? existing.map(renderScenarioCard).join('') : '<div class="empty">暂无已锁定的原有护栏用例。</div>'}
    </section>

    <footer>由 vibe-mono 独立裁判脚本（guard-run.mjs）离线生成 · 零外部网络依赖</footer>
  </div>
</body>
</html>
`;
}

function persistReport(rootDir, manifest, report) {
  const jsonPath = path.resolve(rootDir, manifest.paths.latestReportJson || 'reports/latest.json');
  const htmlPath = path.resolve(rootDir, manifest.paths.latestReportHtml || 'reports/latest.html');
  writeFileAtomic(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileAtomic(htmlPath, renderHtmlReport(report));
  return { jsonPath, htmlPath };
}

/**
 * 执行独立裁判验收 5 步流程并输出 reports/latest.json + reports/latest.html。
 */
export function runGuard(rootDir = process.cwd(), opts = {}) {
  const manifest = loadManifest(rootDir);
  const appDir = path.resolve(rootDir, manifest.repos.app.path);
  const e2eDir = path.resolve(rootDir, manifest.repos.e2e.path);
  const specsDirName = manifest.repos.e2e.specsDir || 'specs';
  const verifiedAt = new Date().toISOString();
  const reasons = [];

  // 步骤 1：校验物理隔离与护栏锁
  const e2eExists = fs.existsSync(e2eDir) && fs.statSync(e2eDir).isDirectory();
  const isolated = e2eExists && isPhysicallyIsolated(appDir, e2eDir);
  const lockCheck = verifyGuardLock(rootDir, { manifest });
  const preFp = computeAppFingerprint(rootDir, { manifest });

  if (!e2eExists) {
    reasons.push('独立护栏仓 repos/e2e 不存在，请先运行 init-e2e 初始化。');
  } else if (!isolated) {
    reasons.push('repos/e2e 与 repos/app 未保持物理隔离（不能重合或互相嵌套）。');
  }
  if (!lockCheck.ok) {
    reasons.push(lockCheck.reason);
  }

  if (!e2eExists || !isolated || !lockCheck.ok) {
    const report = {
      schemaVersion: 1,
      status: 'unverified',
      verifiedAt,
      appFingerprint: preFp.full,
      appFingerprintShort: preFp.short,
      appFingerprintAfter: preFp.full,
      guardLockHash: lockCheck.lockHash,
      guardLockOk: lockCheck.ok,
      reasons,
      summary: { total: 0, passed: 0, failed: 0, assertionFailed: 0, envFailed: 0, missingEvidence: 0 },
      scenarios: [],
    };
    const paths = persistReport(rootDir, manifest, report);
    return { ...report, ...paths };
  }

  // 步骤 2 & 3：执行或加载测试结果
  let rawResults = null;
  let timedOut = false;
  let execError = null;
  let exitStatus = 0;

  if (opts.dryRun) {
    reasons.push('当前为演练模式（--dry-run），未实际执行浏览器验收。');
  } else if (opts.mockResultsPath) {
    const mockAbs = path.resolve(opts.mockResultsPath);
    if (!fs.existsSync(mockAbs)) {
      execError = `找不到模拟结果文件：${mockAbs}`;
      exitStatus = 1;
    } else {
      try {
        rawResults = JSON.parse(fs.readFileSync(mockAbs, 'utf8'));
      } catch (err) {
        execError = `模拟结果 JSON 解析失败：${err.message}`;
        exitStatus = 1;
      }
    }
  } else {
    const command = opts.command || manifest.repos.e2e.defaultCommand || 'npx playwright test --workers=1 --retries=0';
    const timeoutMs = Number(opts.timeoutMs || 180000);
    const run = spawnSync(command, {
      cwd: e2eDir,
      shell: true,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env },
    });
    if (run.error) {
      if (run.error.code === 'ETIMEDOUT') timedOut = true;
      execError = run.error.message;
      exitStatus = 1;
    } else {
      exitStatus = run.status ?? 1;
    }
    const resultsFile = path.join(e2eDir, 'test-results', 'results.json');
    if (fs.existsSync(resultsFile)) {
      try {
        rawResults = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
      } catch (err) {
        execError = execError || `解析 ${resultsFile} 失败：${err.message}`;
      }
    } else if (run.stdout && run.stdout.trim().startsWith('{')) {
      try {
        rawResults = JSON.parse(run.stdout);
      } catch {
        // leave null
      }
    }
  }

  // 测试后回调hook（供测试验证运行中改代码触发降级）
  if (typeof opts.afterExecute === 'function') {
    opts.afterExecute();
  }

  const lockedSet = new Set(Object.keys(lockCheck.lockedFiles || {}));
  const parsedScenarios = rawResults ? parseResultsJson(rawResults) : [];

  const scenarios = parsedScenarios.map((s) => {
    const normSpec = normalizeSpecRel(s.specFile, e2eDir, specsDirName);
    const group = normSpec && lockedSet.has(normSpec) ? 'existing' : 'new';
    const hasEvidence = !s.visual || s.screenshots.some((p) => resolveScreenshotExists(p, rootDir, e2eDir));
    const triage = s.status === 'passed' ? null : classifyFailure(s.error, s.status);
    return {
      ...s,
      specFile: normSpec || s.specFile,
      group,
      evidenceOk: hasEvidence,
      triage,
    };
  });

  // 步骤 4：测试后重算指纹并做严格三态判定
  const postFp = computeAppFingerprint(rootDir, { manifest });
  const fpChanged = preFp.full !== postFp.full;

  const summary = {
    total: scenarios.length,
    passed: scenarios.filter((s) => s.status === 'passed').length,
    failed: scenarios.filter((s) => s.status !== 'passed').length,
    assertionFailed: scenarios.filter((s) => s.status !== 'passed' && s.triage === 'assertion').length,
    envFailed: scenarios.filter((s) => s.status !== 'passed' && s.triage === 'script-or-env').length,
    missingEvidence: scenarios.filter((s) => !s.evidenceOk).length,
  };

  let status;
  if (opts.dryRun) {
    status = 'unverified';
  } else if (fpChanged) {
    status = 'unverified';
    reasons.push(`验收期间业务仓 repos/app 源码指纹发生变化（${preFp.short} -> ${postFp.short}），结果作废。`);
  } else if (timedOut) {
    status = 'unverified';
    reasons.push('验收执行超时，未拿到完整可靠结果。');
  } else if (summary.total === 0) {
    status = 'unverified';
    reasons.push(execError ? `未产出任何用例结果（${execError}）。` : '零用例运行，拒绝判定为通过。');
  } else if (summary.assertionFailed > 0) {
    status = 'failed';
    reasons.push(`发现 ${summary.assertionFailed} 条业务断言失败，请修复业务代码，严禁放宽旧测试。`);
    if (summary.missingEvidence > 0) {
      reasons.push(`另有 ${summary.missingEvidence} 条用例缺少有效截图证据。`);
    }
  } else if (summary.missingEvidence > 0) {
    status = 'unverified';
    reasons.push(`有 ${summary.missingEvidence} 条视觉用例缺少真实非空截图证据，强制降级为 unverified。`);
  } else if (summary.envFailed > 0) {
    status = 'unverified';
    reasons.push(`有 ${summary.envFailed} 条用例因脚本或环境异常中断，尚未完成有效业务核验。`);
  } else if (exitStatus !== 0) {
    status = 'unverified';
    reasons.push(`验收命令以非零退出码（${exitStatus}）结束，拒绝判定为通过。`);
  } else {
    status = 'passed';
    reasons.push(`全部 ${summary.total} 条用例通过，截图证据与源码指纹（${postFp.short}）核对一致。`);
  }

  // 步骤 5：落盘 JSON 与单文件 HTML
  const report = {
    schemaVersion: 1,
    status,
    verifiedAt,
    appFingerprint: postFp.full,
    appFingerprintShort: postFp.short,
    appFingerprintBefore: preFp.full,
    appFingerprintAfter: postFp.full,
    guardLockHash: lockCheck.lockHash,
    guardLockOk: lockCheck.ok,
    reasons,
    summary,
    scenarios,
  };
  const paths = persistReport(rootDir, manifest, report);
  return { ...report, ...paths };
}

function parseCliArgs(argv) {
  const args = {
    root: process.cwd(),
    dryRun: false,
    mockResultsPath: null,
    command: null,
    timeoutMs: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--dry-run') args.dryRun = true;
    else if (token === '--json') args.json = true;
    else if (token === '--root' && argv[i + 1]) args.root = path.resolve(argv[++i]);
    else if (token === '--mock-results' && argv[i + 1]) args.mockResultsPath = argv[++i];
    else if (token === '--command' && argv[i + 1]) args.command = argv[++i];
    else if (token === '--timeout' && argv[i + 1]) args.timeoutMs = Number(argv[++i]);
  }
  return args;
}

function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const res = runGuard(args.root, args);
  if (args.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`[${res.status.toUpperCase()}] 验收结论：${res.status}`);
    for (const r of res.reasons) console.log(`  - ${r}`);
    console.log(`报告已生成：${res.htmlPath}`);
    console.log(`结构化结果：${res.jsonPath}`);
  }
  if (res.status !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
