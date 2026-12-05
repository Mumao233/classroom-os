# INT-5 课堂处理与后台读取

负责人林珈诚。分支 `feature/web-int5-classroom`，基点 `e37b41e41365476d49c31e75eb18de7b700374f5`，HTTP 契约 0.5.0。实现对应 UI-CLASS-07/08/09、UI-REVIEW-07/08/09、COST-02、QUOTA-01，以及后台状态和审计读取。验收口径见[裁决第 2、3、4、7 节](../coordination/INT1-CONTRACT-DECISION-20261202.md)。

## 行为与实现位置

| 入口 | 行为 |
|---|---|
| `listSlides/createSlide/updateSlide` | 课件属于本人和单一课堂，只能挂载同课堂已校验的图片。时间范围按更新后的整行检查；CAS 追加不可变版本，回执定位当次版本。列表包含逻辑移除项，按 `start_ms ASC,id ASC` 续页。 |
| 删除与导出 | 当前列表、历史版本、解释引用、导出任务及下载依赖均受媒体和课堂授权约束。图片完成物理删除时，原擦除流程同时清理其课件版本。ZIP 2.1 导出当前版及历史版，相同字节只打包一次。阅读导出保留 WebP 和课堂时间；ZIP 沿用原格式对 PNG/JPEG、七天时间范围的限制，超出返回 409。保留原导入清单，缺少版本依据的旧图片不回填为原生课件。 |
| `listTasks/getTask` | 两个入口共用逐任务详情投影与授权，覆盖问答、解释、总结及批次、实时 ASR、Filetrans、导入导出。省略课堂筛选可见无课堂任务；导入校验目标课程，成功后再校验将要返回的课堂，导出校验来源及依赖，取消与创建、确认的回执重放走同一投影。一页内每个课堂只授权一次，锁保持到事务结束；部署关闭某类读取器时，列表略过该类任务，单项读取仍返回 503。按课堂和状态取交集，以 `created_at DESC,id DESC` 分页。旧任务的空供应商结果按已持久的提交或收费风险证据投影。 |
| `updateQuestion` | 只接受基础修订和 `understood`；冲突报告当前修订。同键同体重放原修订和理解标记，先核对当下权限，回执不另存正文与引用。响应含已发布回答，因此与 `getQuestion` 受同一读取开关约束，关闭时返回 503 且不写入。 |
| `prepareGeneration/executeGeneration` | 解释复用问答计划与 worker。最近 30/120 秒读取正式转写，使用课堂时间；512 段上限只计所选片段或时间窗内的片段，不计整堂课；意群按可核验的正式片段集合；课件默认取当前未移除页，也可精确指定版本与哈希。冻结目的地、问题提示、范围、价格、图片方向、字节摘要及时间。超出图片别名或上下文预算明确拒绝，发送图片须显式确认。 |
| 结果与重试 | 成功后按 `Task.result_id → Question.id → source_snapshot_id` 读取，引用限本快照。逻辑移除的课件退出新选择，已冻结引用在原媒体仍获授权时可读。失败、取消、UNKNOWN 均不发布正文；核对只完成已有结果。重试在同一事务重验原 attempt、来源、目标、首次执行的同意、价格、期限、总预算与产品额度，唯一后继绑定原 attempt。同键同体返回同一后继，同键异体或异键并发冲突均为 409。UNKNOWN 保留原预留与风险，确认后新建预留；已确认零费用的失败可显式重试。 |
| 总结重试 | 对根任务提交实际失败批的 attempt。新根只派发选中批次，其他成功批次保留原任务 ID、不可变结果和逻辑顺序。逐次预留费用，同一用户总结只消耗一次总结额度。已有后继的旧根收到迟到结果后，若只剩从未发送的批次，转为 `failed/BATCHES_INCOMPLETE`，结果和费用保留，不再占用进行中名额。完整结果发布为候选，采用仍须另行 CAS。 |
| `adminGetHealth/adminListAudit` | 每次读取及续页验证管理员和 TOTP。健康读取数据库计数、已提交的 worker 续租心跳、最近成功备份确认，事务结束后再探测私有对象服务；空队列为 0，无心跳或备份为 null，必需统计不可读返回 503。审计仅返回六种管理写操作，目标账号已删除的记录在分页前滤除，原始审计行保留，按 `created_at DESC,id ASC` 续页。调额与开关记录须匹配相同主体、操作与操作键的 HTTP 回执。 |

课件和任务列表默认 50、最大 100。签名游标复用 operations 仓储，绑定账号、操作、父级、筛选和排序；本次设定有效期一小时，错用 422，过期 409。管理员身份不扩大课堂内容权限。

### 改动文件

下表中应用层、领域层、入口及基础设施的路径均相对 `web/backend/classroom_web/`。

| 目录 | 文件 |
|---|---|
| `entrypoints/` | `classroom_http.py`、`http.py` |
| `application/` | `asr.py`、`billing_browser.py`、`capture.py`、`portable_snapshot.py`、`qa_browser.py`、`qa_context.py`、`qa_worker.py`、`review_browser.py` |
| `domain/` | `billing.py`、`qa.py` |
| `infrastructure/` 课件、课堂与分页 | `slide_repository.py`、`classroom_repository.py`、`operations_repository.py`、`database.py` |
| `infrastructure/` 生成、采集与账本 | `explanation_repository.py`、`generation_retry.py`、`qa_provider.py`、`qa_repository.py`、`qa_schema.py`、`review_generation.py`、`review_schema.py`、`task_repository.py`、`task_schema.py`、`capture_repository.py`、`filetrans_repository.py`、`billing_repository.py`、`billing_integration.sql` |
| `web/backend/migrations/versions/` | `0021_classroom.py`、`0021_classroom.sql`、`0021_explanation.sql`、`0021_ai_retry.sql`、`0021_admin_reads.sql` |
| `web/backend/tests/integration/` 新用例 | `test_int5_slides.py`、`test_int5_classroom.py`、`test_int5_explanation.py`、`test_int5_retry.py`、`test_int5_task_http.py` |
| 同目录既有测试与设施 | `conftest.py`、`test_capture_recovery.py`、`test_data_foundation.py`、`test_pr07a_sources.py`、`test_pr11c_migrations.py`、`test_trusted_device_guard.py` |
| 交付说明 | `docs/web-alpha/int5/IMPLEMENTATION.md` |

## INT-3 构造与挂载

以下为合成来宾组装片段。复用同一个 `auth`、`Database`、私有媒体、删除门禁和已有的 ASR、Filetrans、导入导出服务。创建 `Database` 时传入该实例稳定、至少 32 字节的 `cursor_secret`。两个价格对象分别取自来宾已生效的问答和总结合成计价记录，包含 `id`、`revision`、`model`。下面的预算数字为合成联调示例。

```python
from classroom_web.application.billing_tasks import BillingTaskLifecycle
from classroom_web.application.qa_browser import QaBrowser
from classroom_web.application.qa_worker import QaWorker
from classroom_web.application.review_browser import ReviewBrowser
from classroom_web.application.review_worker import ReviewWorker
from classroom_web.entrypoints.http import create_app
from classroom_web.infrastructure.qa_provider import FakeProvider
from classroom_web.infrastructure.review_provider import FakeReviewProvider

def simulation_config(price, output_tokens):
    return dict(
        enabled=True, billing_required=True, price_id=str(price.id),
        price_version=price.revision, maximum_cost_microyuan=100_000,
        input_token_budget=8192, max_output_tokens=output_tokens,
        destination=dict(provider="fake", model=price.model, region="synthetic",
                         configuration_revision="int5-synthetic-v1"),
    )

lifecycle = BillingTaskLifecycle(reconciler_engine)
qa = QaBrowser(auth=auth, database=db, config=simulation_config(qa_price, 128),
               billing=lifecycle)
review = ReviewBrowser(auth=auth, database=db, config=simulation_config(review_price, 1024),
                       billing=lifecycle, qa=qa)
app = create_app(
    auth=auth, contract=contract, origin=origin, classroom=True,
    deletion=deletion, media=media, media_spool_directory=spool,
    capture=capture, asr=asr, filetrans=filetrans, portable_jobs=portable_jobs,
    billing=billing_browser, billing_admin=billing_admin, qa=qa, review=review,
)
qa_worker = QaWorker(db, scheduler, FakeProvider(), worker_id="int5-qa",
                     billing=lifecycle, enabled=True)
review_worker = ReviewWorker(db, scheduler, FakeReviewProvider(), worker_id="int5-summary",
                             billing=lifecycle, enabled=True)
```

`contract` 为正式 OpenAPI 字典，`origin` 为部署的确切 HTTPS origin。`scheduler` 使用已有 `PgTaskScheduler` 的调度角色，`reconciler_engine` 为账本核对角色。问答和解释共用 `qa-deterministic-v1`，总结使用 `review-deterministic-v1`。对应价格行必须是 `synthetic=true`，目的地、币种、费率和预算按现有账本配置。开启合成账本及相应产品开关，解释沿用 `ai_interaction / interactive_month_count`（默认 20/36）。INT-3 从其 worker 循环调用两个 worker 的 `run_once()`。图片模式只使用获授权的版本元数据产生本地合成结果，图片展示走原媒体读取接口。

## 长课的响应时间

问答与解释的选段、快照各用一条语句读取来源及其版本，读取次数不随片段数增加。来源的行级策略仍逐行核对课堂可见性，每次写入快照条目时触发器再核对一次。来宾实测如下（12 条引用，普通请求期限 5 秒）：

| 片段数与统计信息 | 预览用时 |
|---|---|
| 55 段，表从未 ANALYZE | 1.3 秒 |
| 130 至 730 段，统计信息落后 70 至 130 行 | 0.6 至 1.1 秒 |
| 515 段一次写入后立即请求，表从未 ANALYZE | 超过 5 秒，返回 503 `RESULT_UNKNOWN` |

最后一种情况出现在一个事务内写入几百段（整段重转写）而 autovacuum 尚未处理时。现在重转写发布在同一事务末尾调用 `classroom_web_analyze_transcript_sources()`，刷新 `qa_sources`、`qa_source_versions` 的统计信息；ANALYZE 计入本事务新写的行，片段可见时统计已是新的。该函数由只有这两张表 MAINTAIN 权限的隔离角色 `classroom_web_statistics` 拥有，运行身份只能执行它。长课用例改为在写入事务中调用同一函数，不再用管理员 ANALYZE。部署仍须保持 autovacuum 开启。

## 第 2 轮复审后的修改

- AI 讲解要求删除服务已挂载且就绪，否则 503 `SERVICE_DISABLED`；`create_app()` 把共享删除服务交给问答服务。
- 重试锁定任务与尝试后，若该尝试有已保存、未校验且无冲突的迟到回复，返回 409 `REVISION_CONFLICT`，须先 `reconcileTask` 在本地完成；校验为无效后可显式重试。重试入口统一规范化配置，价格 ID 可为 UUID 对象。
- `GET /operations/{op_id}` 可查 `createSlide`、`updateSlide`、`updateQuestion` 的回执：重新授权课件版本及其图片、问题快照，只返回对象 ID 与当次修订。
- ZIP 导入在发布时按导出的版本历史重建原生课件页，图片须是本次已校验的副本；没有版本证据的旧图片保持原样。
- 任务列表先按本部署已挂载并开启的任务类型过滤候选行，学习类任务直接用对应仓库读取；每页做逐项授权的时间超过 150 毫秒即提前结束，游标指向最后检查的行，前端的逐页读取继续。这样一页持有会话行的时间受限，同账号其他请求不再等满 500 毫秒。未挂载的已知类型单项读取返回 503，缺失或无权仍为 404。

## 第 3 轮复审后的修改（负责人 2026-12-05 批准修复并加第 4 轮复审）

- 讲解的读取全部经删除门：`getQuestion` 按问题所属任务的类型判断，`getSourceSnapshot` 按快照是否由讲解计划冻结（或为图片范围）判断，删除服务未挂载或未就绪时返回 503 `SERVICE_DISABLED`。`listQuestions` 在门关闭时略去讲解问题，普通问答照常列出。复习服务的快照读取遇到讲解快照时转交问答服务，同样受门约束。
- `QaWorker` 新增 `deletion` 参数。门关闭时不为讲解准备尝试、不读证据、不发送、不发布；已领取的任务等租约到期由恢复流程重新排队，已保存的回复等门打开后由对账发布。已提交的尝试不重发。
- 导入时恢复为原生页的图片，再次导出时只按当前版本导出一次：归档快照中对应的页和图片条目先按 `native_slides` 映射剔除，再由实时版本补回。改过的页带完整历史，已撤权的页不再出现。
- 转写统计刷新放进保存点，锁等待 200 ms，失败只回滚保存点，转写结果和任务照常提交；`lock_timeout` 在结束后恢复原值。
- 导入的页面旋转接受 `90.0` 这类整数值并存为规范字符串，布尔值和非整数值保留为仅归档页。
- 幻灯片 `start_ms`/`end_ms` 接受 `1000.0`、`2e3` 这类整数值，在计算回执摘要前转为整数；带小数的值返回 422。
- 只挂载问答、未挂载复习时，读取复习任务返回 503（读取器不可用），不再是 404。

## 迁移与回退

1. `0021_classroom` 接在 INT-2 的 `0020_catalog` 之后，INT-3 的 0022 再接 0021。回执资源类型约束保留 INT-2 增加的 `user`。
2. 在合成来宾由既有 Alembic 入口升级至 head。0021 依次加载课件、解释、重试、后台读取四份 SQL；角色增量包括 runtime 的课件指针写入、dispatcher 的可见性核对列、eraser 的课件清理及 session writer 的聚合读取。独立账本安装在 0021 前后均有相应的审计列授权路径，两种安装顺序均需在来宾核实。
3. 旧问答和总结继续读取已有结果。无可验证执行同意的旧计划重试返回 `PLAN_CHANGED`；计划过期返回 `PLAN_EXPIRED`，均需重新预览并确认。
4. 应用回退时停止领取生成任务、关闭相应生成入口并撤下 `classroom=True` 挂载；需要恢复上一版行为时回退应用版本。0021 拒绝原地 downgrade。保留不可变课件、快照、回执、墓碑、原 attempt 和费用事实，数据库采用前向修复。UNKNOWN 交原核对流程处理，恢复备份沿用先应用墓碑的流程。

## 宿主静态检查

Windows / Python 3.12.14，基点见文首。以下命令均退出 0。两项契约检查使用 INT-1 的只读 `work/int1/validation-deps`。

| 命令 | 结果 |
|---|---|
| `python -m py_compile` | 全部 40 个有改动的 Python 文件，字节码放在 `work/int5/` |
| `git diff --check` | 已跟踪改动无空白错误，另以 `git diff --no-index --check` 逐个核对 16 个新增文件 |
| `python tools/overnight/check_contracts.py` | 9 项通过，输出 `work/int5/overnight.json` |
| `python tools/pr07b/check_contract.py` | formal、billing 各 118 个正例和 164 个反例通过，输出 `work/int5/composition.json` |

## VMware 验证

在现有合成来宾使用项目测试解释器、独立 PostgreSQL、合成计价账本、两个私有对象服务及采集测试配置。沿用 `PR04B_DELETION_INTEGRATION=1`、`PR05B_CAPTURE_INTEGRATION=1` 和既有来宾 runner 提供的数据库、对象程序及目录配置。以下 PowerShell 命令从仓库根目录执行。

```powershell
$suite = 'web/backend/tests/integration'
python -m pytest -q "$suite/test_int5_slides.py" "$suite/test_int5_classroom.py"
python -m pytest -q "$suite/test_int5_explanation.py" "$suite/test_int5_retry.py" "$suite/test_int5_task_http.py"
python -m pytest -q "$suite/test_capture_recovery.py::test_int5_recent_explanation_uses_recording_clock_through_silence"
```

| 来宾套件 | 重点 |
|---|---|
| slides | 同键旋转一次、异键并发 CAS、越权和游标、逻辑移除、课堂与媒体删除、ZIP 中多个课件版本共用同一图片 |
| classroom | 混合任务分页等于逐项详情，导入目的地与导出来源授权，问题 CAS 与重放；管理员零记录、待 MFA、并发读取、六操作审计关联、真实心跳及必需统计失效 |
| explanation、capture_recovery | 最近时间窗遇到静默、意群依据、课件哈希与图片确认、逻辑移除保留历史、发送中撤权、成功读取 Question、取消/失败/UNKNOWN、额度与开关 |
| retry、task_http | 费用风险确认、计划失效、预算及额度拒绝、同键/异键并发、唯一后继、撤权重放、单批重试链、多批只发送一批、旧任务空供应商结果 |

随后重点回归 `test_pr07a_http.py`、`test_pr07a_sources.py`、`test_pr07a_recovery.py`、`test_pr07b_batches.py`、`test_pr07b_recovery.py`、`test_realtime_asr.py`、`test_filetrans.py`、`test_pr08c_jobs.py`、`test_deletion_lifecycle.py`、`test_admin_identity_writes.py`、`test_data_foundation.py`、`test_pr11c_migrations.py`、`test_trusted_device_guard.py`。来宾集成用例和数据库迁移均待运行。

## 待负责人确认

- 意群暂以用户显式选择且可核对的正式片段集合为依据，无依据返回 409。若需自动识别意群，请确认分组数据源与边界。
- 多批总结重试只发送用户选中的一批。若其他批次从未发送，该批成功后，新根返回 `failed/BATCHES_INCOMPLETE`，用户可重新 prepare；后续是否需要逐批续接入口待确认。
- `last_backup_at` 读取受信备份操作者登记的成功完成时间。实际写入身份与确认时点待运维负责人指定；无记录时返回 null。
