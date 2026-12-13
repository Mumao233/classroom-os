# PR-12b 暂停收费期间的开发账本

在专用 Windows VMware 来宾内保存一份跨作业的 PostgreSQL 17 账本。只导入 PR-06a 的真实接口验证中已核对的一组脱敏合计。保留源摘要、请求数、输入量、输出量、按公开价估算的费用和实付额。不能从合计反推出每次调用的账单。没有逐笔供应商凭证的部分不生成缴费回单，不重复导入各子项。

按公开价估算的金额加入已知风险下限，免费抵扣不释放额度。暂未能归属的其他供应商、模型、账号、预留及未知敞口保留为未核定，可用余额为空。沿用累计 ¥100、风险达 ¥80 暂停新增的政策。数据库同时阻止授权、开关、账号、注册、任务、费用预留及发送许可。旧的预检逻辑只覆盖预留，不适用于本状态，继续拒绝实调。将来要恢复收费，须先完成历史对账、去重和专项授权，再独立评审迁移。不能重建、另开或改用副本获得新预算。

## 入口与边界

- **持久库** 位于来宾 `C:\j\class-assistant\private\pr12b-ledger-v1`，独立于测试副本、网站库及原有 POC。只在操作过程中监听 `127.0.0.1:55438`，完成后停止该实例。既有目录、连接占用、未确认停机、来宾 ACL 缺失或工具摘要不符均会拒绝启动安装。不要把该目录纳入测试清理。
- **凭据** 由来宾生成，持久保存使用当前 Windows 用户的 DPAPI。初始化使用私有目录中的一次性口令，初始连接后立即轮换。托管员与审计员分别使用 SCRAM，审计员仅有汇总视图的 SELECT 权限。审计模式只解密审计登录与安装标识。备份工具仅在子进程中接收瞬时连接凭据。脚本不读取百炼凭据，不调用外部服务。
- **宿主** 只准备按白名单打包的迁移、SQL、来宾执行代码和已复核汇总。先核实当前 VMware 目标、进程与启动时间、心跳、队列、Tools、IP、磁盘和只读共享。不改 broker 配置，不删除队列内容。脚本 `prepare.ps1` 只准备材料，未提交作业。
- **运行前** 确认唯一现存库没有绑定其他路径，没有相同作业正在进行。首次取已独立复核的 PR-06a 脱敏报告及 SHA-256，保存在宿主的私有项目证据目录。不要从候选文件本身自动接受一个新摘要。

## 首次安装和后续核对

在工作树根目录使用 PowerShell 7，`$brokerRepo` 为已核实的 web-pr03b-sessions 工作树。使用既有流程完成每次提交前检查。

```powershell
$broker = Join-Path $brokerRepo 'work/pr03b/vmware-broker'
$submit = Join-Path $brokerRepo 'tools/pr03b/vmware/submit.ps1'
$job = & ./tools/pr12b/ledger/prepare.ps1 -Action Install -BrokerRoot $broker -ReviewedReport $review -ReviewedSha256 $approved
$job | Format-List
```

仅首次执行 Install。脚本会安装 Alembic 0029、PR-11a 两份 SQL、开发预算与本次冻结约束。历史导入和同笔复核在单一事务中先后返回 true 和 false。重复凭证应无新增，摘要、金额、安装编号或原有风险不匹配均拒绝写入。已有目录拒绝再次初始化。后续每个操作单独准备一次新作业，安装编号取自宿主已归档的首次成功回执。

```powershell
$job = & ./tools/pr12b/ledger/prepare.ps1 -Action Audit -BrokerRoot $broker -ExpectedInstallation $installation
```

用同一命令把 Audit 换成 Backup 或 RestoreCheck。Backup 导出当前库的自定义格式逻辑备份。RestoreCheck 同样导出，再用 pg_restore 在本实例新建的隔离库中执行单事务恢复。隔离目标只允许托管员连接，核对安装编号、历史摘要、金额、关闭约束、登录角色数和审计可见范围，确认一致后释放该临时库。不会覆盖原库。校验失败保留异常现场。

## 提交及归档

每个 `$job` 提交一次。按现有 broker 的超时约定，未确认结束时查已有作业的 done 回执、来宾进程和现场，不能重发。传输成功和来宾退出码要分别检查。以下示例使用宿主的私有、被 Git 忽略的 `outputs`，每个编号单独归档。

```powershell
$dest = New-Item -ItemType Directory -Path "outputs/pr12b-ledger/$($job.Id)"
$job | ConvertTo-Json | Set-Content -LiteralPath "$dest/submission.json"
if ((Get-FileHash -LiteralPath $job.Script).Hash -ne $job.ScriptSha256) { throw 'Script digest mismatch' }
& pwsh -NoProfile -File $submit -Id $job.Id -Kind run -Script $job.Script -TimeoutSeconds 600
$done = Join-Path $broker "done/$($job.Id).result.json"
Copy-Item -LiteralPath $done -Destination "$dest/run.json"
$run = Get-Content -LiteralPath $done -Raw | ConvertFrom-Json
if ($run.BrokerError -or -not $run.Result.TransportSucceeded) { throw 'Unconfirmed transport' }
Copy-Item -LiteralPath $run.Result.StdOutPath -Destination "$dest/stdout.log"
Copy-Item -LiteralPath $run.Result.StdErrPath -Destination "$dest/stderr.log"
$line = Get-Content -LiteralPath "$dest/stdout.log" -Raw
if ($line -notmatch 'sha256=([a-f0-9]{64}) exit=') { throw 'No confirmed archive' }
$archiveHash = $Matches[1]
$copyId = "$($job.Id)-evidence"
& pwsh -NoProfile -File $submit -Id $copyId -Kind copyFrom -GuestPath $job.GuestEvidence -TimeoutSeconds 180
$copied = Join-Path $broker "done/$copyId.result.json"
Copy-Item -LiteralPath $copied -Destination "$dest/transfer.json"
$copy = Get-Content -LiteralPath $copied -Raw | ConvertFrom-Json
if ($copy.BrokerError -or -not $copy.Result.Succeeded) { throw 'Archive unavailable' }
Copy-Item -LiteralPath $copy.Result.HostPath -Destination "$dest/evidence.zip"
if ((Get-FileHash -LiteralPath "$dest/evidence.zip").Hash -ne $archiveHash) { throw 'Archive digest mismatch' }
Expand-Archive -LiteralPath "$dest/evidence.zip" -DestinationPath "$dest/verified"
$result = Get-Content -LiteralPath "$dest/verified/result.json" -Raw | ConvertFrom-Json
if ($run.Result.GuestExitCode -ne 0 -or -not $result.passed -or -not $result.stopped -or
    $result.source_sha256 -ne $job.SourceSha256 -or -not $result.audit_read_only -or
    $result.summary.approval_present -or $result.summary.billing_enabled -or
    $null -ne $result.summary.available_microyuan -or $null -ne $result.summary.unresolved_microyuan) {
    throw 'Keep failure evidence and do not retry'
}
if ($result.action -in 'backup','restorecheck') {
    if ((Get-FileHash -LiteralPath "$dest/verified/ledger.dump").Hash -ne $result.backup_sha256) {
        throw 'Dump digest mismatch'
    }
}
if ($result.action -eq 'restorecheck' -and -not $result.restore_verified) { throw 'Restore unconfirmed' }
```

首次对照 `result.summary` 与已核报告，独立保留 `result.installation_id` 与各项摘要。后续每次核对相同安装、来源与录入时间。首次成功后至少再作一次 Audit 和 RestoreCheck。只允许清理已确认归档且停止的当次临时作业目录。不能删除持久目录、共享依赖、未确认现场或其他作业。

## 恢复边界

逻辑备份包含库内模式、权限和已暂停的账本数据，排除集群级密码、角色口令和 DPAPI 文件。宿主备份不得入库或公开。恢复演练依赖原集群角色，不能证明整台虚拟机损失后的灾备已通过。整机损失时先隔离原实例并核实唯一权威账本，再在受控 PG17 恢复环境按同版迁移和最小权限重建同名角色，另行生成并绑定登录凭据，使用已校验的宿主备份还原到空库。不得执行首次历史初始化。重新核实安装编号、源摘要、已知风险与未知状态、关闭约束、角色授权、原始证据和新集群绑定后方可恢复只读审计。脚本不会自动改绑或接管其他集群。
