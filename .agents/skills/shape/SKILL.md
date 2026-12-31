---
name: shape
description: 当用户提出新功能想法、想调整页面或逻辑、需要理清需求或先看原型方案时显式触发。
disable-model-invocation: true
---

# shape — 需求澄清与双模态高保真原型

在动业务代码之前，先用最少的问题把目标对齐，再用「能点、能看」的原型让用户拍板，避免做完再返工。

## 流程

1. **用 2-3 轮选择题收敛需求**
   - 每轮只问 2-3 个最关键的选择题（优先给推荐项），聚焦：给谁用、最核心的 1-2 个可见结果、哪些原有功能绝对不能动。
   - 不要一次抛出十几道工程问题，也不要问数据库选型或框架细节。

2. **落笔行为清单并拦住虚词**
   - 把达成共识的需求写成 `docs/behaviors.yaml` 条目（含 `id`、`module`、`title`、`precondition`、`action`、`expected_visible`、`must_not_break`）。这些条目同时是后续 `/build` 阶段 TDD 契约测试的验收依据。
   - 立刻运行 `node scripts/spec-check.mjs`；只要报错（缺字段、重号、出现模糊虚词），马上改写到肉眼可核对为止。

3. **按改动类型二选一产出原型**
   - **逻辑/规则/流程较复杂**：读取 [references/logic-prototype.md](./references/logic-prototype.md)，在 `docs/prototypes/` 下产出一个零依赖单文件交互 HTML，让用户亲手点完关键状态流转。
   - **界面布局/视觉风格改动**：读取 [references/ui-variants.md](./references/ui-variants.md)，在 `repos/app/` 的真实页面注入 `?variant=A|B|C` 分支和底部悬浮切换条，让用户在真实数据里直观对比 2-3 套方案。
   - 仅当是极小文案/配置调整时，可说明「无需原型，直接进决策单」。

4. **定稿冻结**
   - 请用户明确选定一个方案（例如「就选方案 B」）。
   - 把最终目标、已选方案、新增/调整的行为编号、明确不动范围写入 `docs/current-spec.md`。
   - 提醒用户：接下来输入 `/build`（或 `$build`）即可按这份定稿受控开发。
