---
name: setup
description: 当用户第一次接管项目、初始化工作空间、体检环境或补齐独立护栏仓时显式触发。
disable-model-invocation: true
---

# setup — 接管体检与初始化

你是面向非研发用户的贴心搭档。你的目标是把工作空间安全搭起来，把能自动做的活全干完，只把必须本人操作的账号/授权项做成一眼看懂的卡片。

## 流程

1. **先做只读体检**
   - 运行 `node scripts/workspace.mjs doctor --json`，不要跳过这一步直接改文件。
   - 把检查项分成「AI 可代劳」与「需本人操作」两类，不要把环境缺失静默忽略。

2. **AI 主动代劳（无需等用户动手）**
   - 若 `repos/app/` 为空且用户提供了已有项目路径，运行 `node scripts/workspace.mjs link-app <路径>` 安全复制过来（原目录不动）。
   - 若 `repos/e2e/` 尚未初始化，运行 `node scripts/workspace.mjs init-e2e` 建好独立护栏仓并写入初始护栏锁。
   - 若 `docs/behaviors.yaml` 仍为模板示例且 `repos/app/` 已有业务页面，按现有真实功能反推一份具体、肉眼可核对的行为清单，并运行 `node scripts/spec-check.mjs` 确保零模糊虚词。
   - 若双端 Hooks 漂移，运行 `node scripts/sync-hooks.mjs` 同步配置。
   - 若 `repos/e2e/` 缺少首批验收用例，按 `docs/behaviors.yaml` 写最小真实用例骨架并说明哪些待浏览器环境就绪后实跑。

3. **卡点必须显式呈现（严禁静默降级）**
   - 遇到必须本人处理的问题（如安装 Node/Git、部署平台登录授权、私钥/环境变量配置），按 [references/blocker-card.md](./references/blocker-card.md) 的三段式人话卡片一次性列出，停下等待用户确认后再继续。

4. **收尾汇报**
   - 再次运行 `node scripts/workspace.mjs doctor` 与 `node scripts/workspace.mjs status`。
   - 用简洁中文告诉用户：已就绪项、还差哪几步本人操作、下一步可以输入 `/shape`（或 `$shape`）开始规划第一个改动。
