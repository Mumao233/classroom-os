# INT-3 合成来宾运行手册

基点 `e37b41e`，HTTP 契约 0.5.0。负责人林珈诚。一个 Windows VMware TEST 来宾运行正式 Vite 构建、FastAPI、PostgreSQL 和两个独立的 SeaweedFS 实例。浏览器在来宾本机访问脚本打印的 HTTPS 地址。后端已接入 INT-2 的目录与账户、INT-5 的课堂处理与后台读取。当前生产构建只接入账户页面，完整可点击的课堂和复习界面需合入 INT-4、INT-6。INT-3 的组合验收通过真实 HTTPS 操作学习数据。

## 启动与验收

来宾需要本次**含未提交文件**的完整工作树、本地盘、Python 3.12、PG 17、SeaweedFS、Node 24 及对应的离线依赖。默认路径沿用既有 TEST 镜像。脚本支持 `-PgBin`、`-Weed`、`-Python`、`-Node`、`-Modules`、`-Deps` 或 `-Wheelhouse`。准备的 Python 包要包含 Pillow。首次启动在私有目录生成密码、密钥、CA、证书、数据库登录、TOTP 管理员、学生和注册邀请。启动会先迁移并安装 PR-11a 计费 SQL，再核验两个桶、删除账本、HTTP、worker 就绪状态。

```powershell
# 来宾工作树根目录。交互使用时在第二个来宾终端停止
.\tools\int3\guest.ps1 -Action Start
.\tools\int3\guest.ps1 -Action Stop

# 一次性运行内置 HTTPS/WSS 冒烟和全量组合测试，收集证据后自动停止
.\tools\int3\guest.ps1 -Action Once

# 在同一轮追加已准备好的 Playwright 或 HTTP 验收文件
.\tools\int3\guest.ps1 -Action Once -AcceptanceScript J:\tests\int3-acceptance.mjs

# 宿主 PowerShell 7 通过现有 PR-03b VMware broker 发起任务并取回证据
.\tools\int3\submit.ps1
```

宿主入口只接受干净的工作树：它把当前提交打包传给来宾，来宾核对 SHA-256 后解压到本次运行的独立目录再执行。`results.json` 的 `source` 记录提交号和包摘要，取回时与宿主核对，不符即失败。`-AcceptanceScript` 取已跟踪文件的相对路径，另有 `-GuestDeps`、`-GuestWheelhouse`；运行后默认清掉来宾副本，`-KeepGuest` 保留。手工复制的源码在证据中 `source` 为 null。broker 须已可用。任务中间文件位于 `work/int3/`；宿主 broker 只接受其既有 `work/pr03b/vmware-broker/scripts/` 下的作业，并使用自己的队列和传输目录。在历史单卷 TEST 镜像，来宾的 `J:` 可能映射到 `C:\j`。

浏览器使用 `work/int3/guest/test-ca.pem` 验证测试证书。浏览器配置的信任范围限于本次来宾测试。脚本生成的账户与邀请在来宾 `work/int3/guest/accounts.json`，仅运行账号可读。管理员登录需要其 TOTP。邮件 worker 将验证、重置和换邮动作写为 `runtime/mailbox/*.json`，内含收件人、用途、契约所用 token 以及带 fragment 的同源链接。自动验收从 `INT3_MAILBOX` 取验证凭据，测试邮箱使用 `.test` 域名。其他域名的收件人直接丢弃并记一条日志，不重试，账号停在未验证状态。

`Once` 为给定脚本设置 `INT3_ORIGIN`、`INT3_RUNTIME_CONFIG`、`INT3_ACCOUNTS_FILE`、`INT3_TEST_CA`、`INT3_MAILBOX`、`INT3_NODE_MODULES` 和 `INT3_EVIDENCE_DIR`。证据目录为 `outputs/int3/<运行号>/`。宿主只回收白名单 ZIP。其中 `stages.jsonl` 记录阶段、退出码与脱敏诊断，`browser.json` 记录 Chromium 登录和刷新结果，`composition.json` 记录组合测试逐例结果，`results.json` 记录整轮结果。启动早期失败时只有已产生的记录。每次验收使用原有业务限额，模拟生成会占用测试账户的合成额度。

## 进程和角色

```mermaid
flowchart LR
    browser[来宾浏览器] -->|HTTPS / WSS| http[FastAPI / 单个 Uvicorn 进程]
    http --> dist[已校验的前端 dist]
    http --> asr[同进程合成实时 ASR]
    http --> db[(PostgreSQL)]
    asr --> db
    worker[独立后台 worker] --> db
    http --> media[(私有媒体桶)]
    worker --> media
    http --> ledger[(独立删除账本服务)]
    worker --> ledger
    worker --> mail[来宾私有模拟邮箱]
```

| 进程 | 数据库登录与职责 |
|---|---|
| 来宾准备进程 | 独立 SCRAM bootstrap 登录仅用于本实例的迁移、建角色和合成种子。运行配置只引用服务登录。 |
| HTTP 与实时 ASR | `runtime` 执行 owner/RLS 事务；`verifier`、`session` 使用分开的身份函数；`identity` 处理注册和激活；`billing_gateway` 调用管理函数；`billing_reconciler` 核账；`scheduler` 领取实时 ASR；`deletion` 检查放行并重放墓碑。 |
| 后台 worker | `runtime`、`scheduler` 驱动持久任务；`deletion` 处理过期、物理删除和导入暂存清理；`identity` 领取注册验证邮件，`auth_mail` 领取加密的账号邮件；`billing_operator`、`billing_reconciler` 维护账期与核对费用。 |
| PostgreSQL、两个 SeaweedFS | 各自只监听来宾回环端口。私有媒体与删除账本使用不同实例、桶和凭据。 |

实时 ASR 与事件 WebSocket 共用临时字幕缓冲区，终稿、租约、幂等回执及事件游标持久化在 PostgreSQL。独立 worker 分组轮询问答、总结、Filetrans、历史模拟任务、导入导出、删除、两种邮件和计费维护。搜索直接读取有权限的当前行，运营通知和 outbox 由现有事务触发器生成。平台告警保留其待处理状态。

正常停止时停止领取任务，等待当前工作和 HTTP lifespan 结束，再停数据库及对象服务。进程意外退出时，控制器报出失败并回收整组，需要再次 `Start`。重启复用原始密钥、存储和数据库。数据库和两个桶只在首次启动时创建，之后发现缺少即停止启动，避免拿空库或空桶顶替已丢失的数据。过期租约交给各类 worker 的既有恢复逻辑。可能收费的 unknown 尝试保留原费用事实，禁止自动重发。WS 重连使用新票据和持久游标。

## 配置

`RuntimeConfig.load` 从来宾私有的 `runtime.json` 读取设置。相对路径以配置文件目录为基准。DSN、密钥和 S3 凭据使用 `{"file":"文件名"}` 或 `{"env":"INT3_变量名"}`。直接调用入口时，`INT3_ORIGIN` 可覆盖配置的 origin。来宾控制脚本清除宿主继承的 origin 并选用此次实例的回环端口。

| 配置项 | 格式和启动约束 |
|---|---|
| `environment`、`origin` | 显式 `synthetic`，单一 `https://127.0.0.1:<端口>`。HTTP 接收端不信任转发头。 |
| `database` | 上表 10 个服务登录的 DSN 引用。每个登录独立、同库同端口；沿用 `validate_test_database_target` 的 `pr02a_`、回环、非 5432、禁止连接查询串及继承 PG 环境变量检查。 |
| `keys` | `encryption/commitment/cursor/confirmation/cache/mail` 分别引用独立的 32 字节十六进制密钥。重启复用。可信设备、持久恢复的产品门禁继续关闭。 |
| `media`、`ledger` | 各有 `endpoint/bucket/region/access_key/secret_key`。两个端点独立。私有桶和账本由现有适配器核验。 |
| `paths` | `contract` 指正式 OpenAPI 0.5.0；`frontend` 指已验证的 `web/frontend/dist`；`private_dir` 保存服务工作文件；`password_list` 指合成密码拒绝名单。公开目录与私有目录分开。 |
| `password_policy` | `sha256` 和带时区的 `expires_at`，校验名单完整性与有效期。来宾样例的名单批准和证书有效期为 30 天。 |
| `features` | `qa/review/sync/capture/asr/filetrans` 均为布尔值；sync 依赖 review，ASR 与 Filetrans 依赖 capture。来宾样例显式开启六项，数据库的预算、同意和开关仍逐次检查。 |
| `prices`、`billing_actor` | 四个价格 UUID 分别对应 `qa/review/asr/filetrans`，须匹配合成价目行和目的地。计费维护使用预置合成 actor UUID。 |
| `capture_consents` | `microphone/recovery/asr` 各有 `text/version`。生成的版本为原文 UTF-8 的 SHA-256，采集打开时须与数据库策略一致。 |
| `minimum_client_build` | 与已校验的 `index.html` 中 `classroom-build` 匹配。本基点沿用前端发布标识 `web-alpha-0.1.0-pr09a`。 |

Vite、TypeScript 和原 `verify-build.mjs` 在来宾的 `work/int3/` 临时源码副本内运行。后端最后挂载产物，SPA 深链接返回 no-store 的 `index.html`。带 Vite 哈希的资源缓存一年。未知 API、WS、缺失资源返回相应的错误。CSP 只允许同源脚本和同源 WSS，允许组件的行内样式；Permissions Policy 关闭真实麦克风与摄像头。

## 跨进程删除放行

`0022_deletion_admission` 接在 INT-5 的 `0021_classroom` 后面，复用其 UNLOGGED 放行表。每次启动先关闭门，再核对独立账本、重放缺少的撤权。关闭返回事务标记，只有完成该轮核对的标记仍匹配时才可开门。数据库、表 OID、服务启动时刻与事务标识共同绑定凭据；历史备份、重启前记录和过期核对不能直接开门。

`deletion.ready` 要求本进程已核对，并以独立短事务读到共享放行。缺行、数据库错误或角色权限错误均关闭。请求进入时记下当次放行的标识，任何响应（包括错误）的头和正文发送前，以及已建立的 WS 发送时都要求标识未变；中途关过再开的门算作另一次放行，旧响应一律不发。被换掉的读请求返回可重试的 `SERVICE_DISABLED`，写请求可能已提交，返回不可重试的 `RESULT_UNKNOWN`。任一进程发现账本冲突并关门后，其他进程的搜索、采集、事件、Filetrans 和导入导出随之受阻。在途流会中断，已交付字节不能撤回。修正账本或权限并重新核对；恢复备份仍须在隔离状态用外部 witness 和撤权清单跑原恢复流程。操作者给出的外部 witness 存入数据库，之后每次核对都带上它；账本落后于 witness 时，重启 HTTP 或 worker 也不会重新放行，需修复账本或由操作者给出新的 witness。账本短暂不可用期间完成的本地撤权，由 worker 每 30 秒补登记，随后进入物理删除，不必重启。恢复流程只接受操作者当场给出的 witness，数据库里存的不算。实时 ASR 领取任务后、首次提交前遇到关门，任务保留预留并在租约到期后重新排队。依据见 [PR-11c 验证](../pr11c/PHASE1-VERIFICATION.md)。

## 验收和合并

- `Once` 经真实 TLS 验证登录、会话、生产资源缓存、深链接、未知 API、WSS 单次票据与事件重放。重启 HTTP 和 worker 后，同一会话须能读取同一课程。Playwright 另起临时 Chromium，用本次证书公钥指纹打开正式页面，完成登录、深链接刷新、会话校验和退出。
- 全量组合测试将正式 138 个操作与实际注册的方法、路径、operation ID 逐项比较。预期挂载 131 项，清单明确列出未挂载的 D4 四项和 INT-7 三项。Meta 的功能位取配置与当前运营开关的交集（开关最多缓存 5 秒），计费关闭时 ASR 和 AI 都显示关闭，实时转写或整段转写有一种可用即显示 ASR，模式版本取自数据库。冻结契约外已有的 08c 分片路由仅在合成环境供现有导入导出实现使用。见 [组合测试及逐项清单](../../../web/backend/tests/integration/test_int3_composition.py)。
- 组合测试用普通 RLS 仓储建新合成课堂，再经 HTTPS 完成问答、总结和显式采用。第二账号、并发 CAS、同键重放、错用游标、删除后重放均走实际入口。
- 双进程门禁、ASR 及邮件专项使用既有 VMware **隔离 fixture 集群**。按 PR-11c runner 提供 `PR02A_TEST_ADMIN_URL` 和双对象服务，开启 `PR04B_DELETION_INTEGRATION=1`、`PR05B_CAPTURE_INTEGRATION=1`、`PR11C_OPERATIONS_INTEGRATION=1`。在来宾的 `web/backend` 执行下列命令。INT-3 应用库采用 SCRAM，独立 fixture 集群负责临时建库和角色生命周期。

```powershell
python -m pytest -q tests/integration/test_int3_deletion_admission.py tests/integration/test_int3_asr_worker.py tests/integration/test_int3_worker.py
python -m pytest -q tests/integration/test_deletion_restore.py tests/integration/test_pr11c_operations.py tests/integration/test_capture_recovery.py tests/integration/test_filetrans.py tests/integration/test_pr08c_jobs.py
```

INT-2 和 INT-5 在 [HTTP 入口](../../../web/backend/classroom_web/entrypoints/runtime_http.py)装配，共用同一 auth、数据库、删除门和能力配置。迁移链为 0020、0021、0022。

## 回退与待负责人确认

停止用 `guest.ps1 -Action Stop`。要丢弃本次合成实例，在已停止的来宾执行 `guest.ps1 -Action Clean`，会删除带标记的私有实例、数据库、对象和受管 dist。离线依赖缓存及验收证据可复用。需要留存实例或分析未知费用时只停止；保留私有状态和两套对象存储。0022 采用向前修复，旧服务回退应使用独立的原版本合成实例，避免旧门禁访问新数据。

待负责人确认的两项是三类真实采集授权的原文与版本，以及 INT-4/6 接线后首次可用于区分协议兼容性的正式前端构建标识。D4 的恢复时点、INT-7 的可信设备及账户注销继续按原决议推进。合成 ASR 和 AI 测试只检查协议、账本和工作流。依据见 [INT-1 契约决议](../coordination/INT1-CONTRACT-DECISION-20261202.md)。

## 改动文件和本轮验证

下表列出相对工作树根目录的文件，同目录内以文件名列出。

| 目录 | 文件 |
|---|---|
| `web/backend/classroom_web/entrypoints/` | `runtime_config.py`、`runtime_services.py`、`runtime_http.py`、`runtime_static.py`、`runtime_worker.py`、`http.py`、`worker.py`、`deletion_http.py`、`capture_ws.py`、`media_http.py` |
| `web/backend/classroom_web/application/` | `asr_worker.py`、`deletion.py`、`identity.py` |
| `web/backend/classroom_web/infrastructure/` | `deletion_repository.py`、`synthetic_delivery.py` |
| `web/backend/migrations/versions/` | `0022_deletion_admission.py`、`0022_deletion_admission.sql` |
| `tools/int3/` | `guest.ps1`、`guest.py`、`submit.ps1`、`provision.py`、`smoke.py`、`browser.mjs`、`composition_report.py` |
| `web/backend/tests/integration/` 新测试 | `test_int3_composition.py`、`test_int3_deletion_admission.py`、`test_int3_worker.py`、`test_int3_asr_worker.py` |
| 同目录的适配 | `conftest.py`、`test_capture_recovery.py`、`test_deletion_lifecycle.py`、`test_filetrans.py`、`test_pr11c_migrations.py`、`test_pr11c_operations.py`、`test_trusted_device_guard.py` |
| `docs/web-alpha/int3/` | `RUNTIME.md` |

宿主为 Windows，使用已有 Python 3.12.14 和 INT-1 只读 `validation-deps`。系统 `python3.12` 启动器缺少目标，改用 PR-03b 工具目录中的同版本解释器。下列检查均退出 0。

| 命令 | 结果 |
|---|---|
| `python -m py_compile <新增及修改的 Python 文件>` | 31 个文件编译通过，字节码在 `work/int3/` |
| `git diff HEAD --check`；新增文件逐个执行 `git diff --no-index --check` | 已跟踪改动及 20 个新增文件均无空白诊断 |
| `python -I -B tools/overnight/check_contracts.py --deps <INT-1 validation-deps>` | 9 项通过，121 条路径、138 个操作、168 个 schema |
| `python -I -B tools/pr07b/check_contract.py --deps <INT-1 validation-deps>` | 正式与计费组合各通过 118 个正例、164 个反例 |

来宾的 pytest、PostgreSQL、对象存储、TLS/WSS 与浏览器测试由负责人运行后，以当次来宾证据填写结果。
