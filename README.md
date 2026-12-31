# vibe-mono（V0.1 纯净工作空间模板）

一套专为非研发用户设计的 AI 研发工作空间：用**最简单的 6 个指令**，把想法稳稳变成可验证、可回滚、可安心上线的产品。

## 核心理念

- **业务与验收物理隔开**：`repos/app/` 只放产品代码，`repos/e2e/` 只放验收脚本与真实截图。回滚业务代码时，验收护栏毫发无损。
- **先看原型再写代码**：需求先收敛成可肉眼判断的行为清单与可点选原型，减少来回返工。
- **拒绝 AI 自己改考卷**：已锁定的旧测试护栏在开发阶段会被自动拦截，断言失败只允许修代码、禁止放宽测试。
- **分层校验，不提前上 E2E**：开发中用业务仓内 TDD 单测做秒级反馈；收尾只跑轻量静态检查；**功能全部完成后**才在 `/verify` 阶段跑独立护栏 E2E。
- **零第三方依赖**：全部脚本、拦截器与测试只使用 Node.js 内置模块（需要 Node >= 18.18 和 Git），克隆即用，无需 `npm install`。

## 目录说明

```text
vibe-mono/
├── AGENTS.md                 # 工作空间地图、技能路由与 4 条铁律（唯一真源）
├── CLAUDE.md                 # 极短指针，指向 AGENTS.md
├── workspace.manifest.json   # 双仓路径、探针规则、发布通道与报告路径配置
├── docs/
│   ├── behaviors.yaml        # 行为清单模板（具体到肉眼可见结果）
│   ├── current-spec.md       # 本轮迭代决策单
│   └── prototypes/           # 单文件交互逻辑原型
├── repos/                    # 运行时双仓（已被 .gitignore 忽略）
│   ├── app/                  #   业务应用仓（独立 Git）
│   └── e2e/                  #   独立护栏仓（独立 Git + Playwright 骨架）
├── reports/                  # 离线单文件验收报告（latest.json / latest.html）
├── scripts/                  # 5 个零依赖治理脚本（体检、指纹、查词、裁判、同步）
├── .agents/
│   ├── hooks.manifest.json   # 双端拦截器唯一清单
│   ├── hooks/                # 4 道确定性拦截与快检脚本
│   └── skills/               # 6 个主技能 + 极简原则
├── .claude/settings.json     # 自动生成的 Claude Code 配置（勿手改）
├── .codex/hooks.json         # 自动生成的 Codex 配置（勿手改）
└── test/                     # node:test 自动化测试套件
```

## 6 个核心指令一览

| 指令 | 什么时候用 | 你会得到什么 |
| :--- | :--- | :--- |
| `setup` | 第一次接入或新建项目 | 体检清单、双仓初始化、首批行为清单与护栏锁 |
| `shape` | 想做新功能、改界面或理需求 | 清晰的行为清单、可点选原型与本轮决策单 |
| `build` | 方案敲定，准备开始实现 | 先拍安全快照，用 TDD 单测受控修改 `repos/app/`，收尾仅轻量静态检查 |
| `verify` | 功能与单测都完成，确认没改坏旧功能 | 独立 E2E 裁判结果与可双击打开的 `reports/latest.html` |
| `ship` | 验收全绿，准备发布上线 | 指纹校验、二次确认卡片、上线与冒烟检查 |
| `rollback` | 改乱了想回到之前版本 | 一键把 `repos/app/` 恢复到安全快照，护栏不受影响 |

## 1 分钟起步

### 1. 克隆并做一次体检

```bash
git clone <你的模板仓库地址> my-workspace
cd my-workspace
node scripts/workspace.mjs doctor
```

> 首次体检会提示 `repos/app`、`repos/e2e` 尚未初始化为 `[WARN]`，属于模板干净状态，退出码仍为 `0`。

### 2. 在 Claude Code 中使用

直接在仓库根目录启动 Claude Code，它会读取 `CLAUDE.md` → `AGENTS.md` 并加载 `.claude/settings.json` 中的 4 道保护 Hook。随后直接输入：

```text
/setup
```

### 3. 在 Codex 中使用

直接在仓库根目录启动 Codex，它会读取 `AGENTS.md` 并使用 `.codex/hooks.json` 与 `.agents/skills/*/agents/openai.yaml`。首次提示信任仓库 Hooks 后，输入：

```text
$setup
```

## 常用维护命令

```bash
npm run doctor        # 只读体检工作空间
npm run status        # 查看源码指纹、护栏锁与最新验收状态
npm run spec-check    # 检查 docs/behaviors.yaml 是否含模糊虚词
npm run check-hooks   # 检查 Claude / Codex 双端 Hook 配置是否同步
npm run sync-hooks    # 从 .agents/hooks.manifest.json 重新生成双端配置
npm test              # 运行全部零依赖单元测试（node --test）
cd repos/app && npm run test:unit   # 开发期 TDD 快速单测（仅在项目提供该脚本时）
```

如需把本机已有项目接入进来（保留原目录不动，安全复制到 `repos/app/`）：

```bash
node scripts/workspace.mjs link-app /path/to/your-project
node scripts/workspace.mjs init-e2e
```
