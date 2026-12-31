# AGENTS.md — vibe-mono 工作空间地图

面向非研发用户的 AI 研发工作空间：把**业务代码**与**验收护栏**物理隔开，先确认原型再写代码，用真实截图和源码指纹兜底上线。

## 目录地图

| 路径 | 职责 |
| :--- | :--- |
| `repos/app/` | 业务应用仓（独立 Git），存放产品代码与页面 |
| `repos/e2e/` | 独立护栏仓（独立 Git），存放验收脚本与实测截图 |
| `docs/behaviors.yaml` | 行为清单（每条都必须肉眼可核对，拒绝虚词） |
| `docs/current-spec.md` | 本轮需求决策单（目标、已选原型、不动范围） |
| `docs/prototypes/` | 交互逻辑原型（单文件 HTML）存放目录 |
| `reports/` | 独立验收报告输出（`latest.json` 与 `latest.html`） |
| `scripts/` | 零依赖确定性工具（体检、指纹、锁校验、验收、同步配置） |
| `.agents/skills/` | 6 个显式调用主技能 + 内部极简原则 |
| `.agents/hooks/` | 4 道跨端拦截与检查 Hook（清单见 `.agents/hooks.manifest.json`） |
| `.claude/settings.json` | Claude Code Hook 配置（由 `sync-hooks.mjs` 自动生成，勿手改） |
| `.codex/hooks.json` | Codex Hook 配置（由 `sync-hooks.mjs` 自动生成，勿手改） |

## 自然语言 → 技能路由表

本仓库 6 个主技能默认关闭隐式自动触发，请按用户意图显式调用对应技能（Claude Code 用 `/名称`，Codex 用 `$名称`），并先完整阅读对应 `SKILL.md`。

| 用户常见说法 | 对应技能 | 手册路径 |
| :--- | :--- | :--- |
| 第一次接管项目、体检环境、补齐测试仓 | `setup` | `.agents/skills/setup/SKILL.md` |
| 想加新功能、理清需求、先做几个方案看看 | `shape` | `.agents/skills/shape/SKILL.md` |
| 方案定了，开始写代码实现 | `build` | `.agents/skills/build/SKILL.md` |
| 帮我验收、跑测试、出报告看看有没有改坏 | `verify` | `.agents/skills/verify/SKILL.md` |
| 验收过了，准备发布上线 | `ship` | `.agents/skills/ship/SKILL.md` |
| 改乱了、想回到上一个安全版本 | `rollback` | `.agents/skills/rollback/SKILL.md` |

内部通用原则（SessionStart 自动加载摘要）：`.agents/skills/_internal/keep-it-simple/SKILL.md`。

## 校验分层（按阶段只跑该跑的）

| 阶段 | 跑什么 | 不跑什么 |
| :--- | :--- | :--- |
| `/build` 开发中 | 业务仓内 TDD 单元/组件测试（如 `npm run test:unit`，秒级） | 不跑 E2E、不跑全量生产构建 |
| 每轮收尾（Stop Hook） | 轻量静态检查（`typecheck` / `check`） | 不跑完整 `build`，不跑 E2E |
| `/verify` 功能完成后 | 独立护栏仓 E2E + 截图证据 + 源码指纹 + 盲审 | 不得提前在开发阶段反复执行 |
| `/ship` 发布前 | 同指纹绿灯核对 + 人工二次确认（`deploy-gate`） | — |

## 四条核心铁律

1. **物理双仓隔离**：业务代码只写 `repos/app/`，验收脚本只写 `repos/e2e/`；回滚快照只作用在 `repos/app/`，绝不触碰 `repos/e2e/`。
2. **禁止 AI 改旧护栏**：被 `.workspace/guard.lock.json` 锁定的旧验收用例在开发态严禁修改或删除；只有用户明确授权更新时才允许解锁。
3. **业务断言失败禁放宽测试**：验收发现页面/功能不符合行为清单时，立刻定性为业务缺陷并停手汇报，严禁把断言改松、跳过或删掉来凑绿灯。
4. **发布必须指纹全绿且人工确认**：生产发布/推送前必须确认当前 `repos/app/` 源码指纹与 `reports/latest.json` 的 `passed` 结果完全一致，并经用户本人二次确认后才执行。

## 常用本地命令

- `node scripts/workspace.mjs doctor` — 只读体检并区分「AI 可代劳 / 需本人操作」
- `node scripts/workspace.mjs status` — 查看当前源码指纹、护栏锁与最近验收状态
- `node scripts/workspace.mjs checkpoint save "标签"` — 给 `repos/app/` 拍安全快照
- `node scripts/spec-check.mjs` — 检查 `docs/behaviors.yaml` 格式与模糊虚词
- `cd repos/app && npm run test:unit` — 开发期 TDD 快速单测（按项目实际脚本为准）
- `node scripts/guard-run.mjs` — 执行独立验收并生成 `reports/latest.html`
- `node scripts/sync-hooks.mjs --check` — 校验双端 Hook 配置与清单一致
- `node --test test/*.test.mjs` — 运行全部零依赖自动化测试
