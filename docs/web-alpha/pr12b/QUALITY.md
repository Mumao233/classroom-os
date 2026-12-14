# PR-12b 同源基准、长时采集、真机与账单核对

负责人为林珈诚。ASR 实调沿用“PR-06a 的真实接口验证”。本工具只读离线脱敏材料，不连供应商、启用麦克风、取凭据、签发许可或修改账本。

依据为 [PRD 第 7、26、27、37 页](../Classroom_OS_Web_Alpha_0.1.0_PRD_v1.2.pdf)、[ASR-02、QA-01 至 QA-03、A8 与 A9](../architecture/10-TRACEABILITY.md)、[测试门禁](../WEB_TEST_GATES.md)和[决策表](../DECISIONS.md)。[PR-06a 实调计划](../pr06a/REAL-API-PLAN-20261117.md)说明累计用量与许可的口径。[既往短片验收](../pr06a/REAL-POC-CLOSEOUT-20261119.md)只能作为历史记录。旧样本、旧授权、短片前缀匹配、试用抵扣说明均不能充当这批结果。

## 设备输入边界

[设备输入适配器](../../../web/frontend/src/capture/microphone-source.ts) 仅供后续获批的设备环境接入。当前应用入口没有导入它。默认和合成构建均检查产物中没有设备请求，INT-3 的权限策略继续禁用麦克风。[定向回归](../../../web/frontend/tests/pr12b-microphone.test.ts) 只使用模拟音轨和模拟权限响应。

采集会话向输入端传递本课、采集代次、租约标记及停止信号。每次打开前须由前台安全页面针对本次代次单独提示，经用户点击才可请求音频。旧授权、后台页面和失效租约不能开始采集。停止时取消等待并关闭音轨，迟到的许可直接释放。音轨中断、页面隐藏或音频上下文异常时停止，不能自动改用合成输入或重新请求。

[授权对话框](../../../web/frontend/src/app/MicrophoneAuthorization.tsx) 供独立获批环境接入。设备宿主须为每次登录单独建立控制器，将本课堂、代次、租约序号、用户已同意的版本及服务端用途原文绑定到同一请求。展示和点击时分别核对。用户取消后立即停止该输入，使用原停止操作核实服务端结果。浏览器仍可能保留权限请求，迟到许可一律释放。[界面用例](../../../web/frontend/tests/pr12b-prompt.test.ts) 只注入模拟回调。

页面分开显示录音恢复验证、麦克风授权和输入准备。已启动的音轨、页面或音频上下文中断会立即停止输入。每代次在当前页面内记录首个原因与尾帧处理后的采样边界。结束时再核一次，避免中断先于轮询被遗漏。撤权或关闭会话后清除。HTTP 0.7.0 的 `known_gaps` 只表示已知的采样区间。未知时长保留待核，不能按墙钟估算、写入空区间或当作已跨设备保存。

启用前须另行核准真机与麦克风测试，连接设备宿主与正式用途文案，核对服务端同意记录、实际设备中断与缺口、尾帧及停止后的设备状态。合成环境的文案、开关和回执不能用于真机授权。

## 准备与执行

1. 实测前核对 PR-12a 基础验收及候选完整提交号。先由负责人核准素材来源和处理环境，再在私有环境制作计划。记录人在授权范围内核对原件、有效期、处理目的、留存与撤回方式。实际收费、真机与麦克风逐项确认。Filetrans 另需 PR-06c 对照授权。缺授权时只做合成自检。
2. 在来宾的项目根目录以 Python 3.11 或更新版本操作。为每批生成独立的 `q-` 加 16 位小写十六进制标识。输入存放在 `work/pr12b/quality-input/<批次>/`，产物位于 `outputs/pr12b/quality/<批次>/`。这两个目录受仓库忽略规则保护，仍要另配私有访问权限。仅接收普通文件，每份 JSON 至多 40 MB。源目录及其父级不使用链接或重定向。
3. 先写 `plan.json` 与 `approval.json`，执行 `seal` 后独立保管 `seal.json` 的摘要和原始授权。封存动作不允许任何实际采集。采集系统须自行核验最新授权、费用策略与 PG 许可。导出完整 `observations.json` 后执行 `score`，保管 `report.json` 的原始字节。正式报告后取得签署的门槛，准备 `rubric.json` 再执行 `review`。
4. 输出独占创建。作业中断、撤回或纠正时保留失败记录及未知费用，停止后续调用，按授权约定限制访问和处置副本。不得覆盖报告、重挑样本、清除失败或为补凭证重放已发送音频。迟到账单另保留带原批次关联的更正记录，回到原始账本复核。当前脚本不改写已生成报告。

```powershell
python -I -B -X utf8 tools/pr12b/test_quality.py -v
python -I -B -X utf8 tools/pr12b/quality.py seal $campaign --candidate $candidate
python -I -B -X utf8 tools/pr12b/quality.py score $campaign --candidate $candidate
python -I -B -X utf8 tools/pr12b/quality.py review $campaign --candidate $candidate
```

上面后三行分别对应不同阶段，不能连跑。`$candidate` 为已核准的 40 位小写提交号，`$campaign` 为本批标识。退出码 1 表示材料无效或读写失败，2 表示合成、缺项或未达已签数值，0 只表示该步的机械核对未发现问题。任何结果都不自动批准质量、收费、开放或发布。必须保留来宾实际退出码和完整日志。

## 输入约定

[内存夹具](../../../tools/pr12b/test_quality.py)的 `fixture()` 提供三份文件的字段结构，包含虚构日期及摘要。不要把它当作实测证据。所有时间均为含时区的 ISO 8601。金额用整数微元，1 元等于 1,000,000 微元。采样统一为单声道 16 kHz PCM，区间按零起点左闭右开。摘要为 64 位小写十六进制。文件摘要取原始字节 SHA-256，私有身份值采用该批专属的带密钥别名，同一身份保持一致。原件、别名映射和钥匙在受控环境分开保管。

### 冻结计划与范围

- `plan.json` 包含 `sha`、`kind`（`real` 或 `synthetic`）、`profile`（`nfkc-casefold-han-digit-v1`）、`stream`、`filetrans`、`glossary`、`stable_majors` 和 `clips`。合成音频可以是获准真实实测的输入，离线构造的识别结果与设备观察只能用 `synthetic`。
- 运行配置冻结 `model`、`region`、`protocol`（SDK、API 族与版本摘要）、`parameters`、`price`、`tariff_at`、`workspace` 和 `meter`。北京区域主模型用 `qwen-audio-3.1-asr-flash-streaming`，按实际输入输出 Token 核。独立对照用 `qwen-audio-3.1-asr-flash-filetrans`，按已核实的 Token 或时长规则。相同基础参数下，无词表为 `baseline`，固定词表摘要对应 `hotwords`。无授权或能力不支持时，`filetrans` 或 `glossary` 可为空值并保留待核项。预录回放到实时模型不算 Filetrans 或真机长时。
- `stable_majors` 为 Windows Chrome、Windows Edge 和 macOS Chrome 各自最近两稳定主版本，按升序写入整数。以签署的官方版本清单和验证日期人工复核。
- `clips` 固定 C01 至 C30，英文金融经济 5、英文数学理工 5、中文课程 5、英语为主的中英混合 10、口音或噪音或远距离 5。每段 60 至 180 秒，绑定不同 `pcm`、来源凭据 `source`、人工核定稿 `human_reference`、`group`、`lang`、`samples`、`reference`、`terms`、`speech_start` 和 `sentence_ends`。声学组也需注明评分语言。核实素材权利、切片范围、重复和近重复、人工稿与原音逐句对应。术语按参考单位索引登记每次出现的非重叠区间。语音起点和每句结束点使用原采样索引。
- `approval.json` 绑定 `scope=PR-12b`、`plan` 文件摘要、相同 `kind`、`granted`、`expires`、`max_requests`、`max_samples` 和 `budget_micro`。后者从已批准的该批上限取得，不能充当开发累计预算。真实 `proofs` 含 owner、materials、physical_devices、microphone、paid_calls、budget、privacy 各项原件摘要，必要时另加 filetrans。合成模式为一个空对象。摘要格式有效不代表签署人、时间或文件可信，需另验原件、签名、版本、来源和撤回状态。

### 观测与质量

`observations.json` 绑定 `seal` 文件摘要与 `observed_end`。每个 `clips` 或 `captures` 记录采样总量、PCM 摘要、网络、起止时刻、唯一现场凭证 `proof`、结果终态 `terminal` 和全部 `requests`。采集、真机检查与调用必须在批准的时间窗内。账单可事后回收。必须留存单调时钟证据，跨设备墙钟不能直接相减。

- 每个片段在每个条件仅有一个计分位置，绑定 `id`、`mode`、`glossary`、`reference_sha`、`config_sha`。使用相同 PCM，供应商不能看到参考稿、术语标注或其他条件答案。在取得内部许可的私有环境内对人工稿与持久化的最终识别稿调用 [mask](../../../tools/pr12b/asr_metrics.py)。每段用独立的随机密钥，至少 32 字节，该段各条件共用。只带入 `reference` 和 `prediction` 两组 HMAC 标记。它们仍能揭示重复与长度特征，不随报告公开，也不提交 Git。
- 英语以小写 ASCII 单词计，保留词内撇号。中文逐字，混合用英文词和汉字。统一 NFKC 与 casefold，英文和混合的连续数字成组。紧邻数字的正负号、百分号及数字间的小数点、逗号、斜杠、冒号单独计入，其余标点省略。每个序列至多 2048 单位，超限暂停核查，不能截断。公式、专有名词、口音与语义须另外审查。
- 每段独立做等权编辑距离，回溯平局依次优先对角、删除、插入。分语言汇总替换、删除、插入总数除以参考单位总数得到 WER、CER、MER。术语须连续精确对齐，命中次数除以标注出现次数。报告列出每段分组与计数，未交全、无终稿或缺观察的片段列在 `excluded`，不计作成功或零错误。条件不完整不能比较。
- `first_ms` 与 `stable_ms` 均相对第零个 PCM 样本在采集端的时刻，以真实首次出现有意义字幕和逐句稳定展示为准。分别减去参考语音起点和对应各句结束采样时间，按最近秩统计 P50/P95 和样本数。禁止用握手、空白 partial 或后端返回时间代填。首字幕 P95 不超过 3 秒是优化目标。Filetrans 的这两项必须为空值，另查作业耗时。
- 长时 `captures` 逐次记录 `epoch`、`microphone`、`device`、`owner`、`durable_samples`、`disconnects`、`recovered`、`gaps`、`peak_memory_bytes`、`peak_buffer_bytes`。同一账号或硬件不能同时计两轮。核对至少三次各 90 至 120 分钟的实际前台麦克风采集，含首尾帧、断线恢复、采集缺口、真实时长、完整持久化及发送覆盖。脚本只能识别明显过短的经过时间，仍须对照前端时轴、后端确认和现场记录排除循环、加速后空等与挂起。

每轮的 `gaps` 必填。已核实的缺失采样数为 0 至总采样数之间的整数。发生中断但无法确认缺失量时填 `null`，报告保留 `gap_samples=null` 和 `unknown_gap_samples`，该轮不计入完整采集，费用继续核算。

### 请求与账单

1. 从 PG 和供应商记录逐项导出，核对提交前预留、一次性许可已消费及提交成功。以 `ledger_sha` 和 `ledger_count` 绑定完整请求清单。每次调用保留独立的 `id`、`attempt`、`reservation`、`permit`、`provider_request` 别名，以及 `start`、`end` 采样区间、`submitted_at`、`accounting_sha`。计量分窗时，按原请求归集其完整预留与许可清单并复核原件，不能把一次累计用量分发多次。重叠区间须另核重复与收费，工具拒绝直接计分。
2. 费用 `final` 独立于结果终态。`usage` 用完整的 `input_tokens`、`output_tokens` 或已核实的 `duration_ms`。每个供应商请求只记累计终值，留存高水位和冲突原件。未知的用量、原价 `gross_micro` 或请求号用空值，保留已知部分及未知敞口 `exposure_micro`，未结算不能填零敞口。不能把免费额度当安全预算，不能自动重试 unknown。
3. `invoices` 每行保存 `line`、`requests`（本地请求别名列表）、`slot`、`workspace`、`price`、`period`、`usage`、`gross_micro`、`discount_micro`、`net_micro`、`verified`。一行可对应多次完整请求，同一请求不得重复匹配。账单跨行拆分先留原件并人工复核归并，无法可靠归属就保留缺口。原价须等于优惠与实扣之和。提交月份按北京时间列示，账期按原单另列，必须人工核算跨月、舍入与赠金。
4. 清单总数、账单归属、用量或原价不符时不能认定净额。调用次数上限同时核对请求明细和账本总数。批次风险 `reported_risk_micro` 按每行账单分别取原价与该行请求的已知原价加未结敞口合计中的较大值，再加未入账请求的已知原价和未结敞口。不同账单行的差额不能相互抵销，优惠不冲减风险。聚合行仍须对照原件确认归属与内部差额。脚本仅事后核对该批上限和输入账本，不能自行证明计价准确、全部调用已上报或账户整体仍有余额。另按集中预算、当前版本价表、真实配额与服务端账本核算累计开销、满额风险及停止线。

### 真机、故障与人工复核

林珈诚决定自行组织小组后续实测跨设备兼容性。保留下列平台和能力清单，逐项附上已有的结果和证据。未测覆盖统一标为「待小组实测」，不计为通过，不再作为 PR-12b、PR-12c 合并或上线的前置条件。实际失败保留原件，涉及安全、保存丢失、隐私和费用的发现仍按原规则阻断。未经验证的能力不列入支持承诺。

目标版本 `stable_majors` 用于列清单，`browser_version_review` 核对实际运行版本及目标依据，不要求每种设备都已有结果。无实测的组合不伪造设备行。原件、设备标识、时间和证据摘要照常校验。三轮长时采集仍须逐轮关联已获准的实体设备、麦克风、HTTPS、权限、格式、上传与回放记录，并验证恢复、采样和持久化完整性。允许在同一设备分时采集。布局、无障碍、故障复核、质量、费用和签署要求不变。

`report.json` 和 `threshold-review.json` 将覆盖缺项保存在 `compatibility.pending`，列出平台、版本及缺少的能力。`physical_test` 表示尚无该目标的真机记录。此清单独立于阻塞项 `issues` 和质量阈值，`report.md` 单列跟进项。保留已封存报告及原始摘要，旧候选用原版本核对，不修改历史成绩。后补的实测证据另行关联原候选、版本和日期，不能覆盖原始观测。

- `accounts` 记录 2 至 3 个获准内部账号的数量。`devices` 按硬件与浏览器版本逐项填写 `id`、`hardware`、`os_build`、`platform`、`version`、`physical`、`checked_at`、`proof`、`checked`、`capabilities`。版本需要带点的实际版本号。分别检查安全连接、权限、格式、上传回放、IndexedDB、主题和无障碍。记录已验证范围与限制，发现失败的能力不能列为支持。
- 一级验证 Windows Chrome、Windows Edge 和 macOS Chrome 的课堂、同步和复习。macOS Safari 验证权限与录音格式，桌面 Firefox 验证课程与笔记。iPadOS Safari、iOS Safari、Android Chrome 分列阅读、管理、复习和前台录音能力。不能用浏览器模拟代替真机，不据此承诺后台或锁屏连续录音、内置浏览器正式支持。
- `layouts`、`faults`、`reviews` 为逐项原件摘要映射。键名见 [校验脚本](../../../tools/pr12b/quality.py) 中的 `LAYOUT`、`FAULTS` 和 `report`。缺项留空映射或省去对应键。只把审查确认的项目列入，失败记录单独留存，不凭摘要补签。
- 布局材料应覆盖桌面、平板、手机横竖屏、软键盘和安全区、320 CSS px 重排、200% 缩放、键盘、读屏、减动效与最差混合对比度，并附双主题和跟系统下各状态、低特效、长公式与长时资源记录。故障材料核对客户端离线、供应商断流、服务重启、重复帧、超时、刷新、越权拒绝及七天删除。
- 人工核对同源与防泄题、文件演示和真流、主要网络、限额并发与性能、费用与隐私、浏览器版本依据。总结逐项追溯事实、数字、公式、缺步和来源，保留脱敏错误样例、严重性、处理人及回归结果。此工具不做 AI 语义判定，也不代替 PR-12a 的预定义 E2E、P0/P1 清零或 PR-12c 的独立签署。

## 门槛复核与交付

`report.json` 是正式数值输入，`report.md` 供人阅读。缺项不能移除。TBD-07 在正式基准后由质量与产品共同确认，真实学生开放前冻结。以 `rubric.json` 的 `report` 绑定报告文件摘要，填写真实 `signed_at`、`signed_thresholds_sha`、`tbd09_sha` 和 `tbd11_sha`。每个条件在 `limits` 下逐项给出 `WER_max_ppm`、`CER_max_ppm`、`MER_max_ppm`、`terms_min_ppm`，单位为百万分之一。比较使用整数交叉乘法。没有签署就不填数值和执行这一步。若正式签署的指标不同，先改版本并复核方法，禁止自行补阈值。

`threshold-review.json` 只列数值未达项与证据缺口。保留外部封存摘要和授权原件交叉核实，检查签署是否有效及支持范围是否需要收窄。受控证据按授权保存，跨环境交接限脱敏汇总。截图和失败现场先去除姓名、设备识别信息、课程内容、凭据和供应商标识。来宾任务结束并验证归档一致后，方可依项目约定清理本次副本。
