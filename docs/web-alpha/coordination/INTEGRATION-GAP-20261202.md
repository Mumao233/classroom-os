# 真实联调缺口清单与 PR 拆分建议

日期 2026-12-02，负责人林珈诚，由 Claude 整理。代码基准为 `origin/main` 的 `ce51a42`，HTTP 契约 0.4.0。

状态：**2026-12-02 负责人授权按本文分步执行**，原话是“你一路自己分步做吧 有问题再问我”。执行范围按以下理解：

- INT-1 到 INT-6 依次推进，每个工作包使用独立分支，验证和复审后开 Draft PR。合并仍由负责人决定。
- 第 6 节的 D1 到 D5 先按“建议”一栏执行，负责人可随时更改。
- INT-7 等待 TBD-03 签署和 R3 再认证批准，本次不启动。
- 只用合成数据和模拟 AI、ASR、邮件。不调用付费服务，不启用真实麦克风，不部署。

## 1. 结论

路线图显示 25/28，下一步是 12a。但 12a 要求至少 40 次端到端验收，而除登录和账户安全外，目前没有一条业务流程能从正式页面走到数据库：

- 生产前端只有登录与账户安全页，业务页面全部只在 mock 构建里。
- 契约有 137 个接口，后端实现了 108 个，缺 29 个。缺的包括学期、课程、课堂的列表和创建。
- 没有正式的服务启动入口。各服务只在测试里分别组装，没有一个测试把它们全部装在一起。

建议在 12a 之前增加一组联调 PR（第 5 节），先用合成数据和模拟 AI/ASR 打通全流程，再开 12a。

### 核对方法和局限

- 接口对照来自静态读代码：取 `create_app` 和各子路由的注册规则，再看对应服务是否处理该 `operationId`。附录 A 是逐条结果。
- 没有启动服务，也没有跑测试。“已实现”指代码里有路由和处理逻辑，不代表联调通过。
- 前端调用方来自 `web/frontend/src` 的静态搜索，排除了 mock 和生成文件。

## 2. 后端缺口

### 2.1 缺失的 29 个接口

**A 组：主流程必需，15 个。** 前端页面已经在用，只有 mock 实现。

| 模块 | 接口 | 现有基础 |
|---|---|---|
| 元信息与本人资料 | `getMeta`、`getMe`、`updateProfile` | `users.profile` 字段已有 |
| 学期 | `listSemesters`、`createSemester`、`getSemester`、`updateSemester` | 仓储层有创建、读取、更新；缺分页列表 |
| 课程 | `listCourses`、`createCourse`、`updateCourse` | 仓储层有创建、改名、移动；缺列表、搜索、排序，以及教师、教室、归档等字段的更新 |
| 课程资料 | `listCourseMaterials`、`writeCourseMaterial` | 仓储层有读取和带版本检查的更新；创建课程时已生成 revision 1 的空资料 |
| 课堂 | `listClassSessions`、`createClassSession`、`updateClassSession` | 仓储层有创建、读取、移动；缺列表和改标题 |

**B 组：课堂、复习和后台页面必需，7 个。**

| 接口 | 说明 |
|---|---|
| `listSlides`、`createSlide`、`updateSlide` | 没有课件页表，需要新迁移。图片上传接口已有 |
| `listTasks` | 处理页靠它列出课堂的任务 |
| `updateQuestion` | `/questions/{id}` 只注册了候选契约里的 GET，PATCH 未注册 |
| `adminGetHealth`、`adminListAudit` | 后台“运行状态”页和审计列表在用，后端没有 |

**C 组：没有前端入口，或被门禁关闭，7 个。** 是否纳入见第 6 节。

| 接口 | 说明 |
|---|---|
| `previewAccountDeletion`、`deleteAccount` | 内部端口 `erase_account` 已有，HTTP 入口按 PR-04b 的 R7 关闭。需求 AUTH-08 要求 12a 做注销测试 |
| `trustDevice` | 见 2.3，离线功能的前置 |
| `listSecurityEvents` | 无前端入口 |
| `correctTranscript`、`adoptTranscriptCorrection` | 无表、无前端入口 |
| `setAutomaticExplanation` | 课堂表有策略字段，无接口。设置页只保存了账户偏好 |

### 2.2 接口已有，但行为不完整

| 问题 | 位置 | 影响 |
|---|---|---|
| `prepareGeneration` 不支持 `ai_explanation` | `qa_repository.py:37,227`、`review_generation.py:17` | 后端只接受问答、总结和重新转写。课堂页的“解释”面板（`AiPanels.tsx:66`）在真实后端会被拒绝 |
| `getClassSession` 只由 Filetrans 服务提供 | `filetrans.py:17-27` | 不启用重新转写时，课堂详情接口不存在。应移到目录服务 |
| `retryTask` 只覆盖 ASR 和 Filetrans | `asr.py:230`、`filetrans.py:66` | 问答和总结任务失败后不能重试 |
| 课堂没有独立的 `language` 字段 | `transcript_repository.py` 的 `class_view` | 契约允许 `PATCH` 课堂语言，但现在返回的是课程资料版本的语言。需要定语义 |
| 契约事件 `ai.delta`、`quota.changed` 后端不发送 | `events.schema.json` | AI 不会逐字显示，配额不会实时刷新。页面需按轮询或整段结果处理 |

### 2.3 离线缓存和同步目前无法在真实环境启用

迁移 `0013_trusted_device_guard` 给 `devices` 加了 `CHECK (NOT trusted)`，`trustDevice` 也返回 `SERVICE_DISABLED`。而学习缓存和草稿的解锁要求设备可信（`0011_cache_keys.sql:77`）。

现有缓存和同步的浏览器测试会临时去掉这条约束，再直接改表。真实部署没有这条路，所以离线阅读、离线草稿和跨设备冲突的端到端用例都会卡住。解除需要签署 TBD-03，并新增一份经审查的迁移。

## 3. 组装与启动缺口

| 缺口 | 现状 |
|---|---|
| HTTP 服务入口 | `create_app` 有 21 个可选参数，除测试和 `tools/pr03b` 的容量工具外没有调用者 |
| 全量组合测试 | 组合最多的测试是 `test_pr11c_operations.py`，最多装 9 个服务。没有测试同时装入采集、ASR、问答、复习、同步、导入导出、计费和后台 |
| 后台任务进程 | `entrypoints/worker.py` 只支持模拟任务和导入导出。问答、总结、删除、邮件投递、计费维护都没有进程入口 |
| 配置 | 没有统一配置。数据库要用多个最小权限角色，还有密钥、对象存储、删除账本、邮件和契约文件 |
| 前端托管 | 后端不提供静态文件，也没有反向代理配置。登录要求单一 HTTPS 源，所以前后端必须同源 |
| 契约版本 | 问答、复习和同步要求带 `pr07a-1`、`pr07b-1` 标记的候选契约，由 `tools/` 下的脚本在测试时生成。正式的 `openapi.json` 没有这些字段，前端类型也不包含 |
| 仅限合成环境的限制 | ASR、Filetrans、导入导出和任务进程会检查合成存储或测试数据库。联调环境可以满足；生产放开属于 12c，不在本文范围 |

契约这一项要最先处理。候选契约增加了来源条目 `items`、引用编号 `cited_source_ids`、批次进度 `batch_tasks` 和 `getQuestion` 等内容。不合并进正式契约，前后端就不是同一份约定。

## 4. 前端缺口

| 缺口 | 现状 |
|---|---|
| 生产外壳 | `App.tsx` 在非 mock 模式只加载 `AuthWorkbench` 和恢复页。导航、路由、主题、搜索面板、通知和撤销台账都写在 `MockWorkbench.tsx`（417 行）里，与模拟运行时混在一起 |
| 登录与业务请求的衔接 | `AuthClient` 管会话和 CSRF，`createApiClient` 管业务接口，两者在生产里没有连接。账号切换、401 退出和后台二次验证也要接到真实会话上 |
| 实时事件 | 只有 `MockEventClient`。缺真实的 `/ws/events` 客户端：取票据、首帧认证、断线续传、`resync.required` 后重新读取 |
| 采集 | PR-05b 的 `CaptureRuntime` 和传输层已有，但没有任何页面使用。课堂页的 `ClassroomCapturePort` 只有 mock 适配 |
| 麦克风 | 前端没有调用 `getUserMedia`。联调可先用合成音源；真实麦克风需要授权提示和同意记录，属 12b 前置 |
| 启动转写 | 前端没有调用 `createAsrStream`，后端的实时转写没有人启动 |
| 离线 | 缓存和同步的工厂方法在 `AuthClient` 里，`ConflictPanel` 可挂载，但没有接到页面。另受 2.3 限制 |

**后端已有、但没有界面的功能：** 删除单节课堂、删除录音、音频与课件图片的读取、导出、导入、重发验证邮件、查看 AI 原始输出。其中导出在 AUTH-08 的验收范围内，需要界面或明确改用接口验收。

业务页面本身依赖 `AppData`、`ApiClient` 和 `ClassroomShell` 三个接口，没有直接引用 mock。所以主要工作是新建生产外壳和适配层，不是重写页面。

## 5. PR 拆分建议

编号 `INT-*` 只是临时代号。规模为相对估计：小、中、大。

| 编号 | 内容 | 负责人 | 依赖 | 规模 |
|---|---|---|---|---|
| INT-1 | **契约合并为 0.5.0。** 把 07a/07b 候选并入正式契约，去掉候选标记检查；确定课堂语言、`ai_explanation` 等语义；重新生成前端类型 | Astra 定契约，Codex 落地，Claude 核对前端 | 无 | 中 |
| INT-2 | **目录与账户接口。** A 组 15 个接口，并把 `getClassSession` 从 Filetrans 移出。路由放独立文件，少改 `http.py` | Codex | INT-1 | 中 |
| INT-3 | **启动与组装。** HTTP 入口、任务进程入口、配置文件、同源 HTTPS 与静态托管、VMware 一键启动；全量组合测试。AI、ASR、邮件全部用模拟实现 | Codex | INT-1 | 大 |
| INT-4 | **生产外壳。** 从 `MockWorkbench` 抽出共用外壳，接真实会话；先接 Dashboard、课程、设置、搜索、通知、反馈和后台 | Claude | INT-1；联调需 INT-2、INT-3 | 大 |
| INT-5 | **课堂补齐接口。** B 组 7 个接口、`ai_explanation`、问答和总结的重试 | Codex | INT-1 | 中 |
| INT-6 | **课堂与复习接线。** 真实事件客户端、采集适配（合成音源）、启动转写、问答、总结、复习和来源阅读；补导出等必要界面 | Claude 主做，Codex 配合 | INT-3、INT-4、INT-5 | 大 |
| INT-7 | **离线与账户注销。** 可信设备、缓存和同步接线、账户删除入口 | Codex 后端，Claude 界面 | INT-6；TBD-03 签署；R3 再认证批准 | 大 |

```mermaid
flowchart LR
    I1["INT-1 契约 0.5.0"] --> I2["INT-2 目录接口"]
    I1 --> I3["INT-3 启动组装"]
    I1 --> I4["INT-4 生产外壳"]
    I1 --> I5["INT-5 课堂补齐接口"]
    I2 --> M1{{"节点 1：登录到建课"}}
    I3 --> M1
    I4 --> M1
    M1 --> I6["INT-6 课堂与复习接线"]
    I5 --> I6
    I6 --> M2{{"节点 2：上课到复习"}}
    M2 --> I7["INT-7 离线与注销"]
    I7 --> P12["12a 验收"]
```

INT-2、INT-3、INT-4、INT-5 可以并行。INT-2、INT-3 和 INT-5 都会碰 `create_app`，需要约定由 INT-3 负责 `http.py` 的组装部分，另外两个只加独立路由文件。

### 两个检查节点

1. **登录到建课。** 在 VMware 里用真实浏览器、PostgreSQL 和后端完成：邀请注册、验证邮箱、登录、建学期、建课程、写资料、建课堂、搜索，再用第二个账号确认看不到这些数据。
2. **上课到复习。** 合成音源采集、上传、模拟转写、提问、结束、生成总结、采用版本，最后在第二台设备读取同一份记录。这对应需求 PRODUCT-02。

两个节点的用例应直接写成可重复的浏览器测试，12a 的 40 次验收可以在此基础上扩展。

## 6. 需要负责人决定

| 编号 | 问题 | 建议 |
|---|---|---|
| D1 | 是否在 12a 前插入这组联调 PR，并在路线图中显示 | 是。否则 12a 会变成没有边界的补功能 PR |
| D2 | 账户注销是否纳入 | 纳入 INT-7。AUTH-08 明确要求注销测试；不做就要改需求 |
| D3 | 离线功能是否在 12a 前启用 | 先完成 INT-1 到 INT-6，同时准备 TBD-03 的签署材料。如果 Alpha 可以不带离线，INT-7 只做注销，但要书面收窄范围 |
| D4 | `listSecurityEvents`、`correctTranscript`、`adoptTranscriptCorrection`、`setAutomaticExplanation` | 延后，并在契约中标为未启用。注意 UI-CLASS-09 提到显式自动解释，延后需记录范围调整 |
| D5 | 是否需要 AI 逐字输出（`ai.delta`） | Alpha 先不做，按整段结果显示 |

## 7. 12a 开始前还要处理的已知问题

QA-01 要求没有未解决的 P0/P1。以下问题在现有文档中仍未关闭，与联调直接相关：

- **跨进程删除放行（P1）。** `DeletionGate`、搜索和事件轮询只看本进程的 `deletion.ready`。INT-3 引入多个进程后，这会从理论问题变成实际问题，应在 INT-3 中处理。来源：`docs/web-alpha/pr11c/PHASE1-VERIFICATION.md`。
- **PR-08c 的 5 GB 池测试在 VMware 中偶发失败。** 来源：`docs/web-alpha/pr06c/VERIFICATION.md`。需要先区分是环境问题还是代码问题，否则 12a 的全量回归不稳定。
- **PR-11c 合并时接受的 P2。** 来源：`docs/web-alpha/pr11c/PHASE2-WIRING.md`。撤销类问题过去只能在 mock 中复现，节点 2 完成后应在真实后端上重新核对。

## 附录 A：137 个接口逐条对照

“后端”列是处理该接口的服务；**缺** 表示没有实现。“前端”列是生产代码中的调用方；`—` 表示没有找到调用方。

| 方法 | 路径 | operationId | 后端 | 前端 |
|---|---|---|---|---|
| GET | `/meta` | `getMeta` | **缺** | client |
| GET | `/auth/csrf` | `getCsrf` | auth | auth-client |
| POST | `/auth/register` | `register` | auth | AuthWorkbench |
| POST | `/auth/verify-email` | `verifyEmail` | auth | AuthWorkbench |
| POST | `/auth/resend-verification` | `resendVerification` | auth | — |
| POST | `/auth/login` | `login` | auth | auth-client |
| GET | `/auth/session` | `getSessionContext` | auth | auth-client |
| POST | `/auth/login/mfa` | `completeLoginMfa` | auth | auth-client |
| POST | `/auth/logout` | `logout` | auth | auth-client |
| POST | `/auth/logout-all` | `logoutAll` | auth | AuthWorkbench |
| POST | `/auth/reauth` | `reauthenticate` | auth | client, auth-client |
| POST | `/auth/password/forgot` | `forgotPassword` | auth | AuthWorkbench |
| POST | `/auth/password/reset` | `resetPassword` | auth | AuthWorkbench |
| POST | `/auth/password/change` | `changePassword` | auth | AuthWorkbench |
| POST | `/auth/email/change` | `requestEmailChange` | auth | AuthWorkbench |
| POST | `/auth/email/confirm` | `confirmEmailChange` | auth | AuthWorkbench |
| POST | `/auth/mfa/enroll` | `enrollMfa` | auth | AuthWorkbench |
| POST | `/auth/mfa/confirm` | `confirmMfa` | auth | AuthWorkbench |
| POST | `/auth/mfa/disable` | `disableMfa` | auth | AuthWorkbench |
| POST | `/auth/mfa/recovery-codes` | `rotateRecoveryCodes` | auth | AuthWorkbench |
| GET | `/me` | `getMe` | **缺** | client |
| PATCH | `/me` | `updateProfile` | **缺** | client |
| GET | `/me/preferences` | `getPreferences` | sync | client |
| PATCH | `/me/preferences` | `updatePreferences` | sync | client |
| GET | `/me/quota` | `getQuota` | billing | client |
| GET | `/me/sessions` | `listSessions` | auth | client, AuthWorkbench |
| GET | `/me/security-events` | `listSecurityEvents` | **缺** | — |
| POST | `/me/sessions/{session_id}/revoke` | `revokeSession` | auth | client, AuthWorkbench |
| GET | `/me/devices` | `listDevices` | auth | client, AuthWorkbench, cache |
| POST | `/me/devices/trust` | `trustDevice` | **缺** | — |
| POST | `/me/devices/{device_id}/revoke` | `revokeDevice` | auth | client, AuthWorkbench |
| POST | `/me/cache-unlock` | `unlockCache` | cache | cache |
| GET | `/me/deletion-preview` | `previewAccountDeletion` | **缺** | — |
| POST | `/me/delete` | `deleteAccount` | **缺** | — |
| GET | `/semesters` | `listSemesters` | **缺** | client |
| POST | `/semesters` | `createSemester` | **缺** | client |
| PATCH | `/semesters/{semester_id}` | `updateSemester` | **缺** | client |
| GET | `/semesters/{semester_id}` | `getSemester` | **缺** | client |
| GET | `/semesters/{semester_id}/deletion-preview` | `previewSemesterDeletion` | deletion | client |
| POST | `/semesters/{semester_id}/delete` | `deleteSemester` | deletion | client |
| GET | `/courses` | `listCourses` | **缺** | client |
| POST | `/courses` | `createCourse` | **缺** | client |
| GET | `/courses/{course_id}` | `getCourse` | business | client |
| PATCH | `/courses/{course_id}` | `updateCourse` | **缺** | client |
| GET | `/courses/{course_id}/deletion-preview` | `previewCourseDeletion` | deletion | client |
| POST | `/courses/{course_id}/delete` | `deleteCourse` | deletion | client |
| GET | `/courses/{course_id}/materials` | `listCourseMaterials` | **缺** | client |
| POST | `/courses/{course_id}/materials` | `writeCourseMaterial` | **缺** | client |
| GET | `/class-sessions` | `listClassSessions` | **缺** | client |
| POST | `/class-sessions` | `createClassSession` | **缺** | client |
| GET | `/class-sessions/{class_session_id}` | `getClassSession` | filetrans | client |
| PATCH | `/class-sessions/{class_session_id}` | `updateClassSession` | **缺** | client |
| GET | `/class-sessions/{class_session_id}/deletion-preview` | `previewClassSessionDeletion` | deletion | — |
| POST | `/class-sessions/{class_session_id}/delete` | `deleteClassSession` | deletion | — |
| GET | `/class-sessions/{class_session_id}/audio-deletion-preview` | `previewAudioDeletion` | deletion | — |
| POST | `/class-sessions/{class_session_id}/audio/delete` | `deleteAudio` | deletion | — |
| POST | `/class-sessions/{class_session_id}/capture/acquire` | `acquireCapture` | capture | client, capture |
| POST | `/class-sessions/{class_session_id}/capture/renew` | `renewCapture` | capture | capture |
| POST | `/class-sessions/{class_session_id}/capture/pause` | `pauseCapture` | capture | client, capture |
| POST | `/class-sessions/{class_session_id}/capture/resume` | `resumeCapture` | capture | client, capture |
| POST | `/class-sessions/{class_session_id}/capture/stop` | `stopCapture` | capture | client, capture |
| POST | `/class-sessions/{class_session_id}/capture/recovery-authorize` | `authorizeRecovery` | capture | capture |
| GET | `/class-sessions/{class_session_id}/audio-manifest` | `getAudioManifest` | capture | client |
| POST | `/class-sessions/{class_session_id}/audio-chunks` | `prepareAudioChunk` | capture | capture |
| PUT | `/audio-chunks/{chunk_id}/content` | `putAudioChunk` | capture | capture |
| POST | `/class-sessions/{class_session_id}/asr-streams` | `createAsrStream` | asr | — |
| GET | `/asr-streams/{stream_id}` | `getAsrStream` | asr | — |
| POST | `/asr-streams/{stream_id}/finish` | `finishAsrStream` | asr | — |
| GET | `/class-sessions/{class_session_id}/transcript-versions` | `listTranscriptVersions` | asr, filetrans | client |
| GET | `/transcript-versions/{version_id}/segments` | `listTranscriptSegments` | asr, filetrans | client |
| POST | `/transcript-segments/{segment_id}/corrections` | `correctTranscript` | **缺** | — |
| POST | `/transcript-segments/{segment_id}/adopt` | `adoptTranscriptCorrection` | **缺** | — |
| POST | `/class-sessions/{class_session_id}/adopt-transcript` | `adoptTranscriptVersion` | filetrans | client |
| POST | `/media/uploads` | `createMediaUpload` | media | client |
| PUT | `/media/uploads/{upload_id}/content` | `putMediaUpload` | media | client |
| POST | `/media/uploads/{upload_id}/complete` | `completeMediaUpload` | media | client |
| POST | `/media/{asset_id}/access` | `issueMediaAccess` | media | — |
| GET | `/media/{asset_id}/content` | `downloadMedia` | media | — |
| GET | `/class-sessions/{class_session_id}/slides` | `listSlides` | **缺** | client |
| POST | `/class-sessions/{class_session_id}/slides` | `createSlide` | **缺** | client |
| PATCH | `/slides/{slide_id}` | `updateSlide` | **缺** | client |
| GET | `/class-sessions/{class_session_id}/marks` | `listMarks` | sync | client |
| POST | `/class-sessions/{class_session_id}/marks` | `createMark` | sync | client |
| PATCH | `/marks/{mark_id}` | `updateMark` | sync | — |
| GET | `/marks/{mark_id}` | `getMark` | sync | — |
| POST | `/class-sessions/{class_session_id}/generation-plans` | `prepareGeneration` | qa, filetrans | client |
| GET | `/generation-plans/{plan_id}` | `getGenerationPlan` | qa, filetrans | client |
| POST | `/generation-plans/{plan_id}/execute` | `executeGeneration` | qa, filetrans | client |
| POST | `/class-sessions/{class_session_id}/automatic-explanation` | `setAutomaticExplanation` | **缺** | — |
| GET | `/tasks` | `listTasks` | **缺** | client |
| GET | `/tasks/{task_id}` | `getTask` | qa, asr, filetrans, portable_jobs | client |
| GET | `/tasks/{task_id}/raw-output` | `getRawProviderOutput` | review | — |
| POST | `/tasks/{task_id}/reconcile` | `reconcileTask` | qa, filetrans | client |
| POST | `/tasks/{task_id}/retry` | `retryTask` | asr, filetrans | client |
| POST | `/tasks/{task_id}/cancel` | `cancelTask` | billing, qa, asr, filetrans, portable_jobs | client |
| GET | `/source-snapshots/{snapshot_id}` | `getSourceSnapshot` | qa | client |
| GET | `/questions` | `listQuestions` | qa | client |
| PATCH | `/questions/{question_id}` | `updateQuestion` | **缺** | client |
| GET | `/review-documents` | `listReviewDocuments` | review | client |
| POST | `/review-documents` | `createPersonalNote` | review | client |
| GET | `/review-documents/{document_id}` | `getReviewDocument` | review | client, sync |
| PATCH | `/review-documents/{document_id}` | `updateReviewDocument` | review | client, sync |
| GET | `/review-documents/{document_id}/revisions` | `listReviewRevisions` | review | client |
| POST | `/review-documents/{document_id}/personal-revisions` | `writePersonalRevision` | review | client |
| POST | `/review-documents/{document_id}/adopt` | `adoptReviewRevision` | review | client |
| POST | `/sync/operations` | `syncOperations` | sync | sync |
| GET | `/sync/changes` | `getChanges` | sync | sync |
| GET | `/sync/bootstrap` | `bootstrapSync` | sync | sync |
| GET | `/operations/{op_id}` | `getOperationReceipt` | sync | sync |
| GET | `/sync/conflicts/{conflict_id}` | `getConflict` | sync | sync |
| POST | `/sync/conflicts/{conflict_id}/resolve` | `resolveConflict` | sync | sync |
| POST | `/exports` | `createExport` | portable_jobs | — |
| POST | `/imports/preview` | `previewImport` | portable_jobs | — |
| POST | `/imports/commit` | `commitImport` | portable_jobs | — |
| GET | `/deletions/{deletion_id}` | `getDeletion` | deletion | sync |
| GET | `/search` | `search` | operations | client |
| GET | `/notifications` | `listNotifications` | operations | client |
| POST | `/notifications/{notification_id}/read` | `readNotification` | operations | client |
| POST | `/feedback` | `submitFeedback` | operations | client |
| GET | `/admin/users` | `adminListUsers` | billing_admin | client |
| PATCH | `/admin/users/{user_id}` | `adminUpdateUser` | billing_admin | client |
| GET | `/admin/users/{user_id}/quota` | `adminGetUserQuota` | billing_admin | client |
| GET | `/admin/invitations` | `adminListInvitations` | billing_admin | client |
| POST | `/admin/invitations` | `adminCreateInvitation` | billing_admin | client |
| POST | `/admin/invitations/{invitation_id}/revoke` | `adminRevokeInvitation` | billing_admin | client |
| POST | `/admin/invitations/{invitation_id}/reissue` | `adminReissueInvitation` | billing_admin | client |
| POST | `/admin/quota-adjustments` | `adminAdjustQuota` | billing_admin | client |
| GET | `/admin/usage` | `adminGetUsage` | billing_admin | client |
| GET | `/admin/health` | `adminGetHealth` | **缺** | client |
| GET | `/admin/switches` | `adminGetSwitches` | billing_admin | client |
| PATCH | `/admin/switches` | `adminUpdateSwitches` | billing_admin | client |
| GET | `/admin/audit` | `adminListAudit` | **缺** | client |
| POST | `/ws-tickets` | `createWsTicket` | auth | capture |
| GET | `/review-revisions/{revision_id}` | `getReviewRevision` | review | client, sync |
| POST | `/auth/recovery/enroll` | `enrollRecoveryMfa` | auth | auth-client |
| POST | `/auth/recovery/confirm` | `confirmRecoveryMfa` | auth | auth-client |
| GET | `/class-sessions/{class_session_id}/audio-manifests` | `listAudioManifests` | capture | client |
