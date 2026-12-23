---
name: ship
description: 当验收报告为绿灯 passed、用户准备将当前版本发布上线或推送到远端时显式触发。
disable-model-invocation: true
---

# ship — 安全发布上线

生产发布属于高风险动作：必须先通过源码指纹全绿核验，再把确认权交给用户本人。

## 流程

1. **检查同指纹全绿状态**
   - 运行 `node scripts/workspace.mjs status --json`。
   - 必须同时满足：`latestReport.status === "passed"`、`latestReport.matchesCurrentApp === true`、`guardLock.ok === true`。
   - 若任一条件不满足，立刻停止并引导先补 `/verify`，禁止尝试绕过 `deploy-gate` Hook。

2. **探测可用发布通道**
   - 读取 `workspace.manifest.json` 的 `deploy.channels`（如 `vercel`、`cloudflare`、`custom`），结合本机 CLI 探测结果确定发布方式。
   - 若未安装对应 CLI 或未登录账号，按 `setup/references/blocker-card.md` 展示三段式卡点卡片并停下等待用户处理。

3. **输出 L2 人话二次确认卡片（必停）**
   - 列出以下关键信息，等待用户明确回复「确认发布」：
     - 即将发布的业务仓指纹（短 8 位）与最近验收时间
     - 验收报告摘要（通过条数、报告路径 `reports/latest.html`）
     - 目标发布平台与将执行的具体命令
     - 影响范围与回滚退路（可用 `/rollback` 一键回到发布前快照）

4. **执行发布与线上冒烟**
   - 收到用户明确确认后，才执行实际发布命令。
   - 发布成功后，访问线上地址做一次基础冒烟确认（首页标题可见、无 404/500 白屏），汇报最终线上地址与本次发布指纹。
