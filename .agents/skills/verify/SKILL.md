---
name: verify
description: 当开发完成需要验收测试、检查是否改坏旧功能或生成可视化验收报告时显式触发。
disable-model-invocation: true
---

# verify — 独立裁判验收（功能完成后的 E2E 门禁）

独立裁判只认真实运行结果、非空截图证据和一致的源码指纹。**宁可黄灯未验证，绝不假装绿灯。**

> E2E 只在功能与开发期单测都完成后于本阶段统一执行；开发过程中由 `/build` 的 TDD 单测负责快速反馈，不要提前跑 E2E。

## 流程

1. **校锁与补齐新用例**
   - 先运行 `node scripts/fingerprint.mjs --verify-lock`，确认已锁定旧护栏完好未篡改。
   - 若 `docs/behaviors.yaml` 有本轮新增行为，在 `repos/e2e/specs/` 下**新建**对应测试文件（严禁改动旧的已锁定用例）。非视觉接口用例须显式标记 `[no-visual]` / `visual: false`。

2. **执行独立裁判脚本**
   - 确保 `repos/app` 已可访问，运行 `node scripts/guard-run.mjs`（无浏览器环境时可用 `--mock-results` 或 `--dry-run` 验证链路，但 `--dry-run` 必判 `unverified`）。
   - 脚本会核对测试前后 `repos/app` 指纹是否一致、是否零用例、是否缺真实截图，并生成 `reports/latest.json` 与 `reports/latest.html`。

3. **派独立只读 Subagent 盲审实测截图**
   - 存在实测截图时，派一个全新的只读子代理（不要带开发过程结论）盲审截图与对应 `expected_visible` 描述，核查是否存在空页、报错弹窗、白屏或「拿错误页凑数」。
   - 若子代理发现视觉与行为描述不符，视为业务缺陷并标红停手。

4. **失败定性与严守铁律**
   - 凡是**业务断言失败**，立刻定性为业务缺陷并停手汇报，**严禁修改、放宽、跳过或删除旧测试来凑绿灯**。
   - 若为环境/脚本异常（`script-or-env`），明确说明缺少什么条件或需要修复哪处脚本问题，绝不把 `unverified` 当 `passed` 报给用户。

5. **交付报告**
   - 给出 `reports/latest.html` 路径、当前源码指纹与三态结论（`passed` / `failed` / `unverified`）。
   - 仅当 `passed` 且截图盲审通过时，告知用户可以进入 `/ship`（或 `$ship`）。
