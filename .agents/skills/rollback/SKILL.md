---
name: rollback
description: 当用户觉得改乱了、新功能不符合预期或想把业务代码回到上一个安全版本时显式触发。
disable-model-invocation: true
---

# rollback — 一键回到改前版本

只回滚 `repos/app/` 业务代码，**永远保护 `repos/e2e/` 独立护栏仓不被回滚或删除**，且恢复前自动留兜底快照。

## 流程

1. **用人话列出历史安全点**
   - 运行 `node scripts/workspace.mjs checkpoint list`。
   - 把快照按时间从新到旧整理成易读表格（编号、人话标签、时间、源码指纹短码），标记出标注 `[自动兜底]` 的条目。
   - 若尚无快照，明确告诉用户目前没有可恢复点，并检查 `repos/app` 自身 Git 历史。

2. **请用户明确选择目标版本**
   - 让用户指定要回到哪一个标签/编号，不要擅自替用户拍板回滚到很久以前的版本。
   - 一句话提醒：「回滚前我会先给当前代码自动留一份兜底快照，而且不会改动 `repos/e2e/` 里的任何测试护栏。」

3. **执行无损恢复**
   - 运行 `node scripts/workspace.mjs checkpoint restore <快照ID>`。
   - 确认输出中已生成恢复前自动备份快照 ID，且 `repos/e2e/` 完好无损。

4. **收尾提示**
   - 再次运行 `node scripts/workspace.mjs status`，用中文告知当前 `repos/app` 指纹已回到目标版本。
   - 提示：由于代码已变化，旧验收报告不再匹配，如准备重新发布请先运行 `/verify`。
