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
