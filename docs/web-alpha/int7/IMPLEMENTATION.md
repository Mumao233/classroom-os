# INT-7a 后端实施记录

本记录覆盖 INT-7a 和 Astra 第一轮复审后的修复。基线为 `8a07502`，本轮开始时 HEAD 为 `e93e6f4`。两个部署开关均默认关闭。已有六字段 `features` 配置仍可加载。新设备登录后保持未信任，录音仍需单独同意。

## 部署和数据库权限

| 设置 | 服务端行为 |
| --- | --- |
| `features.trust_device` | 控制 `/me/devices/trust`、`trustDevice` 证明和缓存服务。签发解锁证明和发钥还须通过 PostgreSQL 缓存策略。`/meta` 的 `features.trusted_cache` 取部署开关与该策略的交集，沿用 5 秒元数据缓存。 |
| `features.account_deletion` | 单独控制 `/me/deletion-preview`、`/me/delete` 和 `deleteAccount` 证明。已有课程和课堂删除路由可独立使用。 |

合成 VMware 的 `runtime.json` 可分别将上述字段设为 JSON 布尔值 `true`。正常合成启动流程会运行 `tools/int3/provision.py`。启用信任时，它给专用 session 登录补授 `identity_api.trust_current_device(jsonb)` 的 EXECUTE，并开启 `identity_control.cache_policy`，适用于新建和已建实例。本轮部署支持学习与草稿发钥。录音恢复和历史密钥恢复仍关闭，`persistent_recovery` 保持 false。契约 0.5.0 使用已有的 `trusted_cache` 字段报告缓存能力。

迁移 0025 用列权限限制普通 session writer 对设备的写入，授权前验证 trust writer 的 NOLOGIN、NOINHERIT、非特权属性及双向角色成员关系。session 登录负责信任函数，关闭信任时启动检查接受原 `SESSION` 函数集，也接受已配置可选授权的 session 登录。业务登录通过 `classroom_web_runtime` 组执行 `public.classroom_web_confirm_account_erasure(jsonb)`，使注销证明消费与业务封存处在同一事务内。verifier 继续只用验证函数。

信任回执以锁内验证的 owner UUID、操作名和幂等键查存。证明仍绑定当前会话、设备、安全代次和完整请求。换设备后，旧证明被拒；用新证明复用同一键返回 `409 IDEMPOTENCY_MISMATCH`。不同 owner 可独立使用同一键。撤销设备清除信任并推进密钥代次。学习和草稿各自发放租约，策略上限 1800 秒，并受会话截止时间约束。

## 账户注销的失败语义

预览计入课堂外媒体，确认令牌绑定会话和账户范围。提交在账户锁内复核预览和最长 120 秒的单次证明。等待账本互斥锁和开始存储调用共用 HTTP 入口截止时间，扣除单次存储调用预算和 1 秒本地封存、提交余量。成功返回 202 时，设备与会话均已撤销。

| 账本结果 | 客户端与数据库状态 |
| --- | --- |
| 在 PUT 前拿不到锁、连接未建立，或存储明确拒写 | `503 STORAGE_UNAVAILABLE`，`retryable=true`。数据库回滚，账户仍可用，原请求和证明可以重试。 |
| PUT 后丢失响应、返回可能已写入的服务端错误，或写后复读超时 | 先提交回执、账户墓碑和会话／设备撤销，再返回 `503 RESULT_UNKNOWN`，`retryable=false`。账本位置为空期间，物理清理任务无法领取。 |
| 已追加但本地封存或事务提交失败 | 关闭共享准入，写请求返回 `RESULT_UNKNOWN`。对账核对账本并补做本地封存后重新开放。 |

在发出 PUT 之前，服务用独立 PostgreSQL 事务记下账户、请求 ID 和提交事务号。它在取得账户写锁前预借独立连接，池内等待上限 0.5 秒，新连接超时 2 秒。登记和撤标共用该连接，按 HTTP 剩余预算收紧 SQL 超时，单条语句最长 500 毫秒，锁等待最长 250 毫秒。正常封存与清除标记一并提交。存储明确拒写后先撤标，再回滚证明。

若登记事务的 COMMIT 回应丢失，服务停止发起 PUT，返回 `RESULT_UNKNOWN`，因为数据库可能留有标记。若 PUT 结果不明且本地封存也回滚，持久标记使同库其他进程继续拒绝访问，即使显式关闭准入的数据库调用失败也返回 `RESULT_UNKNOWN`。对账空读且发现未解决标记时，会报告 `UnconfirmedAccountAppend`。迟到的账本记录可读后，重新运行 `reconcile`，核对 `unresolved` 为空且 `ready` 为真。若记录始终不可见，需要独立核实存储端最终结果，才能进行人工恢复。

已有本地墓碑时，对账按同一 intent 恢复。找到已落盘的记录就补上原账本位置。若只有已确认注销的本地墓碑，就以同一 intent 补记，再允许清理。两种情况都保持账户封禁。

## 回归用例

- `test_int7_runtime_features.py` 覆盖旧配置、独立开启及错误类型。`test_int3_composition.py` 对照合成部署配置检查 HTTPS 路由、证明、发钥和元数据。默认关闭和显式开启两套配置均待访客机验证。
- `test_trusted_device_guard.py` 覆盖 0024→0025、七项角色属性、双向成员关系，以及基础 session 登录、带可选授权的 session 登录、verifier 和业务 runtime 的权限。既有 `test_capture_migration.py` 保留历史迁移链断言。`test_int7_trust.py` 覆盖跨会话同键、跨账户同键、并发回执、证明过期和撤销设备。`test_cache_keys.py` 分别关闭服务与数据库策略，核对发证和发钥。
- `test_int7_account_deletion.py` 在合成 PostgreSQL 和独立 S3 夹具上注入拒写、PUT 响应丢失、复读超时和本地事务故障，并叠加迟到 PUT、本地封存／提交回滚和关闭准入失败。另有用例覆盖标记连接池耗尽、标记表锁冲突和登记 COMMIT 后丢失回应。断言包括错误码、凭原证明重试的条件、账户封禁、物理清理顺序及重启后的恢复。等待超时用例用 `FOR UPDATE NOWAIT` 检查账户写锁已释放。
- PR-05a、08a、08b 的正式浏览器驱动各自登录，以当前设备取得绑定写入体的证明，然后确认信任。PR-08b 的两台设备分别操作。原生 IndexedDB 场景验证草稿先到期、学习继续可读，重新解锁后仍可取回唯一稿。正式 HTTP 场景把合成 PostgreSQL 租约临时设为 10 秒，验证断网时学习先到期、草稿随后到期，夹具结束后恢复原策略。

## 本轮宿主验证

Windows，Python 3.12.14，Node.js 24.19.0。下列静态检查和定向纯测试均退出 0。

- `python -m compileall -q web/backend/classroom_web web/backend/migrations web/backend/tests tools/int3/provision.py`。
- 在 `web/backend/tests/unit/` 运行 `test_int7_runtime_features.py`、`test_deletion_values.py`、`test_measured_reauth.py` 和 `test_auth_commit.py`，25 项通过。
- 对 `tools/pr05a/formal/browser.mjs`、`tools/pr08a/formal-browser.mjs`、`tools/pr08b/browser.mjs` 和 `tools/pr08b/formal-browser.mjs` 逐个运行 `node --check`。
- Alembic 以 `sql=True` 离线生成 0024→0025 的 SQL。`git diff --check` 通过，`openapi.json` 与起始 HEAD 一致。

另对七个相关集成测试文件尝试了 `pytest --collect-only`。宿主已有 Python 环境缺少锁定的 HTTP、身份和对象存储依赖（包括 `httpx`、`uvicorn`、`pyotp`、`botocore`、`fastapi`），收集在导入阶段退出 1，未执行集成用例。

PostgreSQL 实际升级、对象存储故障与对账、真实浏览器和完整 r1 均待 VMware 验收。本轮未运行远程 CI。0025 按复审要求原位修订，已应用旧版 0025 的合成库需要从 0024 快照或新测试库验证，以便 Alembic 执行本版 SQL。

## 生产工作区 Chromium 门禁首次交接（历史，`0f4da3b`）

在编写驱动前核对了生产组件。下面两个步骤被当前 UI 阻断，已按本轮约定停止开发并交前端处理。五个场景均待在 VMware 的正式工作区实测，本轮没有新增 pytest 用例、浏览器驱动、截图或运行结果。

| 验收步骤 | 当前源码行为 |
| --- | --- |
| 场景 1：解锁学习和草稿，断网后重新打开资料，从加密副本进入编辑并保存 | `ReviewReader.tsx:109` 在查询没有文档时直接返回 `OfflineCopy`。第 239–241 行显示“只能阅读”，随后只渲染正文。带 `edit-personal` 的编辑器只在常规阅读器分支挂载（第 157 行）。复验时应先看见 `offline-copy` 和种子正文，再从同一页面进入编辑。工作区查询有 30 秒新鲜期，单纯 SPA 导航不保证内存里的查询结果已被回收。 |
| 场景 3：到期预警自动保存正在编辑的草稿，到期后同一编辑器显示暂停 | `ReviewReader.tsx:448` 在草稿预警时触发入队。正文和备注未再次修改时，入队成功回调在第 425 行关闭编辑器。第 440 行的暂停条件要求编辑器仍然打开，因此第 463 行的 `editor-suspended` 无法在这条成功路径上显示。复验时应连续观察预警、自动保存和到期状态，并核对学习用途仍可读。 |

源码入口见[复习阅读器](../../../web/frontend/src/pages/review/ReviewReader.tsx)和[工作区查询配置](../../../web/frontend/src/app/Workspace.tsx)。场景 2 的丢答复去重、场景 4 的明确拒绝和场景 5 的账户注销也没有本轮浏览器结果。

**r1 收集和时间预算。** `work/pr11b-backend/prepare.py` 的 r1 会扫描 `tests/integration/test_*.py`。按拟用文件名 `test_int7_workspace_browser.py`，用例落入 `backend-foundation`。访客脚本已准备 Node、前端自己的 `node_modules`、Playwright Chromium、PostgreSQL 和 SeaweedFS。测试可在自己的临时目录单独构建启用两个 INT-7 开关的前端。若要随 `evidence.zip` 回收截图和 JSON，需将这些文件复制到访客 runner 的 `$out`，或给驱动配置该目录下的输出位置。

历史批次 `b11b-r1-b4eae94812` 的 `ev/commands.json` 记录 Vite 构建 12.703 秒、foundation 924.578 秒，JUnit 记录 PR-08b 正式浏览器用例 80.581 秒。假设新驱动共用一次构建、一次服务启动，并控制浏览器查询缓存回收的等待时间，预计新增约 2–4 分钟，foundation 共约 17–20 分钟，须以首次实跑校准。该组 pytest 时限为 20 分钟。旧完整批次的 broker 在 60 分 3 秒返回超时，适合用已有的 `--batches foundation` 单独提交此组，再分批完成其余组。本轮仅读取 runner 和历史记录。


## 生产工作区 Chromium 用例（`7db2c80`，待 VMware 首跑）

`7db2c80` 已在离线副本挂载个人稿编辑器，并允许预警自动关闭表单后显示到期暂停提示。本轮新增一个 pytest 入口，五个场景分别使用新的 Chromium 上下文。每个场景通过正式 UI 登录，通过已认证的 HTTP API 建立合成学期、课程、课堂和带个人版本的笔记。单个场景的断言失败后，驱动记录结果并继续执行其余场景。[pytest 入口](../../../web/backend/tests/integration/test_int7_workspace_browser.py) · [Chromium 驱动](../../../tools/int7/workspace-browser.mjs)

测试使用前端自身的 Vite 和依赖，以 `--mode production` 单独构建到 pytest 临时目录，仅在构建进程启用 `VITE_OFFLINE=enabled` 和 `VITE_ACCOUNT_DELETION=enabled`。正式 FastAPI 路由在 loopback HTTPS 上提供页面及 API，夹具使用独立 PostgreSQL 测试库和两套 SeaweedFS 对象服务。Chromium 放行本次证书的公钥，驱动侧 HTTP 请求使用本次证书链。信任和两种解锁均由账号页面发起。

| 场景 | 通过条件 |
| --- | --- |
| 1. 离线副本编辑 | UI 确认信任当前设备并分别解锁学习、草稿。阅读器写入学习缓存后断网，经 SPA 离开并返回，在 `offline-copy` 中读到种子正文，编辑并加密保存。重连后两个窗口均锁定，重新解锁草稿产生一张 `applied` 回执。服务端只新增一个正文完全一致的个人版本，面板显示“草稿已解锁。离线保存的修改：1 条已提交。” |
| 2. 在线写入丢答复 | 正式个人稿 POST 返回 201 后才截断浏览器响应。编辑框保留原文，断网后原样入队。重放操作 ID 与在线写入键相同，请求体逐字段一致，最终只增加最初 201 对应的版本。 |
| 3. 编辑中草稿先到期 | PostgreSQL 为草稿签发 45 秒租约，随后为学习签发 1800 秒租约。编辑者不点击保存，驱动等待预警、自动加密保存和表单关闭，再检查到期提示、编辑暂停及按钮禁用。此时重新打开资料仍能读出学习副本。重连提交后核对自动保存的正文、回执及唯一服务端版本。 |
| 4. 已缓存资料被拒绝 | 先断网读出副本，保留学习解锁，随后通过正式预览和删除接口撤销课堂访问。单独放行阅读器的文档 GET，核对页面与独立认证请求收到的实际拒绝状态（403、404 或 410）及错误码。页面显示对应原因，隐藏种子正文，拒绝后没有重新挂载离线副本。 |
| 5. 账户注销 | 预览的课堂数与账户可见课堂清单相符，媒体量为合成夹具的 0 KB。勾选不可恢复确认并填写密码后，真实再认证成功，注销返回 202，页面回到“登录课间”。独立客户端在注销前凭原 cookie 读到同一会话，注销后请求相同接口得到 401。 |

离线副本场景以同一文档 UUID 的大写拼写打开在线资料，再用服务端返回的小写拼写重新进入。两次请求指向同一资源，React Query 按路由参数分别缓存。驱动等待 IndexedDB 提交对应学习记录的元数据，确认第二次 GET 传输失败，再核对离线标记及正文。全程使用 SPA 导航和真实时钟。[保存及丢答复](../../../tools/int7/workspace-saves.mjs) · [到期及拒绝](../../../tools/int7/workspace-expiry-refusal.mjs)

**新增 UI 阻断（源码核对）。** 在这个版本中，`sync/runtime.ts:1006–1009` 在收到成功回执后移除对应行。`app/OfflinePanel.tsx:98` 随后用剩余队列统计已提交数，空队列在第 32 行得到“没有待提交的离线修改。”。因此预计场景 1 会在提示文字处失败。驱动在最终文字断言前记录实际提示、已确认的操作 ID、服务端版本数及截图。[运行时](../../../web/frontend/src/sync/runtime.ts) · [离线面板](../../../web/frontend/src/app/OfflinePanel.tsx)

**访客机归档与预算。** `prepare.py r1 --batches foundation` 收入新增驱动及用例。r1 已设置原生 Chromium、删除服务和同步集成开关。驱动直接写入 `outputs/pr11b-backend/int7-workspace/<run-id>/`，访客脚本的 `finally` 将其归入 `evidence.zip` 的 `int7-workspace/<run-id>/`，无需增加复制步骤。`result.json` 逐场景保存结论、耗时、观测值或错误，各场景子目录保存关键画面以及成功或失败截图。Vite 上限 90 秒，Node 驱动上限 360 秒。参考上次 foundation 的 15 分 25 秒及本次 45 秒真实到期等待，预计新增约 2–4 分钟。该组 pytest 的 20 分钟上限和完整 broker 的 60 分钟上限仍适用。

**本轮验证范围。** 在 Windows 宿主用 Python 3.12.14 对新增 pytest 及其 `conftest.py` 运行 `compileall`，用 Node 24.19.0 对上述三个驱动模块逐个运行 `node --check`。本轮未运行 Vite、PostgreSQL、对象服务或 Chromium，尚无本次运行的截图、回执或五场景通过记录。关页重开、切换账号、双设备冲突和录音恢复也不属于这五个工作区场景。

## 第四轮修复（基线 `7132e1a`）

- 条件 PUT 收到带 S3 错误码的 4xx 拒写时，账户注销回滚并返回可重试的 `503 STORAGE_UNAVAILABLE`。例如 `400 InvalidDigest` 和 `405 MethodNotAllowed` 均可用原证明重试。412 仍重读账本。408、429 可能由已转发 PUT 的网关返回，与 5xx、读超时、缺少状态或无法解析的写入结果一样，按结果不明封存账户。建立连接前失败仍可重试。
- 浏览器夹具在模块专用合成库中复用 INT-3 的计费 DDL。启动 Chromium 前，用本轮证书通过 HTTPS 请求 `/api/web/v1/meta`，断言返回 200 且 `features.trusted_cache` 为 `true`。

Windows 宿主沿用上轮 Python 3.12.14，4 个改动的 Python 文件通过 `compileall`。定向单测 43 项通过，其中新增 18 项无网络账本用例，覆盖明确拒写、结果不明，以及 PUT 前后 GET 或列表响应解析失败时的分流。两个集成测试文件共收集 22 项；原证明重试、会话封存和浏览器五个场景仍待 VMware 实跑。

## Offline-authorization hardening (stacked on PR #55)

This package closes what PR #55 listed as known open after Astra rounds 3 and 4.

**Revisions withdrawn from a successful list.** The reader passes each complete revision list to `listedRevisions()`, before it caches the revision on screen. The runtime keeps the latest list per document, together with the time it arrived. A revision the list omits loses its exact grant and its default place, and an exact read already in flight for it grants nothing. An exact read that starts after the list arrived is newer evidence and stands: the server applies the same source check to it as to the list. A list still cached from before another tab added a revision therefore cannot withdraw that revision.

**Last window closing.** When no purpose holds a live window any more, `exactAuthority`, `protectedDocuments` and the remembered defaults are dropped, as on a lock. The next unlock therefore checks every exact revision again.

**Clock skew.** `AuthenticatedCache` uses the unlock answer's HTTP `Date` header (`onLocalClock`) to read the server deadline on the browser clock. The offset is measured from the moment the request was sent, so a slow answer cannot push the deadline later. `windowDeadlines()` then caps drafts and learning at 30 minutes from the request start (TBD-03). A slow browser clock can therefore neither stretch a 30-minute window nor outlast a shorter server or session deadline. Without a `Date` header the deadline is used as sent.

**After a reload or renewal.** An online learning unlock calls `learningHeaders()` (metadata only). It then re-reads from the server the exact revision of up to 50 retained review copies, even where a draft grant is still held, and a refusal ends that grant.

The restore runs after the refresh guard is released, so polls and sends continue meanwhile. It is fenced by the learning window's lifetime (a lock or expiry), not by metadata changes; an unrelated course change seen meanwhile does not abort it, and each copy is checked again against its document's current version. A definitive refusal withdraws only that revision (it does not lock every window, even if a concurrent read granted it meanwhile) and advances that document's generation. A server read of it already in flight then cannot grant it back, and a cached read of it already in flight discards its plaintext instead of returning it. The unlock reports success only if its learning window is still open. For a document without an adopted revision, the default follows the reader's rule among the confirmed copies: the newest personal revision, else the newest candidate. Exact reads for learning are fenced by the learning window, not the draft epoch.

**Offline-copy editor.** It is queue-only even after workspace reachability returns. Only a fresh server read of the document replaces the copy and restores online saving.

**Revision-only outage.** When the document read succeeds but the revisions read fails in transport, the reader falls back to the encrypted copy. It does so only for a copy of the document version the server just returned, and of the revision that version opens (the link, else the adopted one).

**Copy on screen after a refusal.** `snapshot().revocations` counts the refusals and withdrawals seen per document. The reader shows a cached copy only under the count it was read at, so a refused restore takes the text off the screen in the same render. It returns only if it can be read again. An unsaved edit started on that copy leaves with it, as it already did when the server refused the document.

**API-only reconnect.** The workspace's own offline→online transition calls `reconnected()`, which closes every window as the browser `online` event does. The Chromium refusal scenario now checks this lock. It also checks a refusal with stable reachability: online with learning unlocked, the refusal alone hides the copy.

**Learning reads during draft expiry.** Learning reads are fenced by a lock epoch that draft expiry does not advance, so an in-flight read survives a draft window closing.

**Unconfirmed sends.** A failed row whose error does not establish the server's outcome is shown as 待确认 ("awaiting confirmation") and counted as awaiting confirmation, not as not accepted. This covers a lost answer, an unavailable service or receipt lookup, and a `PENDING` receipt.

**Erasure wording.** The text now states what happens:
- access, sessions and devices are revoked at once;
- media and identity are erased afterwards;
- course and note records stay disabled and inaccessible, and are **not** physically deleted, because no worker erases relational content yet.

## INT-7b-1 前端：取回上次登录留下的草稿

**分区。** 每次完整登录都是新设备，旧设备的密文留在原来的 `[owner_id, device_id]` 分区。`listLeftovers()` 只读元数据，只看本账号，不统计也不提示其他账号。工作区里有一条提示，账号页列出服务端的历史 key 和本浏览器的数量。

**只读 key。** `HistoricalCache` 用旧设备的分区和 `recoverCache` 的答复，导入的 key 没有加密用途，`put` 和 `saveRecoveryDraft` 一律拒绝。窗口沿用 `windowDeadlines()`，最多 30 分钟；退出、换号、重新联网或关闭页面都会立即锁定。

**提交沿用原队列。** `HistoricalRecovery` 就是建在这个分区上的 `OfflineSyncRuntime`，所以先按原 `op_id` 查回执、冲突和来源授权检查都与平时相同。打开时不会自动提交。来源已删除或无权查看的草稿只计数，不显示也不导出。

**冲突。** 旧 key 不能保存新的处理结果。已信任且已解锁草稿的设备可以用 `moveDraft()` 把原修改移到当前队列（原 `op_id` 不变，新副本保存成功后才删旧副本），再用原有的冲突面板处理。未信任设备只能导出。没有提交过的合并稿也只能导出。

**结束处理。** 先由服务端登记结果，再删除本浏览器里这把 key 的密文。没有得到答复时什么都不删，重试使用同一个幂等键。`synced` 要求分区里已经没有内容，`exported` 要求剩余内容全部写进了导出文件并由用户确认，其余都是 `abandoned`，需要二次确认。

**服务端没有列出的密文。** 可能是那次登录仍然有效，也可能已过恢复期限。页面说明两种可能，只在用户二次确认后删除。

**待处理数量。** 解锁草稿后，`AuthenticatedOfflineSync` 把当前草稿 key 下的数量报给服务端，数量变化时再报。失败不影响任何操作。离线写入后直接关闭浏览器时，服务端的数量可能偏小，只作参考。它不影响保留期，也不决定是否提醒。本浏览器的提示直接读本地元数据。

## INT-7b-1 后端：历史 key 的保留、恢复与销毁（迁移 `0026_int7b_cache_recovery`）

**开关。** 恢复默认关闭，需要三处同时打开：部署配置 `features.trust_device` 和 `features.cache_recovery`，以及数据库 `identity_control.cache_policy.history_enabled`。任何一处关闭，四个接口和 `recoverCache` 证明都返回 `503 SERVICE_DISABLED`。`/meta` 的 `cache_recovery` 每次读取当前状态。

**保留期的起点。** 一台设备的最后一个会话真正结束时（退出、撤销、空闲或绝对到期中最早的一个），它的 key 记下 `superseded_at`，`destroy_at` 为其后 180 × 24 小时。之后的撤销不会改写更早的结束时间。学习缓存的 key 在此时立即销毁，不可恢复。没有任何会话记录的旧 key 无法证明结束时间，原样保留、不可恢复，也不进入清理候选。0025 时期如果后来的撤销已经覆盖了退出时间，迁移采用审计记录能证明的最早时间。

**恢复条件。** 调用者的完整登录必须晚于 `superseded_at`。更换 Cookie 不算新登录，因为 `established_at` 沿用最初那次登录的时间。此外还要有绑定本次请求的一次性近期证明、`recovery_confirmed` 和匹配的课堂。已撤销、已登记结果、已销毁或到期的 key 不放行。窗口取 30 分钟、会话截止和 `destroy_at` 中最早的一个；放行途中越过第 180 天时整个事务回滚。

**登记结果。** 只有取得过这把 key 的会话可以登记。登记后最多再保留 24 小时，且不晚于原来的 `destroy_at`。同一幂等键重放原答复。

**清理与提醒。** `classroom_web_sweep_cache_keys` 每次处理一个账号，多个 worker 用 `SKIP LOCKED` 分开。提醒点是第 0、30、60、90、120、150、173、179 天，停机后只补最近的一个。自迁移 `0028_draft_reminders` 起，尚未明确处理的可恢复草稿即使最后一次上报为零，仍按时提醒。录音在结束写入并确认上传后上报零，停止提醒。第 30 天起，每个账号每天最多一封加密暂存的摘要邮件，只含数量和最早期限，目前只投递到合成邮箱。清理有自己的线程，邮件故障不影响按期销毁。

**账户注销。** 账户进入 `erasing` 时，触发器立即清空该账户所有未销毁的密钥信封。

**KEK 轮换。** `keys.cache` 可以写成带版本的集合；原来的单文件写法等同 `int3-v1`。先向所有进程分发新旧 KEK 并切换写入版本，再运行 `python -m classroom_web.entrypoints.cache_kek --config <文件> rewrap`，最后用 `check <旧版本>` 确认剩余为 0 才能停用旧 KEK。每个信封替换前都会解开核对，替换用比较并交换，中断后可重跑。配置缺少仍在使用的 KEK 时，进程拒绝启动。

**运维须知。** `history_enabled` 关闭期间暂停草稿清理和提醒，录音到期仍会销钥。重新打开后，已经超过 180 天的草稿 key 会在下一轮清理中直接销毁，不再先提醒。打开前应先查明有多少 key 已到期。

## INT-7b-2 共享设备退出盘点

基线 `1bee854`（GitHub #57，INT-7b-1），依据 [TBD-03](../coordination/TBD-03-SIGNOFF-20261209.md) 和 [INT-7 设计](DESIGN.md)。2026-12-12 林珈诚确认 D4，除退出当前会话、退出全部和注销外，更改密码、关闭双重验证、确认新验证器、撤销当前设备也先盘点。撤销其他设备或会话不拦截。过期或外部撤销无法预先盘点，仍由历史恢复处理。契约 0.6.0、迁移 0026 和所有生产开关默认值不变。

- `ExitReview` 在认证页等待用户选择，期间不占用认证请求，仍接收换号和退出通知。退出前等待编辑器保存，按本账号的命名空间读取 IndexedDB 元数据。统计区分本次和历史草稿，冲突处理与原稿合算一项。学习副本不计入。未开启 `VITE_OFFLINE` 时不打开草稿库。无法盘点时明确提示风险，用户可重试、取消或二次确认后继续，不申请清理。
- 同步复用本次登录的离线队列和回执。导出时重新读取当前密钥下的持久化记录，覆盖解锁后其他标签页新存入的草稿，再按历史稿的授权读取流程核对每个版本和合并稿。解锁后不会因导出主动提交。下载必须由用户核对文件后单独确认才能用于清理。旧分区的同步、导出和放弃仍在“上次登录留下的内容”中完成。
- 退出前再次比较元数据和录音状态。敏感操作还在再认证返回后、写请求发出前检查。支持 Web Locks 时，同一会话只允许一个标签页提交退出操作。明确放弃需要二次确认，普通退出只处理本次登录的本地草稿。注销立即销毁所有恢复密钥，不能保留，确认放弃覆盖本账号在本浏览器的历史草稿。
- 仅收到结束会话的成功答复后才执行本地清理。在同一个读写事务内再次匹配账号、设备、键和版本。情况变化或清理失败时保留密文，已结束的会话无法撤回。服务端和浏览器之间没有分布式事务。其他设备的未同步内容无法由本浏览器检查。
- 开启离线草稿时，个人稿编辑和未发送的提问另计。只读页面中的编辑标记和版本，正文与备注合算一份。仅打开版本不计入，主动清空原备注仍算编辑。收起、保存失败或还未收到成功答复时，提示先返回保存或复制。加密草稿的同步、导出或锁定保留都不覆盖这些编辑。用户可单独确认放弃页面内容，保留加密草稿。
- 合并稿写入期间和写入失败时都通知同会话的其他标签页暂停退出。仅当前版本保存成功才解除这份合并稿的提示，较早版本的迟到答复和重试结果都不能清除新编辑的失败状态。
- 录音仍仅保存在页面内存。盘点所有课堂的未确认片段，覆盖录音停止时的尾段。采集中须先结束采集，等待自动续传后可重新检查，内存录音不能锁定保留。支持 Web Locks 的同源标签页仅登记同一会话是否仍有录音任务或未保存的编辑，不传输正文、录音、账号和数量。不支持此接口时仅能检查本页。跨页持久化与录音恢复属于 INT-7b-3。

测试入口为 `web/frontend/tests/int7b-exit-*.test.ts` 和 VMware 的 `test_int7_workspace_browser.py`。其中 `shared_exit` 覆盖两个合成账号、两个标签页、未入队的个人稿收起后取消退出并继续编辑、明确放弃、密文核对和旧账号重新取回。验收状态以对应提交的运行记录为准。

## INT-7b-3 未信任设备录音恢复

基线为 `52e8fed`（GitHub #58，INT-7b-2）。负责人林珈诚于 2026-12-12 确认 D2 和 D3，见 [设计确认记录](DESIGN.md)。涉及 [HTTP 0.7.0](../architecture/contracts/CHANGELOG.md)、数据库迁移 `0027_int7b_recording` 和合成音源。生产开关保持默认关闭。

### 授权与保留

- 部署已开启采集和历史恢复，数据库采集与缓存策略也允许时，`/meta` 才声明持久恢复。前端还要求离线构建和可用音源。每次由用户单独勾选并再认证。未选择时只使用页面内存，授权或空间检查失败时不开始采集。
- 本地池按浏览器总计 1,000,000,000 字节。开始前同时检查浏览器估算的剩余空间和池余量，两项各需至少 300,000,000 字节。写入时再次在同一 IndexedDB 事务核对用量。实际写满会停止新增，已提交的待传片段保留。
- `owner_id`、设备、课堂和采集批次共同约束密钥，AES-GCM 保护二进制 PCM、描述和恢复进度。每次追加原子保存片段与进度。密钥只留在页面内存中。解密窗口最长 30 分钟，单独的加密权限还须匹配有效租约和围栏。停止后最多用 60 秒核对已送出的尾段回执，此时没有写密钥。录音中的实时发送只短暂持有最近 15 秒内至多 15 块音频。
- 服务端在停止或租约失效后最多 168 小时销钥，不因续登或设备信任延长。验证访问时即时拒绝过期请求，后台分批销毁封装密钥。即使关闭历史恢复，仍执行录音到期清理。注销、删除、撤权和撤回授权优先。云端过期后不能补传，仍获授权且在本机恢复期内的片段可导出。

### 取回与清理

“账号与安全”按当前账号读取密文元数据。页面刷新后从本次登录重新解锁，重新登录后需完整登录、明确确认和针对历史密钥的再认证。恢复不会访问麦克风或发起转写。补传先向服务端确认已结束的批次及原始范围，沿用录音时的片段描述、摘要和操作键。只有匹配的持久回执才能移除相应密文，最后一块与恢复进度同时清除。部分失败只保留尚未确认部分。

导出将仍待传的片段按序拼为 WAV，已确认的片段和未采集的时段不在文件中。生成文件后，浏览器在启动下载前通过 `GET /class-sessions/{class_session_id}/capture/recording-export` 再次核对录音批次、同意记录和本机恢复期限，并检查本页的课堂和音频撤销记录。即使课堂仍可读，删除音频后也不能导出。该查询不申请密钥或补传权限。下载不触发清理。

解密窗口内，自动上传优先重试最早的未确认片段。窗口过期后才允许新采集的片段先发。停录后仍有待传队列时，其他标签页须等原页面处理完毕或关闭。同一页面手动处理前先等待本次录音的尾段和在途请求。每次补传确认同步更新原采集队列，部分成功时仍保留其余片段。结束写入并收到全部回执后，上报空队列以停止提醒。明确放弃只清除用户确认的本机副本，删除事务再次核对内容是否变动。浏览器主动清站点数据或用户在浏览器外删除文件，可能使恢复不再可用。

### 验证与回退

相关入口为 `test_int7b_recording.py`、`test_int7_runtime_features.py`、`int7b3-*.test.ts` 和 `test_int7_workspace_browser.py`。合成体积用例只测二进制信封、加密开销与待传进度，不代表浏览器物理占用或两小时实时采集。随包 Chromium 场景与 TBD-03 双稳定版验收分开记录。

升级前核对旧版是否存在未销毁且缺少采集批次的录音密钥。若有，迁移会中止，需要逐项核对原始授权。回退先停新增并留出补传和导出时间，关闭前端入口与恢复开关，保留集成迁移和销钥任务。仅允许向前修复数据库。
