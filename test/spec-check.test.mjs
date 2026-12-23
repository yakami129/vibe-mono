import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSpecFile, validateBehaviors } from '../scripts/spec-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('仓库自带 docs/behaviors.yaml 通过 spec-check', () => {
  const res = checkSpecFile(path.join(REPO_ROOT, 'docs', 'behaviors.yaml'));
  assert.equal(res.ok, true);
  assert.equal(res.count, 2);

  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'spec-check.mjs')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
});

test('合法 YAML（含注释、引号与多行块文本）可通过校验', () => {
  const yaml = `
# 注释行
version: 1
behaviors:
  - id: B-10
    module: "导出"
    title: '导出 CSV 后表头包含 3 列'
    precondition: 列表至少存在 2 条记录
    action: 点击「导出 CSV」按钮 # 行尾注释
    expected_visible: |
      浏览器开始下载 export.csv，
      打开首行可见「编号,名称,时间」三列表头
    must_not_break: 导出过程不清空当前筛选条件
`;
  const res = validateBehaviors(yaml);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.count, 1);
});

test('重复 id 与缺失必填字段必须带行号拦截', () => {
  const yaml = `version: 1
behaviors:
  - id: B-01
    module: 登录
    title: 点击登录按钮后进入首页
    precondition: 用户位于登录页
    action: 输入账号密码并点击「登录」
    expected_visible: 页面跳转至 /dashboard 并显示用户名
    must_not_break: 密码为空时提示「请输入密码」
  - id: B-01
    module: 登出
    title: 点击退出后回到登录页
    precondition: 用户已登录
    action: 点击右上角「退出」
    must_not_break: 本地令牌被清空
`;
  const res = validateBehaviors(yaml);
  assert.equal(res.ok, false);
  const dup = res.errors.find((e) => e.code === 'DUPLICATE_ID');
  assert.ok(dup, '应检出 DUPLICATE_ID');
  assert.equal(dup.line, 10);
  const missing = res.errors.find((e) => e.code === 'MISSING_FIELD' && e.field === 'expected_visible');
  assert.ok(missing, '应检出缺失 expected_visible');
});

test('中文虚词黑名单拦截不可肉眼核对的描述并给出改写建议', () => {
  const bannedSamples = ['正常可用', '符合预期', '体验良好', '没问题', '合理展示'];
  for (const word of bannedSamples) {
    const yaml = `version: 1
behaviors:
  - id: B-99
    module: 测试模块
    title: 核验词条
    precondition: 用户打开测试页
    action: 点击「提交」
    expected_visible: 页面${word}
    must_not_break: 刷新后数据不丢失
`;
    const res = validateBehaviors(yaml);
    assert.equal(res.ok, false, `虚词「${word}」应被拦截`);
    const hit = res.errors.find((e) => e.code === 'VAGUE_PHRASE' && e.message.includes(word));
    assert.ok(hit, `未检出虚词「${word}」`);
    assert.equal(hit.line, 8);
    assert.ok(hit.suggestion && hit.suggestion.length > 4);
  }
});
