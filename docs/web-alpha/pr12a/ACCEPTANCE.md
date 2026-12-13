# PR-12a 集成验收

负责人林珈诚。对应 QA-01、AUTH-08、PRODUCT-02、DATA-07、UI-CLASS-10、UX-07。以[测试门禁](../WEB_TEST_GATES.md)和[实施图](../architecture/08-IMPLEMENTATION.md)为准。本文定义执行和判读方式，实际成绩随提交和任务编号归档。HTTP 0.7.0 和数据库 0028 未变。

## 先锁定首轮

1. 在前置验收完成后核对待测的干净提交、合成环境、当前浏览器版本、迁移唯一头和实际数据库版本。检查 [40 条预定义流程](../../../tools/pr12a/cases.json) 的每项需求、证据选择器和风险。每个流程只计一次。
2. 在宿主仓库根目录用下面的命令登记这次首测。参数来自此次实测，包含 Chromium、Chrome 和 Edge 的完整四段版本号。归档 `outputs/pr12a/campaign.json` 和对应提交目录内的清单、冻结记录及摘要。首测记录只创建一次，保留在独立归档中。
3. 逐批预先登记。普通来宾包准备后、送入 broker 前执行 reserve。一个包包含多个组时，为各组登记同一作业号。INT-4、INT-6 分开执行，使用 `tools/int3/submit.ps1 -AcceptanceScript tools/int4/acceptance.mjs -Pr12aFirst -KeepGuest` 和对应的 INT-6 路径，命令在提交前自动登记。预约失败立即停下，保留原登记。
4. 来宾任务停止后，核对实际运行、复制回执、原始 ZIP、源文件摘要、环境与日志。按组执行 seal，保留失败、缺失的结果及截图。无法归档时保留来宾现场。清理仅限已核对归属且无活动进程的临时副本。score 汇总前核对本地记录与独立归档。后续修复另记 SHA 和复测，原始票据、成绩和分母保持不变。

```powershell
$ledger = 'tools/pr12a/first_run.py'
python -I -B -X utf8 $ledger freeze --migration $migration --chromium $chromium --chrome $chrome --edge $edge
# 以下三条分别在每组执行前、归档后、所有组结束后运行。按阶段检查退出码。
python -I -B -X utf8 $ledger reserve $suite $job
python -I -B -X utf8 $ledger seal $suite
python -I -B -X utf8 $ledger score
```

| 组别 | 流程 | 执行入口和附属证据 |
| --- | --- | --- |
| int4 | 01–02 | 登录和退出、里程碑 1。保留运行及复制回执、源归档、browser.json、acceptance.json |
| int6 | 03 | 里程碑 2，课堂处理、导出、跨端复读，附同类证据 |
| recovery | 04–18 | r1 recovery 组的 test_int7_workspace_browser，核对每个场景截图及数据库结果 |
| stable | 19–23 | Chrome 的 tbd03_stable_browser.py，重置、重启、草稿满、录音满、清站点数据。另四个兼容场景和 Edge 不重复计分 |
| identity_media | 24–28 | r1 identity 与 media 同包，核对完整 JUnit、cache/formal-browser.json 和 capture/capture-browser.json |
| learning | 29 | r1 learning 组的 test_pr08b_browser，核对双端冲突和撤销的 sync/formal-browser.json |
| extra | 30–40 | 单独指定 tests/integration/pr12a_browser.py。11 个新账号各运行一次，核对 pr12a-workspace/result.json、截图和 JUnit |

所有批次均使用 VMware 隔离来宾。原始回执保留在 `outputs/int3/<job>` 或 `outputs/pr11b-backend/<job>`。40 项分母固定，≥38 项成功达到 95% 数值目标。未运行、跳过、缺证据及未封存都不计通过。任何越权、数据泄露、认证绕过、保存丢失、费用失控、未关闭 P0/P1 都阻止放行。工具在任一项未通过时仍返回非零。机器计分不能代签，原始登记的外部保管仍需独立落实。

## 另行批准的新候选验收

原提交 `a809025` 的第二批在 PostgreSQL 语句执行时触发超时，没到预期的提交前回滚检查。整批中止，E2E-24 至 26 未核实，27 和 28 缺失。保留本轮完整记录、分母、失败及单列的诊断复验。负责人同意修正测试后以同一清单对新提交独立验收一次，合并依据为新候选的独立结果。两轮不得拼接。此决定不批准发布。

1. 先在原提交完成七组封存、评分和独立归档。在修正后的干净提交重新完成前置核验。使用 `python -I -B -X utf8 tools/pr12a/first_run.py --reassessment` 加上前述 freeze、reserve、seal 或 score 子命令。INT-4 和 INT-6 在原参数之外同时传入 `-Pr12aReassessment`，仍由提交器预约。
2. 不带参数时保留原账本行为。另一次验收固定在 `outputs/pr12a/reassessment/`，独占创建一份 campaign，另存原提交与七份封存摘要。每一步都复核原件。必须是不同提交，清单按字节相同，不能使用旧作业。摘要与签署记录需独立保管，命令不核发授权。
3. 新候选 40 项至少通过 38 项，未核实、缺失、未执行、跳过及未封存均须为零。安全、数据丢失、费用相关项全部通过，未关闭 P0/P1 为零，保留回归、复审、CI 与其他既有验收要求。原轮及新候选任一风险都要跟进。工具仍在未全部通过时返回非零。

## 独立验证

- `tools/pr12a/identity.mjs` 作为 INT-3 追加脚本，仅全新单次合成作业为本次开启注销。核对同一位邀请加入的学生在两个设备上的课堂和采用版本，逐项比对采集、上传、转写、AI、同步状态，导出实际内容，检查跨账号、跨会话、CSRF 和注销后的拒绝结果。HTTP 202 只表示受理。注销与恢复的默认值不变。
- 来宾先用 `node --test tools/int6/pages.test.mjs` 核查分页异常，再执行上述独立流程。任务列表可能在未达到请求条数时提前分页。独立流程和 INT-6 都保留课堂筛选条件，逐页读到明确的空游标，并拒绝重复项或游标循环。独立流程在总结完成后按每页两条检查任务，必须读全转写、问答和总结。
- 宿主在同一提交使用 `python -I -B -X utf8 tools/pr12a/auth08.py` 加上覆盖所需 JUnit 节点的不重复作业号，保留缺项和重复项。另核计费并发、跨月、未知金额和阈值，保留原 Windows、DPAPI、Node、前后端、契约、全栈和 CI 回归。
- 单独指定 `tests/integration/pr12a_accessibility.py`，核查键盘、焦点、主题、窄屏、放大、强制色、取消删除和采集中的三个模态框。停止时使用绑定的课堂和采集代次，服务端未确认时保留重试和输入。页面编辑、未确认回执、已锁定的草稿会影响本课同步提示，云端列表保留其本身的状态。读屏器、物理设备、实际浏览器缩放、对比度和人工可用性仍需单独核验。
- 还原演练使用 `test_deletion_storage_restore.py` 和 `test_deletion_restore.py`。在独立测试库和已停写的媒体副本上校验清单，重建到新目录和端口，核验旧会话和票据被拒、已删版本和到期音频不复活、保留对象逐字节可读、外部删除台账重放幂等。核对 JUnit 中的转储及清单摘要、大小、数量和耗时。同一台来宾上的演练无法证明跨故障域恢复或满足正式 RPO/RTO。

## 失败及回退

保留上一套可用构建、原始账本及本地密文。按实际故障停止相关能力，保持停止采集和数据导出入口可用。不得降级 IndexedDB、重建开发预算或恢复已撤权的旧数据。合成验证不能替代 PR-12b 的真实设备和费用核验，部署需另行决定。
