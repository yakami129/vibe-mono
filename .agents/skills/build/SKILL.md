---
name: build
description: 当需求与原型方案已写入 current-spec.md 并经用户确认、准备开始编写业务代码时显式触发。
disable-model-invocation: true
---

# build — 受控 TDD 开发闭环

只按 `docs/current-spec.md` 定稿内容修改 `repos/app/`，不顺手重做没要求的东西，不碰旧护栏。

> 校验分层：**开发中只跑脚本化的单元/组件测试（TDD）和轻量静态检查；E2E 一律留到功能全部完成后的 `/verify` 阶段。**

## 流程

1. **前置核对与安全快照**
   - 阅读 `docs/current-spec.md` 与 `docs/behaviors.yaml`，确认用户已拍板方案。
   - 立刻运行 `node scripts/workspace.mjs checkpoint save "开发前：<本轮简短标题>"`，给 `repos/app/` 留好可一键回滚的起点。

2. **TDD 受控实现（仅限 `repos/app/`）**
   - 先确认业务仓的快速单测入口：读取 `repos/app/package.json` 与 `workspace.manifest.json` 的 `probe.tddScripts`（如 `test:unit`），优先复用已有单测脚本；若项目还没有，先补一个最小单测入口（零依赖优先，例如 Node 24 可直接 `node --test` 跑 `.ts` 测试）。
   - 按 `docs/behaviors.yaml` 或 `current-spec.md` 先写一条**预期失败**的单元/组件契约测试（红灯），运行并确认失败原因正确。
   - 再写刚好让测试转绿的最小实现（绿灯），必要时重构；只跑相关单测，保持秒级反馈。
   - 遵循 `.agents/skills/_internal/keep-it-simple/SKILL.md` 的极简原则，优先复用现有代码和原生能力，不新增不必要的依赖或抽象。
   - **开发过程中不要运行 E2E（含 `playwright test` 全量）或完整生产构建**；也不要把 E2E 当开发期反馈工具。
   - 若此前在页面里加过 `?variant=A|B|C` 原型切换条，只保留用户选中的最终方案，**彻底移除切换条与未选分支**。
   - 严禁修改 `repos/e2e/specs/` 下已被锁定的旧用例（`guard-lock` Hook 也会强制拦截）。

3. **依托自动静态快检收尾**
   - 本轮结束时 `stop-check` Hook 只会运行 `repos/app` 中的轻量静态检查（`typecheck` / `check`），不会跑完整 `build` 或 E2E。
   - 若静态检查失败，按报错修业务代码（最多 2 轮自动修复）；若连续 2 轮无进展触发熔断，立刻停下用人话告诉用户卡点，不要盲改循环。
   - 收尾前确认本轮相关单测全绿即可，不需要提前跑全量 E2E。

4. **衔接独立验收**
   - 简洁说明本轮改了哪些功能与明确没动哪些部分。
   - 功能与单测都完成后，再提醒用户：接下来运行 `/verify`（或 `$verify`）交给独立裁判做真实截图 E2E 验收。
