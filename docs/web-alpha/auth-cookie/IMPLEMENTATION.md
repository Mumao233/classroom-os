# 认证 Cookie 只设不删：实现与验收

设计和评审见 [DESIGN.md](DESIGN.md)。本分支 `feature/web-auth-cookie-scope` 叠在 `feature/web-int-fix`（远端 `ac62ea5`）上。

## 改了什么

**后端**

- `AuthReply` 去掉 `clear_session`、`clear_recovery`，HTTP 层不再写过期 Cookie。退出、全部退出、改密码、撤销本设备、确认 MFA、确认邮箱、密码重置、自动恢复确认和放弃恢复都只在服务端结束会话或流程（撤销、`security_epoch` 递增、放弃、消费）。失效 Cookie 留在浏览器里，服务端不再接受，下次登录覆盖它。
- `signed_in_scope(ctx)`：罐里的会话仍被服务端接受时返回 `session`，401 时返回 `preauth`，其他错误照旧抛出。
- 识别接收器（`recovery_receiver.py`）按 `signed_in_scope` 选 CSRF 上下文，登出后浏览器能用预认证令牌登记。
- 管理员入口（`classroom_http.py`）先校验会话；会话不被接受（401）且预认证上下文有待完成 TOTP 时返回 403。已撤销的会话 Cookie 不能把预认证上下文当成管理员会话，有效会话也不会被畸形的预认证 Cookie 拦下。
- `/auth/csrf` 维持“恢复 → 会话 → 预认证”的回落顺序，失效的恢复或会话 Cookie 不被改写。

**前端**

- `AuthWorkbench.loggedOut()` 结束本页会话后调用新的 `AuthClient.settle()`：先读 CSRF 上下文，再读会话。罐里是另一个账号时采用它的会话、丢弃本页的恢复码，并返回 false，调用方不再显示“验证器已启用”之类的提示；同一账号保留恢复码；有未完成的恢复流程时进入对应页面；两次读取之间另一个标签页登录也会被会话读取发现；确认无人登录才回到登录表单；读取失败时进入“服务暂不可用”，可重新连接。

**契约（HTTP 0.5.0 补登）**

- `logout` 的安全方案写成会话或恢复 Cookie 二选一；`logout`、`confirmRecoveryMfa`、`RecoveryCompleted` 和两个 Cookie 方案的说明改为“只设不删”。请求、响应结构和状态码不变。
- `CHANGELOG.md` 记录行为变化、401/403 差异和升级说明；重新生成 `openapi.ts`，更新 PR-11a 契约摘要 `base_sha256`。

## 测试

| 范围 | 内容 |
|---|---|
| 真实 Chromium 双标签页 `test_auth_cookie_order_browser.py` | 服务端扣住整个答复；浏览器用独立请求读到 B 之后才放行。迟到登出、迟到 MFA 确认：答复不写认证 Cookie，罐里仍是 B，两个标签页最后都显示 B；放行前就开始观察页面，恢复码哪怕一闪而过也算失败（只记录布尔值，不截图、不导出码）。正对照：合成的过期答复确实删掉 B，B 的服务端会话仍有效 |
| `test_authentication.py` | 逐个检查结束命令的 `Set-Cookie`；登出、全部退出、改密码、撤销本设备之后另一账号仍为 200；自动恢复确认后 B 仍登录；失效 Cookie 保留且回落到预认证 |
| `test_auth_mail.py` | 密码重置和确认邮箱不写 Cookie，另一账号仍登录 |
| `test_auth_review_fixes.py` | 放弃恢复后两枚失效 Cookie 保留，回落到预认证并能登录 |
| `test_manual_recovery.py` | 真实登出 → 取预认证令牌 → 接收器登记成功；旧会话令牌 403 |
| `test_int5_classroom.py` | 真实登出保留已撤销 Cookie，待 TOTP 时管理员入口 403 |
| `browser_live.mjs` / `test_auth_browser.py` | 退出后 Cookie 仍在但 `/auth/session` 为 401；未收到通知的页面带旧 CSRF 令牌写入得 401（以前 Cookie 被删时是 403），不重放；WSS 撤销关闭不变 |
| `auth-workbench.test.ts` | 迟到答复后采用另一账号，不显示前一账号的恢复码；退出后两次读取之间另一标签页登录被采用；退出后遗留恢复流程进入对应页面；读取失败提供重新连接。四条在修复前的代码上失败 |
| 门禁 | `tools/pr03b/product/test_backend.py` 的 browser 模式和 `tools/pr08b/run_guest.py` 的 frontend 模式都选入顺序测试，PR-08b 要求 JUnit 里有它的用例 |

## 来宾运行

全部在 VMware 来宾里经共享代理运行，产物在 `outputs/pr11b-backend/<编号>/`（不入库）。

| 编号 | 源码 | 结果 |
|---|---|---|
| `ack-task1-1453c5adf8` | `9f32411`，修复前，旧版扣答复工具 | 红：迟到登出后 B 为 401；正对照通过 |
| `ack-task1-0aad8d2f06` | `6922436` 的测试，后端源码与前端回退到 `ac62ea5` | 红（预期）：迟到登出的答复写了认证 Cookie（`writes_auth_cookie` 为真），后端 12 项失败均为新断言 |
| `ack-task1-ec01afa9a2` | `6922436` | 绿：后端 735 通过 0 失败（含两个真实 Chromium 测试、合同测试），前端全量 1038、契约 369、候选组合 572 通过，`complete=true` |
| `ack-r1-1174a25df7` | `6922436`，全部集成测试 | 前端全量 1037 通过、1 失败，后端未运行：INT-4 的“结束会话时通知其他标签页”在登录页出现的瞬间断言通知。通知在已登录效果的清理中发出，`settle()` 改变读取顺序后，慢速来宾里登录页可能先画出来。测试改为等待通知（下一行） |
| `ack-r1-529159a436` | `0a6fdc2`，全部集成测试 | **未完成**：前端全量、契约、候选组合和 backend-admin 组通过，backend-identity 组退出码 1，其余后端组未运行。代理重启后取回证据：唯一失败是 `test_cache_keys` 撤销设备后把旧 Cookie 再写一次，答复不再删 Cookie，于是罐里出现两个同名 Cookie，服务端按重复拒绝（403）。同类三处在 `107ad26` 改为断言 Cookie 仍在 |
| `ack-r1-d9d4e9cc33` | `107ad26`，全部集成测试 | 前端全量 1038、契约 369、候选组合 572；后端 admin 139、identity 190、media 146、asr 147、learning 898、portable 18 全部通过。foundation 77 通过、1 错误：`test_int3_composition` 缺 `INT3_RUNTIME_CONFIG`，它由 `tools/int3/guest.py` 单独驱动，默认目标本就排除它，只有 r1 的通配把它带进来，与本分支无关；pool 组因此未运行。之后的 r1 通配同样排除它 |
| `ack-task1-bb6ecf46c5` | `85db532`（第 2 轮 P1 修复），针对性 | 绿：后端 764 通过 0 失败（含两个真实 Chromium 测试），前端全量 1043、契约 369、候选组合 572，`complete=true` |
| `ack-r1-5bde5c6d66` | `ac7ebc4`（含 `85db532`），全部集成测试，排除 `test_int3_composition` | **绿**：`complete=true`，后端 1899 通过 0 失败（admin 139、identity 190、media 146、asr 147、learning 898、portable 18、foundation 357、pool 4），前端全量 1043、契约 369、候选组合 572 |

`ack-task1-58288302fe`、`ack-task1-45436fee5a`（红）和 `ack-task1-a9d4ac5f9b`、`ack-task1-fc43277031`（绿）是作废的早期包：前两次因工作区 CRLF 使契约摘要不符而停在候选组合；之后红包因前端新测试先失败没跑到后端，第一次绿包暴露了第 0 轮复审指出的问题，已在 `6922436` 修复。

## 未关闭

- **P1（产品决定）迟到的 `checkCodes` 401 仍可显示恢复码**：核对请求在 B 登录前已得到 401、答复到达前 B 没有广播登录时，A 页仍会显示 A 的恢复码。与 Cookie 无关；彻底关闭需要改恢复码的展示方式，交给负责人。
- 本分支叠在远端 `feature/web-int-fix`（`ac62ea5`）上。本地 `feature/web-int-fix` 另有未推送的 `cbe1b0a`、`17f905a`，与本分支同改 `CHANGELOG.md` 和 `AuthWorkbench.tsx`，合并时需要变基。

## Astra 代码复审

| 轮次 | 目录 | 结果 |
|---|---|---|
| 0 | `outputs/astra-review/20261209T120013Z-base-ac62ea5-r0-iPXVo6`，基线 `ac62ea5`，HEAD `fef5aa4` | 退出码 0；gpt-6.2-astra / ultra / 只读，门禁全部通过；P1 ×1、P2 ×6、P3 ×2 |
| 1 | `outputs/astra-review/20261209T171448Z-base-ac62ea5-r1-oDa40s`，HEAD `107ad26` | 退出码 0，门禁全部通过；P2 ×4、P3 ×1。（第一次尝试时模型目录暂时缺少 gpt-6.2-astra，预检失败，后来恢复） |
| 2 | `outputs/astra-review/20261209T173252Z-base-ac62ea5-r2-JPK37G`，HEAD `2f17d50` | 退出码 0，门禁全部通过；**P1 ×1、P2 ×4**。复审轮次已用完。负责人决定只修 P1（`85db532`，未再复审），四个 P2 暂不处理 |

第 0 轮发现均判为成立，全部在 `6922436` 修复：

| 发现 | 依据 | 处理 |
|---|---|---|
| P1 `other_session` 用 `with TestClient` 在同一应用上跑第二个生命周期，退出时关掉工作线程，后续请求 503 | 第一次绿包里 3 个测试 503 | 改为不进入生命周期的独立 Cookie 罐 |
| P2 退出后先读会话再读 CSRF，两次之间另一标签页登录会留下会话作用域的令牌；遗留恢复流程进入登录表单 | `bootstrap()` 只看第一次读取 | 新增 `settle()`：先 CSRF 后会话；恢复流程进入对应页面 |
| P2 退出后读取失败停在没有账号的账号页 | `loggedOut()` 只在有恢复码时切换页面 | 一律进入“服务暂不可用” |
| P2 CHANGELOG 把 401/403 写反；`browser_live.mjs` 仍等 403 | 第一次绿包浏览器门禁超时 | 改正说明，门禁改等 401 |
| P2 撤销设备用例撤的是上一次登录的设备 | 每次登录都新建设备 | 在本次登录后取设备 |
| P2 INT-5 管理员客户端复制 Cookie 时丢了域，重签的预认证 Cookie 与旧值同名并存 | 第一次绿包得到 403 而非 401 | 按原 Cookie（含域和路径）复制 |
| P2 浏览器测试可能漏掉一闪而过的恢复码 | 只在最后采样 | 放行前装观察器 |
| P3 畸形预认证 Cookie 会拦下有效管理员 | 先算预认证摘要 | 先校验会话 |
| P3 显式浏览器门禁没选顺序测试 | 两个运行器只列 `test_auth_browser.py` | 都已选入，PR-08b 要求用例存在 |

第 1 轮发现均判为成立，在 `2f17d50` 修复，前端新测试在修复前失败、修复后通过：

| 发现 | 处理 |
|---|---|
| P2 `settle()` 在会话 401 后恢复第一次读到的 CSRF，可能是另一个刚退出的会话的令牌 | 会话为 401 时重新读取 CSRF |
| P2 邮件链接操作成功后没有核对会话：另一标签页已登录时登录表单不可用 | 操作成功后 `settle()`，有会话就采用 |
| P2 结束会话后读取期间，另一标签页宣布某会话结束，本页仍会采用它并再宣布为在用 | 读取期间临时监听结束通知，读到的会话已被宣布结束就重读 |
| P2 CHANGELOG 没写新服务配旧前端的退化 | 补写：旧页面可能需要刷新；建议先部署前端 |
| P3 同一账号在别处重新登录时仍提示“请重新登录” | `loggedOut()` 返回 none/same/other，只有 none 才提示重新登录 |

第 2 轮发现（已核实）：

| 发现 | 判定 |
|---|---|
| P1 结束会话后读取期间，第三个账号在另一标签页登录并广播，本页仍会采用读到的第二个账号，而浏览器发出的是第三个账号的 Cookie | 成立，**已在 `85db532` 修复**：读取期间收到其他标签页的任何登录或结束通知（本页自己会话的结束除外）都作废这次读取并重读；连续三次仍在变化就进入“服务暂不可用”，不猜测采用。测试 `int4-workspace.test.ts` “does not adopt the account a pending read reports when another tab signed in a third one meanwhile” 修复前失败（显示第二个账号），修复后通过。此修复未经 Astra 复审 |
| P2（未修复）`settle()` 最后一次读 CSRF 时另一标签页刚登录，返回的是 null 但令牌是会话作用域的，登录表单 403 且无法自愈 | 成立，与第 1 轮同类的更窄窗口。需要比较 401 前后的 CSRF 上下文，不一致就再核对会话 |
| P2（未修复）邮件操作后核对失败时静默吞掉错误，可能留下会话作用域令牌的登录表单 | 成立。应切到“服务暂不可用”，重连只重读 |
| P2（未修复）自动恢复后按“上一个登录账号”判断 same，可能给错账号提示更换验证器 | 成立。恢复流程不能用上一个会话的所有者推断目标 |
| P2（未修复）浏览器测试在采用新账号前就读取恢复码观察结果 | 成立，测试问题。应等新账号界面出现后再读累计标记 |

这些都是多个标签页在亚秒级窗口里交替登录、退出时前端如何收敛的问题，不影响本分支的核心修复（服务端不再删掉另一标签页的 Cookie）。“结束会话后核对浏览器会话”这条路径需要一个统一的、可被任意通知打断并重试的核对过程，建议作为后续工作单独设计，而不是继续逐条补丁。
