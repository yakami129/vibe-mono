import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 从给定目录向上查找包含 workspace.manifest.json 的工作空间根目录。
 */
export function findWorkspaceRoot(startDir = process.cwd()) {
  let current = path.resolve(startDir || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(current, 'workspace.manifest.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * 安全读取 stdin JSON，兼容空输入或异常格式。
 */
export function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function hashKey(value) {
  return createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

/**
 * 返回隔离在 $TMPDIR/vibe-mono-state/<rootHash>/ 下的临时状态目录。
 */
export function getStateDir(rootDir) {
  const dir = path.join(os.tmpdir(), 'vibe-mono-state', hashKey(path.resolve(rootDir)));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJsonState(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonStateAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * 判断当前 Hook 调用是否来自子代理，避免重复注入或误触发。
 */
export function isSubagentPayload(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.is_subagent === true || payload.subagent === true) return true;
  if (payload.agent_id || payload.agent_type || payload.parent_session_id) return true;
  if (typeof payload.session_kind === 'string' && payload.session_kind.toLowerCase().includes('subagent')) {
    return true;
  }
  return false;
}

/**
 * 按引号感知规则将 Shell 命令切分为独立执行段。
 */
export function splitShellSegments(command = '') {
  const segments = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      buf += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '\n') {
        if (buf.trim()) segments.push(buf.trim());
        buf = '';
        continue;
      }
      if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
        if (buf.trim()) segments.push(buf.trim());
        buf = '';
        i++;
        continue;
      }
      if (ch === '|') {
        if (buf.trim()) segments.push(buf.trim());
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) segments.push(buf.trim());
  return segments;
}

function unquoteToken(tok) {
  const s = tok.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function tokenizeSimple(segment) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return tokens;
}

const DESTRUCTIVE_CMDS = new Set(['rm', 'rmdir', 'unlink', 'mv', 'cp', 'touch', 'truncate', 'tee', 'chmod', 'chown', 'ln']);
const READONLY_CMDS = new Set(['cat', 'head', 'tail', 'less', 'more', 'ls', 'stat', 'wc', 'grep', 'rg', 'find', 'echo', 'printf', 'diff', 'git']);

function extractShellMutatingTargets(command, baseCwd) {
  const results = [];
  const segments = splitShellSegments(command);
  let effectiveCwd = baseCwd;

  for (const seg of segments) {
    const tokens = tokenizeSimple(seg);
    if (tokens.length === 0) continue;

    // 跳过前置环境变量赋值
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx++;
    }
    if (idx >= tokens.length) continue;

    const cmd = path.basename(tokens[idx]);
    const args = tokens.slice(idx + 1);

    if (cmd === 'cd' && args[0]) {
      effectiveCwd = path.resolve(effectiveCwd, unquoteToken(args[0]));
      continue;
    }

    // 检查重定向写入目标（>、>>、1>、2>），但排除 /dev/null 与 >&2
    const redirRe = /(?:^|[\s\S])(?:\d?>>?)\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g;
    let rm;
    while ((rm = redirRe.exec(seg)) !== null) {
      const target = unquoteToken(rm[1]);
      if (target && target !== '/dev/null' && !target.startsWith('&')) {
        results.push({ path: path.resolve(effectiveCwd, target), destructive: true, source: 'redirect' });
      }
    }

    if (DESTRUCTIVE_CMDS.has(cmd)) {
      const isDirOp = cmd === 'rm' || cmd === 'rmdir' || cmd === 'mv' || cmd === 'unlink';
      for (const a of args) {
        if (!a || a.startsWith('-')) continue;
        results.push({ path: path.resolve(effectiveCwd, a), destructive: isDirOp, source: cmd });
      }
      continue;
    }

    if ((cmd === 'sed' || cmd === 'perl') && args.some((a) => /^-i/.test(a))) {
      for (const a of args) {
        if (!a || a.startsWith('-')) continue;
        if (a.includes('/') || /\.(mjs|js|ts|tsx|jsx|json|yaml|yml|md)$/.test(a)) {
          results.push({ path: path.resolve(effectiveCwd, a), destructive: false, source: `${cmd}-i` });
        }
      }
      continue;
    }

    if (cmd === 'node' || cmd === 'python' || cmd === 'python3') {
      const joined = args.join(' ');
      if (/writeFile|unlink|rmSync|renameSync|open\(.+['"][wa]|shutil\.rmtree|os\.remove/.test(joined)) {
        const pathMatches = joined.match(/['"]([^'"]*(?:repos\/e2e|specs\/)[^'"]*)['"]/g) || [];
        for (const pm of pathMatches) {
          results.push({ path: path.resolve(effectiveCwd, unquoteToken(pm)), destructive: true, source: cmd });
        }
      }
      continue;
    }

    if (READONLY_CMDS.has(cmd)) {
      // git rm / git mv / git checkout -- <path> 也视为破坏性修改
      if (cmd === 'git' && (args[0] === 'rm' || args[0] === 'mv')) {
        for (const a of args.slice(1)) {
          if (!a || a.startsWith('-')) continue;
          results.push({ path: path.resolve(effectiveCwd, a), destructive: true, source: `git ${args[0]}` });
        }
      }
      continue;
    }
  }

  return results;
}

function extractPatchPaths(patchText, baseCwd) {
  const results = [];
  const lines = String(patchText || '').split(/\r?\n/);
  for (const line of lines) {
    const m = /^\*\*\*\s+(?:Update File|Delete File|Add File|Move to):\s*(.+)$/.exec(line.trim());
    if (m && m[1]) {
      results.push({
        path: path.resolve(baseCwd, m[1].trim()),
        destructive: line.trim().startsWith('*** Delete File:'),
        source: 'apply_patch',
      });
    }
  }
  return results;
}

/**
 * 兼容 Claude Code 与 Codex 工具入参，提取本次调用可能修改或删除的所有文件路径。
 */
export function extractTargetPaths(payload = {}, baseCwd = process.cwd()) {
  const toolName = String(payload.tool_name || payload.tool || '').toLowerCase();
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const results = [];

  const directKeys = ['file_path', 'notebook_path', 'path', 'target_file', 'targetPath', 'filePath'];
  for (const key of directKeys) {
    if (typeof input[key] === 'string' && input[key].trim()) {
      results.push({ path: path.resolve(baseCwd, input[key].trim()), destructive: false, source: toolName || key });
    }
  }

  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (item && typeof item.file_path === 'string' && item.file_path.trim()) {
        results.push({ path: path.resolve(baseCwd, item.file_path.trim()), destructive: false, source: toolName || 'edits' });
      }
    }
  }

  if (typeof input.patch === 'string') {
    results.push(...extractPatchPaths(input.patch, baseCwd));
  }
  if (typeof input.input === 'string' && input.input.includes('*** ')) {
    results.push(...extractPatchPaths(input.input, baseCwd));
  }
  if (toolName === 'apply_patch' && typeof payload.tool_input === 'string') {
    results.push(...extractPatchPaths(payload.tool_input, baseCwd));
  }

  const command =
    typeof input.command === 'string'
      ? input.command
      : typeof input.cmd === 'string'
        ? input.cmd
        : '';
  if (command && (toolName === 'bash' || toolName === 'shell' || toolName === 'exec' || toolName === '')) {
    results.push(...extractShellMutatingTargets(command, baseCwd));
  }

  return results;
}

export function emitSessionContext(additionalContext) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    })}\n`
  );
}

export function emitPreToolDeny(reason) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    })}\n`
  );
}

export function emitStopBlock(reason) {
  process.stdout.write(
    `${JSON.stringify({
      decision: 'block',
      reason,
    })}\n`
  );
}

export function emitSystemMessage(message) {
  process.stdout.write(
    `${JSON.stringify({
      systemMessage: message,
    })}\n`
  );
}

export function emitAllow() {
  // 无阻断直接 0 退出
}
