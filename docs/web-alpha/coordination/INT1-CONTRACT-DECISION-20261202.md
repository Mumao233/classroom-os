# INT-1 · Classroom OS Web Alpha HTTP 0.5.0 契约裁决

2026-12-02。负责人林珈诚。Astra 裁决，Codex 适配后端，Claude 负责前端交接。基点 `8f7f09d`，HTTP 从 0.4.0 升为 0.5.0，前缀仍为 `/api/web/v1`。下述 INT-2 至 INT-6 行为是后续实现的验收依据。INT-1 交付正式契约、既有服务装配和持久数据的响应投影。

依据为 [联调缺口与 D1–D5](INTEGRATION-GAP-20261202.md)、[PR-10a 遗留四项](PR10A-CONTRACT-DECISION-20261122.md)、[PR-11b 安全与费用裁决](PR11B-CONTRACT-DECISION-20261124.md)及[需求矩阵](../REQUIREMENTS_MATRIX.md)。

## 1. 来源、问答与版本

正式 OpenAPI 吸收组合候选的结构，新增 `GET /questions/{question_id}`。问答、解释与总结从同一课堂冻结实际输入。新生成的引用必须能在本快照中按别名唯一定位，调用方不能用资源 UUID、另一快照的同名项或最新版本替代。

| 字段 | 生产和消费约定 |
|---|---|
| `Question.cited_source_ids` | 必填数组，问答和按需解释限 S1–S12，去重。只展示已验证的别名。 |
| `SourceSnapshot.items` | 必填。文字项保留确切版本、原文与摘录哈希、Unicode 字符偏移（末端开区间）。`source_refs.kind` 支持 `course_material_version`。无课堂时间的教材项和全无时间的快照返回 null。 |
| 解释课件 | 单张图片以 `SlideSourceItem` 定位，`source_id/revision_id` 对应课件及其不可变版本。另存 `asset_id`、图片字节 SHA-256、方向和课堂时间。引用与文字项共用同一快照的编号。客户端通过既有媒体授权取图。 |
| 总结与卡片 | 全局别名 S1–S512。单批 1–64 个唯一别名，最多 32 批。服务端检查输出引用属于该批实际来源。多批根任务的 `batch_tasks` 按固定索引给出计划和进度，尚未分配的任务 ID 为 null。 |
| 复习版本与再生成 | `ReviewRevision.generation_task_id` 可缺省或为 null，生成版本指向生成该历史版本的根任务，个人稿为 null。仅 `review_summary` 接受 `granularity` 和成对的 `target_document_id/base_revision`。目标为本课堂已授权的总结文档，卡型不重复；生成追加候选，采用另行 CAS。 |

**已有合成行。** 问题数据库列以空数组为默认值，旧行没有可验证的引用时投影 `[]`。后端只在成功任务上返回已发布正文与引用。快照从已授权的 `source_items` 和不可变源修订重建 items、摘录和时间；来源被撤权返回 404，冻结清单不完整返回 409 `SOURCE_UNAVAILABLE`，不得用当前教材或同名片段补齐。Filetrans 的无学习快照计划仍返回 `source_snapshot=null`。单批与旧任务可省略 `batch_tasks`，无法定位历史生成任务时客户端接受空指针。

依据与实现见 [07a 来源](../pr07a/CONTRACT.md)、[07b 批次与发布](../pr07b/CONTRACT.md)、[问答投影](../../../web/backend/classroom_web/infrastructure/qa_repository.py)及[总结投影](../../../web/backend/classroom_web/infrastructure/review_generation.py)。对应 UI-CLASS-07/08/09、UI-REVIEW-07/08/09。

## 2. 目录、采集授权和后台读取

### 目录、本人资料与课堂语言（INT-2）

- **授权和写入。** `getMe/updateProfile` 的目标来自会话。学期、课程、资料及课堂逐页、逐对象核对本人和祖先；非本人或不存在返回 404，本人已撤销返回 410。创建/更新沿用各操作声明的 CSRF 与幂等头。相同操作、键、目标和正文重新鉴权后重放；同键异体返回 409 `IDEMPOTENCY_MISMATCH`。四个 PATCH 至少提交一项可改字段；缺基础修订或只有修订号返回 422。CAS 先核对基础版本，陈旧写入返回 409 `REVISION_CONFLICT` 和当前修订。三个目录详情按可选 `revision` 精确读取，版本不可用返回 409。已有 `CourseReader.course` 仅能投影当前版本。预检、删除和音频删除沿用现行凭证、CAS、重放与墓碑规则。依据为 `docs/web-alpha/architecture/04-CONTRACTS-FLOWS.md` §1–2、`web/backend/classroom_web/application/course_read.py`。
- **列表。** 默认 20、上限 100，`next_cursor=null` 为末页。游标绑定请求人、操作、父级、筛选与排序。无效或错用 422 `VALIDATION_FAILED`，有效但过期 409 `CURSOR_EXPIRED`。学期按创建时间降序，含归档；课程默认列活动课程，`archived=true` 单列归档。按学期及中英文名子串筛选，最近排序依次取最近上课时间降序（null 在末）、更新时间降序；名称排序采用 zh-CN。课堂按 `COALESCE(started_at,created_at)` 降序，资料按不可变 revision 降序，同序一律按 UUID 升序。归档保留内容；学期归档不改写课程自己的归档标记。课次数包含未删除的准备中课堂，最近上课时间只计非空 `started_at`。INT-2 统一课程与课堂投影，有采集 epoch 时采用最早的 `wall_started_at`，否则采用课堂存储的开始时间。依据为 `web/frontend/PR09B-SCOPE-GAPS.md` §3、`web/frontend/src/mock/backend.ts` 和 `docs/web-alpha/architecture/05-SECURITY-OFFLINE.md`。
- **三处语言。** 课程默认 `auto`。建课同时生成空资料 v1。写资料按当前**材料修订** CAS，追加不可变的 `syllabus/glossary/language`，同事务更新课程默认语言、材料指针和课程 revision。单改课程语言只影响下一节课堂默认值。创建课堂时，显式语言（含 `auto`）优先，否则复制该事务的课程默认值；同时冻结独立的材料版本。移动课堂保留绑定材料、课堂语言、历史内容和时间。数据库触发器只在 INSERT 校验材料属于当前课程，UPDATE 检查旧/新父级且禁止更换材料。依据为 `web/backend/classroom_web/infrastructure/repositories.py` 的 `create_course/update_material/create_class_session/move_class_session`、`web/backend/migrations/versions/0001_data_foundation.sql` 和需求 UI-COURSE-05/09、UI-CLASS-04、ASR-01。
- **生效与旧行。** 准备态改语言经 CAS 立即生效。首次持久采集 epoch、已开/结课、已有实时流、历史转写（含导入）或已冻结重转写计划，任一成立后不同语言整笔返回 409 `CLASS_LANGUAGE_LOCKED`，`retryable=false`。相同语言可随标题一并提交。PATCH 与首次采集按同一课堂串行判定。实时/追赶及 Filetrans 使用冻结的课堂识别语言（自动、中文、英文、中英混合），不读取当前课程、材料或解释语言偏好。INT-2 加列，旧行以当初绑定的材料版本语言回填，保留原 `class_view` 投影；INT-3 接线的模拟识别只验证入参，不验证语言质量。依据为 `web/backend/classroom_web/infrastructure/transcript_repository.py`、`web/backend/classroom_web/application/portable_commit.py`、`web/backend/migrations/versions/0018_filetrans.sql`。
- **来宾样例。** 课程为 en，建 A 省略语言即 en。写语言 zh 的资料 v2 后建 B 得 zh，A 保留 en。准备态显式改 B 为 mixed；首次 acquire 与同 revision 的变更并发，只允许采集前提交获胜。停采后改 B 标题可成功，改为 zh 返回锁定码。把 A 移到另一课程，A 的材料仍是 v1；另一用户凭 ID 或前一页游标读取均被拒。

### 三项采集授权发布（INT-2、INT-3、INT-6）

`capture_policy` 保存三项版本，`acquire_in_transaction` 逐项核对后写 `consent_records`，ASR 也验证 asr 版本。现有准备页使用本地常量文案，Mock 自行给版本，仓库尚无向页面发布**相应原文与版本**的读取实现。0.5.0 复用匿名、no-store 的 `getMeta`，新必填 `capture_consents` 为 null 或完整的 `microphone/recovery/asr` 三个 `{version,text}`。由服务端按当前策略读取同版本授权纯文本并一次发布，同版本的原文不可改。策略关闭或任一项无对应文本时返回 null。Meta 的时钟、能力、限制和最低构建取部署实际值。未配置有效租约时长或事件心跳周期时，相应 limits 字段为 null。采集续租仍按单次租约中的 `renew_after_seconds`。依据为 `web/backend/migrations/versions/0012_capture_recovery.sql`、`web/backend/classroom_web/application/capture.py`、`web/backend/classroom_web/application/asr.py` 及 `docs/web-alpha/coordination/PR10A-CONTRACT-DECISION-20261122.md` §3.4。

INT-2 定义服务端读取投影，INT-3 配置合成文案与策略并校验匹配。INT-6 准备页展示收到的纯文本；null 时禁用开始。用户确认 v1 后服务切到 v2，旧 acquire 返回 403 `CONSENT_REQUIRED`，不得新建租约。页面清除勾选，刷新并展示所有当前原文，取得新确认后再申请。创建 ASR 流沿用用户确认且仍有效的 asr 版本。真实采集授权文案内容及实际发布时点待负责人确认，合成联调用有明确用途标记的合成文本。

### 后台状态与审计（INT-5）

两个 GET 的响应结构维持原样。每次请求含续页都要求有效管理员 + TOTP 会话，学生/缺 TOTP 返回 403，未登录返回 401。读取无写入幂等头或绑定写操作的再认证。健康页展示真实聚合量，排队为空为零，最近心跳、最近成功备份无记录为 null。必需统计无法取得则返回 503。审计只投影六种管理写操作的操作名、操作者、目标、理由、时间及记录 ID，按 `created_at DESC,id ASC` 续页。额度/用户操作目标为 user，邀请为 invitation，开关为 platform/null；身份与账本审计在受控服务端合并。账本的调额和开关记录须与同一主体、操作及操作键的 HTTP 回执对应，剔除独立运维动作。验收用例为管理员创建邀请，再读取审计并确认目标 UUID 正确且没有令牌；同页游标在学生会话下不得读取。依据为 `web/backend/classroom_web/application/billing_browser.py`、`web/backend/classroom_web/infrastructure/billing_{schema,integration}.sql` 和 `web/frontend/PR11B-SCOPE-GAPS.md`。

## 3. 解释结果、失败与显式重试

**按需解释复用 Question。** 用户选范围后 `prepareGeneration(kind=ai_explanation)`，省略 `question`。服务端用版本化提示冻结显示用问题、范围、实际版本、目标、费用上界与同意条件。最近 30/120 秒使用课堂时间及正式转写。意群使用可核验的当前正式片段集合，不能从临时字幕拼凑或把固定 45 秒当作意群。课件模式显式选择图片，在未指定 `seen_sources` 时以当前课堂可用且未逻辑移除的课件形成预览；显式选择时以指定版本和哈希限缩。仅在预览列明实际发送范围、目的地且用户确认图片后执行。来源超预算须告知实际缺口并取得确认或明确拒绝。当前文本生成器只支持已有文字范围，INT-5 实现模拟解释时须分别验证范围，无意群依据返回 409 `SOURCE_UNAVAILABLE`，处理器不能接受的范围返回 422 `UNSUPPORTED_SCOPE`。上传图片或打开面板均不启动推理。

执行成功接单为 202。成功发布时 `Task.result_id=Question.id`，`Question.task_id=Task.id`，两者课堂和快照相同。`GET /tasks/{id}` 后按 result_id 调 `getQuestion`，从 `answer_markdown` 读取整段答案，再用 `source_snapshot_id` 查看来源。列表同样可包含解释，页面用关联任务的 kind 分类。无效模型输出为 failed/`OUTPUT_INVALID`；失败、取消、在途或 unknown 的解释任务返回 null 结果。失败与 unknown 的 Question 投影不展示正文或引用。成功不自动标记理解或生成复习采用稿。

每次读任务、问题、快照、图片及重放回执均核对当前 owner、课堂和来源。无法证明可见时返回 404，失权时停止发布并清除客户端可读副本。课堂或账号删除走已有撤权、墓碑及物理清理。只删原音按既有保留策略保留已获授权的文字与时间；图片访问仍单独授权。删除和失败均保留必要的非内容费用事实。解释使用 `ai_interaction` 开关与 `interactive_month_count` 桶（默认 20/36 次），费用按实际 attempt 预留与核对。

**retryTask。** INT-5 对问答、解释、总结复用 `POST /tasks/{task_id}/retry` 的请求、202 Task 响应、UUIDv4 幂等键和 CSRF。规则如下。

1. 主动请求只接受 failed/unknown 且有确切 attempt 的任务。reason 非空，original_attempt_id 必须与原尝试一致。无 attempt 或状态已变返回 409 `REVISION_CONFLICT`。任务或来源无权访问时先拒绝披露。reconcile 只能查询或完成已持久结果，`new_submission=false`。
2. 原 attempt 为 unknown、已收费或可能收费时，缺少 `confirm_duplicate_billing=true` 返回 422 `VALIDATION_FAILED`。费用未知保留原预留及风险，不自动重发、不自动退款。即使是可确认未收费的失败，也必须由用户明确发起新的尝试。
3. 在事务内重新校验原来源、目标、同意、价格版本、有效期、预算及产品配额。已过期返回 `PLAN_EXPIRED`，配置改变返回 `PLAN_CHANGED`，须重新 prepare 和确认。新尝试有独立 attempt、关联任务和费用预留。同一原 attempt 的同键同体重放返回同一后继，同键异体 409 `IDEMPOTENCY_MISMATCH`；并发不同键至多创建一份，另一请求返回 409 `REVISION_CONFLICT`。旧记录保留，丢失 HTTP 响应只重放原键。
4. 问答和解释通过新关联任务、独立 Question 和互动额度追踪。总结仍属同一次用户总结，保留根额度与已成功批次。对根任务发请求，传实际失败或未知批次的 attempt_id（由 `batch_tasks[].task_id → getTask` 取得）；单批用根 attempt。返回新的总结根任务，`parent_task_id` 指向重试入口的原任务，仅重新派发确认的批次，已持久且有效的批次只作本地合并。后继根的批次清单指向实际产生结果的 task_id，可包含前次成功的批次。确认界面显示该批可能重复的费用。原根及原 attempt 的历史状态、费用和输出保留。新生成的总结仍须明确采用。

现有账本的 `ReservationRequest` 只允许 ASR 重试带原任务引用。INT-5 须为上述三种 AI kind 接入相应的原尝试绑定、唯一后继及事务准入，覆盖重放与并发；仅在 HTTP 路由放行不足以完成重试。实时 ASR 和 Filetrans 的既有确认与课次审批条件各自继续适用。依据见 [计费桶和预留规则](../../../web/backend/classroom_web/domain/billing.py)、[生成与核对](../architecture/04-CONTRACTS-FLOWS.md)、[每次总结与逐次调用计量](../architecture/06-COST-OPERATIONS.md)。对应 COST-02、QUOTA-01、UI-CLASS-09。

## 4. 课堂处理与 Alpha 可用性

| 操作 | INT-5 生产者与消费者 |
|---|---|
| `listTasks` | 会话 owner 范围内按 `class_session_id` 和 `state` 取交集，省略课堂时可包括本人无课堂任务；逐项应用详情权限与删除门禁。按 `created_at DESC,id DESC` 分页。 |
| `updateQuestion` | 只允许手动修改 `understood`；`base_revision` 过期返回 409 及当前版本，正文和引用不可改。 |
| `listSlides` | 按 `start_ms ASC,id ASC` 列出同课堂的当前课件，含 removed 记录，页面据此标记或隐藏。任务和课件列表均默认 50 项，最多 100 项，末页游标为 null。 |
| `createSlide` | 只可挂载同 owner、同课堂的已校验 slide 图片。初始 revision 1、旋转角 0、removed=false；end_ms 为 null 或不小于 start_ms。资源不可见时 404，尚未校验时 409。 |
| `updateSlide` | 每次成功 CAS 产生不可变新版本，left/right 相对转动 90 度，移除时保留历史。整体验证更新后的时间区间。丢响应同键重放不能再旋转一次，已撤权的资源不可恢复。 |

写操作核对声明的请求头、目标和完整正文，一次事务提交 CAS 与回执。同键异目标或异体为 409 `IDEMPOTENCY_MISMATCH`。列表游标绑定账号、父级、筛选、操作及排序，未知或重复参数 422。详情、搜索及列表不因 Admin 角色取得额外课堂正文。课件交互与现有 Mock 的依据见 [课堂 Mock](../../../web/frontend/src/mock/classroom-backend.ts)、[课件页面](../../../web/frontend/src/pages/classroom/SlidesPanel.tsx)和[数据模型](../architecture/contracts/domain-model.json)。

**D4。** 恰有四个 operation 带布尔扩展 `x-alpha-enabled: false`：`listSecurityEvents`、`correctTranscript`、`adoptTranscriptCorrection`、`setAutomaticExplanation`。路径、类型保留。Alpha 可不挂载这些路由，前端隐藏入口且跳过预取和重试。UI-CLASS-09 的显式自动解释按负责人授权延后；用户点击的一次按需解释走 generation plan。D1–D3 沿用缺口清单，离线、可信设备及账户注销归 INT-7 的既有门禁。

## 5. 课堂事件与 D5

`events.schema.json` 原 Authenticate/Resume 两个客户端命令与已实现入口的形状不同。本次按实际连接纠正，服务端事件封包继续用 `protocol_version=1`。同源 HTTPS 下，使用当前会话、CSRF、合法 Origin 和幂等头签发单次票据。

```json
{"channel":"events","class_session_id":null,"capture_epoch_id":null,"fence_token":null}
```

1. 用响应的 path 连接同源 `wss://<host>/api/web/v1/ws/events`，带会话 Cookie，子协议 `classroom.v1`。首帧为 `{"type":"authenticate","ticket":"<单次票据>"}`。票据受账号、会话、设备、security_epoch、通道、到期和握手期限约束，只放首帧。capture 通道另取票，课堂、epoch、fence 三项必填。
2. 无持久游标时，先取得授权投影及 bootstrap 水位，认证后用 `{"type":"resume.after","cursor":"<watermark>"}` 补读间隙；仅需从当前时刻监听时可省略。重连须取新票，从本账号最后已应用的游标恢复。按 event_id 去重、按对象 revision 前进。`replay.complete.data.cursor` 确认已处理至该水位；`resync.required` 时重取 `/sync/bootstrap`，原子替换授权投影后从新水位重放。临时 partial 可丢弃。退出或切换账号清除旧订阅与游标。
3. 同一账号的 A、B 两课堂共用事件通道。例如正在看 A 时收到 B 的 `transcript.final`，只更新 B 的缓存或使 B 的查询失效。账号游标仍按已处理的事件推进。无课堂 ID 的通知/配额属于账号，禁止用当前页面补填 classroom。未授权或已删除资源不得投递正文。另一个账号的游标无法读取 A 或 B。客户端面对断连或实际的 1008 拒绝时先恢复会话/重新取票，不据此重新录音或执行生成。
4. **D5** 保留 `ai.delta` 定义，Alpha 生产者不发送。客户端按任务状态轮询 `getTask`，成功后读取完整 Question 或 Review。现有事件入口按所装 ASR/运营服务过滤可投递事件，不能假定每次 QA、Review 或配额变化都有 WS 通知。额度在相关操作完成后重新读取。

依据见 [认证和重放入口](../../../web/backend/classroom_web/entrypoints/http.py)、[owner 游标](../../../web/backend/classroom_web/infrastructure/task_events.py)、[ASR 事件过滤](../../../web/backend/classroom_web/application/asr_events.py)及[事件契约](../architecture/contracts/events.schema.json)。

## 6. 版本切换与回退

通用 `create_app` 只接受 0.5.0。尚无生产部署，保留旧版本装配会让同一路径在不同组合下缺少 `getQuestion` 或后台写入。QA、Review、Sync、billing_admin 和 operations 直接读取正式 OpenAPI，显式依赖注入、删除门禁、Admin 再认证、稳定游标和费用开关仍生效。PR-05a 历史密钥恢复的隔离覆盖层与 PR-11a 账本集成覆盖层继续供专项验证。数据库 `tasks.schema_version` 的 `pr07a-1`、`pr07b-1`、`pr07b-batch-1` 用来选择 worker 和历史任务投影。HTTP 切换无迁移。

严格消费 0.4.0 的客户端需成对升级，特别是必填来源、可空时间、新来源/错误枚举、Meta 授权文本和 WS 两种发送帧。INT-3 配置 `minimum_client_build` 指向实际首个支持 0.5.0 的前端构建。遇到版本不匹配时保持写入关闭。回退到基点的服务、契约、客户端及其原组合工具，关闭依赖新协议的页面。保留持久任务、费用账本、冻结来源与删除墓碑，按原协议读取。后续迁移另设回退验收。

## 7. INT-2 至 INT-6 交付和来宾验收样例

| 工作包 | 实现边界与可重复验收 |
|---|---|
| INT-2 · 目录与账户 | 实现 A 组 15 项，将 getClassSession 移出 Filetrans。用两个账号建学期、课程、材料和课堂。先更新教材，再读旧课堂仍返回创建时绑定版本；并发语言 PATCH 与首次 acquire 只有合法顺序能提交，过期 CAS 及跨账号均被拒绝。 |
| INT-3 · 启动与组装 | 同源 HTTPS 装入实际数据库、对象存储、删除门禁、账本、HTTP 与模拟 worker。验证一份正式契约同时挂载上述五组服务，注入关闭时有真实不可用反馈；多进程删除后搜索、媒体、事件都停止提供正文。模型、ASR 和邮件均为模拟。 |
| INT-4 · 生产外壳 | 真实会话驱动目录、搜索、设置、通知、反馈和后台。走邀请登录到建课；切换第二账号和过期会话后，浏览器中第一账号的列表和内容均失效。Admin 写操作继续独立二次认证。 |
| INT-5 · 课堂处理与后台读取 | 交付 B 组七项、解释生成及 AI 显式重试。课件旋转同键重放一次，陈旧 PATCH 返回 409。模拟 explanation 成功后沿 result_id 读取同一 Question；跨账号或失权读失败。unknown 核对不发送，同键重试仅建一个后继；多批总结重试不重跑成功批次。验证后台零数据、不可观测与无权三类响应。 |
| INT-6 · 课堂与复习 | 对两个课堂跑事件交错、断线、重复 final、过期游标和撤权。用合成音源采集、模拟转写、问答、解释、总结、显式采用，第二设备读到同一结果。读取或导出走现有授权路径；真实设备和供应商质量不作为本次结果。 |

## 8. Claude 前端交接

- **类型与适配器。** 从正式 OpenAPI 和 events schema 重新生成类型。成功问答/解释统一用 `getQuestion(result_id)`；快照项按 kind 分支，教材时间为 null 时展示文本定位，课件取冻结版本、方向及授权图片。处理 `CLASS_LANGUAGE_LOCKED`、生成错误、历史空引用和可选批次/任务指针。
- **Mock。** 使用 0.5.0 Meta、三项版本与原文、D4 标记、真实请求头/状态码。实现目录排序、材料与课堂语言继承、分页错误、问答/课件 CAS 与重放。解释成功数据连接同一个 Task、Question、Snapshot，unknown 场景保留原尝试与费用，禁止自动重发。取消模拟逐字 AI 输出。
- **目录与准备页。** Mock 写资料须保留旧版本、推进课程语言与修订。课程语言变更提示影响后续课堂，已锁定的课堂拒绝改语言。准备页逐项展示服务端原文，租约或心跳时长为 null 时不填入猜测值；策略缺失时禁用开始，版本失配后刷新并重新确认。后台审计仅消费正式元数据。
- **课堂与复习页。** 实现票据首帧、账号游标和按课堂分流。用户明确发送后按任务取整段解释；`cited_source_ids` 在本快照定位。总结展示根/批状态，每个历史候选沿自己的生成任务定位原稿，显式采用。涉及重复计费的重试保存原 attempt、理由、确认和此次写入键。
- **联合验收。** 以两账号、两课堂和策略换版验证 401/403/404/409 路径、同键重放、删除、重连和缓存清理。合成 Mock 验收后再以真实 HTTP/PostgreSQL 来宾复验。前端修改与生成产物由 Claude 在其工作树交付。

## 9. 待负责人确认

- 三份真实授权原文、各版本标识与首次生效时间由负责人审定。合成联调使用清楚标识的测试文案，生产文案未就绪时整组三项返回 null。
- UI-CLASS-09 未指定如何划分“当前意群”。先只接受能够绑定同课堂正式转写的明确范围，缺少边界时报告来源不可用。Mock 的 45 秒窗口不作为产品验收值。负责人确认分组依据后再开放自动选群。
- D4 的恢复时间，以及 D5 是否在 Alpha 后提供逐字输出，另由负责人决定。INT-7 的可信设备、离线与注销继续按 TBD-03/R3 条件推进。

## 10. 本次验证范围

宿主 Windows、Python 3.12.14。验证对象为基点 `8f7f09d` 上的未提交工作树，使用已有离线校验依赖。命令中的验证包目录为 `work/int1/validation-deps`。

| 静态检查 | 退出码与结果 |
|---|---|
| `python -I -B tools/overnight/check_contracts.py --deps work/int1/validation-deps` | 0。9 项通过，含 OpenAPI 3.1、事件 JSON Schema、326 个共享正反例、局部引用、领域模型及需求追踪。正式契约共 121 条路径、138 个操作、168 个组件 schema。 |
| `python -I -B tools/pr07b/check_contract.py --deps work/int1/validation-deps` | 0。正式与 PR-11a 两个组合各通过 118 个正例、164 个反例。 |
| PR-05a 历史恢复覆盖层、版本与标记 | 0。基于正式契约构造的隔离 OpenAPI 及四个 schema 样例通过，D4 恰好四个操作，PR-11a 增量文件的基版哈希与正式文件一致。 |
| `python -I -B tools/pr01/validate_architecture.py`（显式传入依赖、基点及输出路径） | 1。前九项通过。最后的 PR-01 历史范围保护要求 HEAD 是直接接在 PR-00 之后的单一提交，INT-1 基点不满足此条件。保留该失败记录。 |
| `python -m py_compile`、`git diff HEAD --check` | 均为 0，编译覆盖 15 个新增或修改的 Python 文件。 |

来宾尚未运行。优先覆盖 `test_pr11c_operations.py::test_formal_contract_composes_learning_sync_billing_admin_and_operations`、07a/07b HTTP、08b 同步与浏览器、受信缓存、账本管理写入、采集票据和实时 ASR 重放。共享 fixtures 和 schema 校验不能证明 PostgreSQL 事务、WS 重连、计费或浏览器流程已通过。
