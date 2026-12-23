import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_FIELDS = [
  'id',
  'module',
  'title',
  'precondition',
  'action',
  'expected_visible',
  'must_not_break',
];

const TEXT_CHECK_FIELDS = ['title', 'precondition', 'action', 'expected_visible', 'must_not_break'];

/**
 * 可维护的中文模糊虚词黑名单：拦截无法靠肉眼或自动化断言核对的空泛描述。
 */
export const VAGUE_PHRASES = [
  { phrase: '正常可用', suggestion: '写明点击或输入后页面上具体出现什么文字、数字或状态变化' },
  { phrase: '正常运行', suggestion: '写明运行后可观察到的输出、页面提示或数据持久化结果' },
  { phrase: '正常显示', suggestion: '写明具体展示的文案、字段、数量或按钮状态' },
  { phrase: '正常展示', suggestion: '写明具体展示的文案、字段、数量或按钮状态' },
  { phrase: '正常工作', suggestion: '写明操作完成后的可见反馈与数据变化' },
  { phrase: '功能正常', suggestion: '拆成具体的操作步骤和肉眼可见结果' },
  { phrase: '一切正常', suggestion: '改为逐条可验证的状态描述（如无报错弹窗、列表新增 1 行）' },
  { phrase: '符合预期', suggestion: '直接写出你预期看到的具体内容或页面跳转目标' },
  { phrase: '体验良好', suggestion: '量化为可观察条件（如 3 秒内显示内容、无横向滚动条、按钮可点击）' },
  { phrase: '体验流畅', suggestion: '改成具体的响应时限或过渡状态（如 1 秒内出现加载提示或结果）' },
  { phrase: '交互友好', suggestion: '写明提示文案、禁用态、高亮态等具体交互反馈' },
  { phrase: '没问题', suggestion: '删除主观评价，写明具体成功标志与异常提示' },
  { phrase: '无问题', suggestion: '删除主观评价，写明具体成功标志与异常提示' },
  { phrase: '合理展示', suggestion: '写明字段顺序、截断规则或空态提示文案' },
  { phrase: '合理显示', suggestion: '写明字段顺序、截断规则或空态提示文案' },
  { phrase: '基本可用', suggestion: '写明核心路径每一步必须出现的可见结果' },
  { phrase: '大致正确', suggestion: '写明准确值、文案或误差上限' },
  { phrase: '美观', suggestion: '改为具体布局要求（如文字不遮挡、按钮居中对齐、移动端无横向滚动条）' },
  { phrase: '好看', suggestion: '改为具体布局或对比度要求（如文字不重叠、关键按钮首屏可见）' },
];

function stripInlineComment(rawLine) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && rawLine[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && rawLine[i - 1] === '\\') continue;
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(rawLine[i - 1])) {
        return rawLine.slice(0, i);
      }
    }
  }
  return rawLine;
}

function unquoteScalar(rawValue, lineNum, errors) {
  const value = rawValue.trim();
  if (value === '') return '';
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      errors.push({
        line: lineNum,
        field: null,
        code: 'YAML_SYNTAX',
        message: '单引号字符串未正确闭合。',
        suggestion: '在行尾补上单引号，或改用不带引号的纯文本。',
      });
      return value.slice(1);
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"')) {
    let closed = false;
    for (let i = value.length - 1; i >= 1; i--) {
      if (value[i] === '"' && value[i - 1] !== '\\') {
        closed = i === value.length - 1;
        break;
      }
    }
    if (!closed) {
      errors.push({
        line: lineNum,
        field: null,
        code: 'YAML_SYNTAX',
        message: '双引号字符串未正确闭合。',
        suggestion: '检查引号是否成对出现，内部双引号请用 \\" 转义。',
      });
      return value.slice(1);
    }
    return value
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return value;
}

function splitKeyValue(text) {
  const match = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(text);
  if (!match) return null;
  return { key: match[1], rawValue: match[2] };
}

/**
 * 零依赖、保留 1-based 行号的 behaviors.yaml 解析器。
 */
export function parseBehaviorsYaml(content) {
  const errors = [];
  const rawLines = content.replace(/\r\n/g, '\n').split('\n');
  let version = null;
  let versionLine = null;
  let sawBehaviors = false;
  const behaviors = [];
  let currentItem = null;
  let pendingBlock = null;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNum = idx + 1;
    const rawLine = rawLines[idx];

    if (pendingBlock) {
      const indentMatch = /^( *)/.exec(rawLine);
      const indent = indentMatch ? indentMatch[1].length : 0;
      if (rawLine.trim() === '') {
        pendingBlock.lines.push('');
        continue;
      }
      if (indent > pendingBlock.baseIndent) {
        pendingBlock.lines.push(rawLine.slice(pendingBlock.baseIndent + 2));
        continue;
      }
      const joined =
        pendingBlock.style === '>'
          ? pendingBlock.lines.map((l) => l.trim()).filter(Boolean).join(' ')
          : pendingBlock.lines.join('\n').trim();
      pendingBlock.target[pendingBlock.key] = joined;
      pendingBlock = null;
    }

    if (rawLine.includes('\t')) {
      const leading = rawLine.match(/^\s*/)[0];
      if (leading.includes('\t')) {
        errors.push({
          line: lineNum,
          field: null,
          code: 'YAML_TAB_INDENT',
          message: 'YAML 缩进不能使用 Tab 制表符。',
          suggestion: '请统一改用 2 个或 4 个空格缩进。',
        });
        continue;
      }
    }

    const stripped = stripInlineComment(rawLine);
    if (stripped.trim() === '') continue;

    const indent = stripped.match(/^ */)[0].length;
    const trimmed = stripped.trim();

    if (indent === 0) {
      const kv = splitKeyValue(trimmed);
      if (!kv) {
        errors.push({
          line: lineNum,
          field: null,
          code: 'YAML_SYNTAX',
          message: `顶层语句无法解析：${trimmed}`,
          suggestion: '顶层仅支持 `version: 1` 与 `behaviors:` 列表。',
        });
        continue;
      }
      currentItem = null;
      if (kv.key === 'version') {
        const val = unquoteScalar(kv.rawValue, lineNum, errors);
        const num = Number(val);
        version = Number.isNaN(num) ? val : num;
        versionLine = lineNum;
      } else if (kv.key === 'behaviors') {
        sawBehaviors = true;
        if (kv.rawValue.trim() !== '' && kv.rawValue.trim() !== '[]') {
          errors.push({
            line: lineNum,
            field: 'behaviors',
            code: 'YAML_SYNTAX',
            message: '`behaviors:` 后面应换行并用 `- id: ...` 列出每条行为。',
            suggestion: '在下一行缩进 2 个空格后开始写 `- id: B-01`。',
          });
        }
      }
      continue;
    }

    if (!sawBehaviors) {
      errors.push({
        line: lineNum,
        field: null,
        code: 'YAML_SYNTAX',
        message: `未在 \`behaviors:\` 下方却出现缩进行：${trimmed}`,
        suggestion: '请确认顶层已声明 `behaviors:`，再缩进编写行为条目。',
      });
      continue;
    }

    if (trimmed.startsWith('-')) {
      const rest = trimmed.slice(1).trim();
      currentItem = { _line: lineNum, _fieldLines: {} };
      behaviors.push(currentItem);
      if (rest !== '') {
        const kv = splitKeyValue(rest);
        if (!kv) {
          errors.push({
            line: lineNum,
            field: null,
            code: 'YAML_SYNTAX',
            message: `列表项格式错误：${trimmed}`,
            suggestion: '请写成 `- id: B-01` 的形式。',
          });
          continue;
        }
        currentItem._fieldLines[kv.key] = lineNum;
        const valRaw = kv.rawValue.trim();
        if (valRaw === '|' || valRaw === '|-' || valRaw === '>' || valRaw === '>-') {
          pendingBlock = {
            target: currentItem,
            key: kv.key,
            style: valRaw.startsWith('>') ? '>' : '|',
            baseIndent: indent,
            lines: [],
          };
        } else {
          currentItem[kv.key] = unquoteScalar(kv.rawValue, lineNum, errors);
        }
      }
      continue;
    }

    if (!currentItem) {
      errors.push({
        line: lineNum,
        field: null,
        code: 'YAML_SYNTAX',
        message: `行为字段前缺少列表标记 \`-\`：${trimmed}`,
        suggestion: '每条行为需要以 `- id: B-XX` 开头。',
      });
      continue;
    }

    const kv = splitKeyValue(trimmed);
    if (!kv) {
      errors.push({
        line: lineNum,
        field: null,
        code: 'YAML_SYNTAX',
        message: `字段格式无法解析：${trimmed}`,
        suggestion: '请使用 `字段名: 具体内容` 的格式（注意冒号为英文半角）。',
      });
      continue;
    }

    currentItem._fieldLines[kv.key] = lineNum;
    const valRaw = kv.rawValue.trim();
    if (valRaw === '|' || valRaw === '|-' || valRaw === '>' || valRaw === '>-') {
      pendingBlock = {
        target: currentItem,
        key: kv.key,
        style: valRaw.startsWith('>') ? '>' : '|',
        baseIndent: indent,
        lines: [],
      };
    } else {
      currentItem[kv.key] = unquoteScalar(kv.rawValue, lineNum, errors);
    }
  }

  if (pendingBlock) {
    const joined =
      pendingBlock.style === '>'
        ? pendingBlock.lines.map((l) => l.trim()).filter(Boolean).join(' ')
        : pendingBlock.lines.join('\n').trim();
    pendingBlock.target[pendingBlock.key] = joined;
  }

  return { version, versionLine, sawBehaviors, behaviors, errors };
}

/**
 * 校验 behaviors.yaml 语法、必填字段、id 唯一性及中文模糊虚词黑名单。
 */
export function validateBehaviors(content, filePath = 'docs/behaviors.yaml') {
  const parsed = parseBehaviorsYaml(content);
  const errors = [...parsed.errors];
  const warnings = [];

  if (parsed.version !== 1) {
    errors.push({
      line: parsed.versionLine || 1,
      field: 'version',
      code: 'INVALID_VERSION',
      message: `顶层 version 必须为 1，当前为 ${JSON.stringify(parsed.version)}。`,
      suggestion: '在文件顶部写入 `version: 1`。',
    });
  }

  if (!parsed.sawBehaviors || parsed.behaviors.length === 0) {
    errors.push({
      line: 1,
      field: 'behaviors',
      code: 'EMPTY_BEHAVIORS',
      message: '未找到任何行为条目。',
      suggestion: '至少填写 1 条行为，包含 id、module、title、precondition、action、expected_visible、must_not_break。',
    });
  }

  const seenIds = new Map();

  for (const item of parsed.behaviors) {
    for (const field of REQUIRED_FIELDS) {
      const value = item[field];
      const fieldLine = item._fieldLines[field] || item._line;
      if (value === undefined || value === null || String(value).trim() === '') {
        errors.push({
          line: fieldLine,
          field,
          code: 'MISSING_FIELD',
          message: `行为 ${item.id || `(第 ${item._line} 行)`} 缺少必填字段 \`${field}\` 或内容为空。`,
          suggestion: `补充 \`${field}: ...\`，用具体可观察的中文描述。`,
        });
      }
    }

    if (item.id && String(item.id).trim() !== '') {
      const normId = String(item.id).trim();
      const idLine = item._fieldLines.id || item._line;
      if (seenIds.has(normId)) {
        errors.push({
          line: idLine,
          field: 'id',
          code: 'DUPLICATE_ID',
          message: `行为编号 \`${normId}\` 与第 ${seenIds.get(normId)} 行重复。`,
          suggestion: '请给每条行为分配全局唯一编号（如 B-01、B-02、B-03）。',
        });
      } else {
        seenIds.set(normId, idLine);
      }
    }

    for (const field of TEXT_CHECK_FIELDS) {
      const text = item[field];
      if (!text || typeof text !== 'string') continue;
      const line = item._fieldLines[field] || item._line;
      for (const entry of VAGUE_PHRASES) {
        if (text.includes(entry.phrase)) {
          errors.push({
            line,
            field,
            code: 'VAGUE_PHRASE',
            message: `行为 ${item.id || `(第 ${item._line} 行)`} 的 \`${field}\` 包含模糊词「${entry.phrase}」。`,
            suggestion: entry.suggestion,
          });
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    file: filePath,
    version: parsed.version,
    count: parsed.behaviors.length,
    errors,
    warnings,
  };
}

export function checkSpecFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      file: filePath,
      version: null,
      count: 0,
      errors: [
        {
          line: 1,
          field: null,
          code: 'FILE_NOT_FOUND',
          message: `找不到行为清单文件：${filePath}`,
          suggestion: '请先创建 docs/behaviors.yaml 或通过 --file 指定正确路径。',
        },
      ],
      warnings: [],
    };
  }
  const content = fs.readFileSync(filePath, 'utf8');
  return validateBehaviors(content, filePath);
}

function parseCliArgs(argv) {
  const args = { root: process.cwd(), file: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--json') args.json = true;
    else if (token === '--root' && argv[i + 1]) args.root = path.resolve(argv[++i]);
    else if (token === '--file' && argv[i + 1]) args.file = path.resolve(argv[++i]);
  }
  return args;
}

function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const target = args.file || path.join(args.root, 'docs', 'behaviors.yaml');
  const res = checkSpecFile(target);

  if (args.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.ok) {
    console.log(`[PASS] ${res.file} 校验通过（共 ${res.count} 条具体可核对行为，未发现模糊虚词）。`);
  } else {
    console.log(`[FAIL] ${res.file} 发现 ${res.errors.length} 处问题：`);
    for (const err of res.errors) {
      const fieldInfo = err.field ? ` [${err.field}]` : '';
      console.log(`  第 ${err.line} 行${fieldInfo}：${err.message}`);
      if (err.suggestion) {
        console.log(`    改写建议：${err.suggestion}`);
      }
    }
  }

  if (!res.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
