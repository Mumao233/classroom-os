# 认证 Cookie 只设不删：设计

分支 `feature/web-auth-cookie-scope`，叠在 INT 修复包（#51，`feature/web-int-fix`，`ac62ea5`）上。来源是 #51 复审轮 2 的 P2（迟到的登出答复删掉新会话的 Cookie）和复审轮 3 的 P1（迟到的 MFA 确认答复让恢复码显示出来），见 [INT 修复包实现](../int-fix/IMPLEMENTATION.md#复审轮-3未修复)。本文先经 Astra 设计评审，再实现。

## 问题

同一浏览器的所有标签页共用一个 Cookie 罐。HTTP 的 `Set-Cookie` 过期指令按名称、域、路径匹配，在**答复到达时**生效，不看当初发请求时罐里是哪个值。

顺序如下：

1. 标签页 1 以账号 A 发出一个会结束会话的命令，例如 `POST /auth/mfa/confirm`。服务端提交事务，A 的会话失效，答复带 `__Host-classroom_session` 的过期指令。
2. 答复还在路上时，标签页 2 登录账号 B，浏览器写入 B 的会话 Cookie。
3. A 的答复到达，浏览器执行过期指令，删掉的是 B 的 Cookie。

后果：

- **P1**：标签页 1 拿到 A 的恢复码后先隐藏，再用 `checkCodes`（`web/frontend/src/app/AuthWorkbench.tsx`）核对当前账号。B 的 Cookie 已被删，核对得到 401，页面判断“没人登录”，于是把 A 的恢复码显示出来。B 也被莫名登出。没有收到 B 的登录广播时会走到这一步，例如 B 是从不广播的页面或旧版本页面登录的。
- **P2**：迟到的 `/auth/logout` 答复同样删掉 B 的 Cookie。`AuthClient.logout` 在 JS 侧已忽略被放弃的答复，但浏览器照样执行响应头。

## 现状：哪些答复改动认证 Cookie

后端 `web/backend/classroom_web/application/auth.py` 只通过 `AuthReply` 的字段表达 Cookie 改动，HTTP 层（`entrypoints/http.py` 的 `endpoint.handle`）统一翻译成 `set_cookie` / `delete_cookie`。其他入口不写这三个 Cookie（恢复接收端的 Cookie 是另一个名字，只设不删）。

| 命令 | 路由 | 设置 | 过期 | 过期时会话在服务端的状态 |
|---|---|---|---|---|
| `csrf` | GET `/auth/csrf` | preauth（新建时） | session：会话已失效（401）；recovery：流程已失效（401） | 已失效 |
| `login` / `login_mfa`（TOTP） | POST `/auth/login`、`/auth/login/mfa` | session | — | — |
| `login_mfa`（恢复码） | POST `/auth/login/mfa` | recovery | — | — |
| `logout`（会话） | POST `/auth/logout` | — | session | `revoke_session` 已撤销 |
| `logout`（恢复流程） | POST `/auth/logout` | — | recovery | `protocol_context abandon` 已作废 |
| `logoutAll` | POST `/auth/logout-all` | — | session | 本账号全部会话已撤销 |
| `changePassword` | POST `/auth/password/change` | — | session | `security_epoch` 已递增 |
| `confirmMfa` | POST `/auth/mfa/confirm` | — | session | `security_epoch` 已递增 |
| `disableMfa` | POST `/auth/mfa/disable` | — | session | `security_epoch` 已递增 |
| `revokeDevice`（本设备） | POST `/me/devices/{id}/revoke` | — | session | 该设备的会话已撤销 |
| `email_action reset` | POST `/auth/password/reset` | — | session | **被重置账号**的 `security_epoch` 已递增；罐里的 Cookie 可能属于另一个账号 |
| `email_action confirm_email` | POST `/auth/email/confirm` | — | session | **邮件所属账号**的派生授权已撤销；罐里的 Cookie 可能属于另一个账号 |
| `automatic confirm` | POST `/auth/recovery/confirm` | — | session 和 recovery | 流程已消费，**恢复所属账号**的 `security_epoch` 已递增；罐里的 session 可能属于另一个账号 |

`revokeSession`（撤销别的会话）、`enrollMfa`、`rotateRecoveryCodes`、`requestEmailChange` 不改 Cookie。`login` 得到 `mfa_required` 时不设置 session。preauth Cookie 从来只设不删；后到的设置答复仍会覆盖同名值（见“不在范围内”）。

逐条核对过 `0007_authentication.sql` 的 `apply_account_change`、`revoke_session` 和恢复流程：以**发出请求的凭据**为准，凡是带过期指令的答复，那个凭据在服务端都已经失效。但浏览器删的是**答复到达时**罐里的同名 Cookie，不是发出请求的那个。密码重置、确认邮箱、自动恢复确认三条路由更直接：发请求时罐里的 session 就可能属于另一个仍然有效的账号，它们照样删掉。这本身也是同一类错误。

## 方案对比

### (a) 标签页间串行化改 Cookie 的请求

用 Web Locks（`navigator.locks.request('classroom-auth-cookie', …)`）或 BroadcastChannel 让同一浏览器里会改 Cookie 的请求一个接一个执行：持锁发请求，答复（含响应头）处理完才放锁。

问题：

1. **覆盖面**。要上锁的不只是登录和登出，还有表中所有会过期 Cookie 的请求，包括每次启动都会调用的 `GET /auth/csrf`。漏一个就重新出现同样的竞争。
2. **只约束合作的页面**。已打开的旧版本页面、恢复接收端页面、以后的其他入口都不持锁。升级窗口内问题照旧。
3. **悬挂的请求**。答复迟迟不到时锁一直被占，别的标签页登录要等到浏览器网络超时（分钟级）。客户端超时后中止请求可以放锁，但中止后答复是否还会被浏览器处理，取决于中止发生在响应头之前还是之后，测试和推理都要再多一层。
4. **不改服务端行为**。服务端仍然发出“删掉这个名字”的指令，正确性完全靠所有客户端遵守协议。

### (b) 协议调整

**(b1) 会话专属 Cookie 名**。例如 `__Host-cs-<会话句柄>`，过期指令只针对自己的名字。浏览器会同时带上多个会话 Cookie，服务端需要另一个“当前会话”指针 Cookie 来选择，而指针本身仍然只能被无条件覆盖。账号切换会把仍然有效的旧会话令牌留在罐里，每次请求都带上；`request_context` 的 4096 字节上限和重名 403 也要重写。WS 升级、控制面 `ActorSessionEvidence`、契约的 `sessionCookie` 安全方案和大量测试都绑着固定名字。改动面大，还扩大了令牌暴露。

**(b2) 条件清除**。HTTP 没有“值等于 X 才删除”的指令。服务端只能在请求时看到 Cookie，答复生效时罐里是什么它不知道。另开一个“请求时 Cookie 已失效才清除”的清理接口，它的答复同样会迟到，竞争原样存在。

**(b3) 只设不删（推荐）**。服务端不在任何答复里过期 session 或 recovery Cookie。结束会话或恢复流程只做服务端状态变更（撤销、递增 epoch、作废、消费）。罐里留下的旧 Cookie 失去一切权限，下一次登录写入新值时被覆盖。preauth Cookie 现在就是这样工作的。

## 推荐：(b3)

### 为什么成立

- 竞争的根源是“删除”在答复时生效、又无法绑定到具体会话。去掉删除，竞争在构造上消失，与标签页数量、页面版本、请求快慢都无关。
- 服务端早已不信任 Cookie 本身：每次请求都用摘要查库，检查撤销、`security_epoch`、设备、两个期限。上表已逐条确认，过期指令针对的 Cookie 在服务端都已失效。去掉指令不会让任何失效会话重新可用。
- 剩下的写入只有“登录设置新 Cookie”。迟到的登录答复覆盖另一个标签页更新的登录，属于后登录者生效，前端已有 D1–D5（账号变化检测、作废旧请求、隐藏旧工作区）处理，不在本方案范围内。

### 后端改动

- `AuthReply` 删除 `clear_session`、`clear_recovery` 两个字段，`application/auth.py` 的所有返回去掉这两个参数。`csrf` 遇到失效的 session 或 recovery Cookie 时照旧继续往下选上下文（recovery → session → preauth），只是不再要求清除。
- `entrypoints/http.py` 删除 `delete_cookie` 循环。加一条不变量测试：任何 `/api/web/v1` 答复的 `Set-Cookie` 都不含 `Max-Age=0` 或过去的 `expires`。
- 数据库、迁移、SQL 函数不变。

### 留在罐里的失效 Cookie

| 情况 | 行为 |
|---|---|
| 再次打开页面 | `GET /auth/csrf` 查到 session 失效，落到 preauth，与以前第一次调用的答复相同。以后每次调用都会多一次失效会话的查库，开销与现在一次 `validate_session` 相同 |
| `GET /auth/session`、业务请求 | 401，与清除后无 Cookie 时相同 |
| WS 升级（事件、采集） | 握手被拒，与无 Cookie 时相同：两个入口都在 `accept` 前校验会话 |
| 带着原 CSRF 的写请求 | 无 Cookie 时 CSRF 校验先失败，得 403；保留失效 Cookie 时 CSRF 仍匹配，进入会话校验得 401。前端对两者都回到登录（`checkRejectedContext`），契约里补登这一可观察差异 |
| 登出时同时存在 session 与 recovery Cookie | `logout` 已按 CSRF 作用域区分，不受影响 |
| 登录 | `login` 只看 preauth；成功后用新值覆盖 session Cookie |
| 学生“记住我”的持久 Cookie | 失效的值最长在磁盘上留到原 `Max-Age`（30 天）或下次登录。它只是一个已撤销会话的随机令牌，库里只存摘要；拿到它的人得不到任何权限 |
| 已作废、已消费的 recovery Cookie | `csrf` 查到 401 后按 session、preauth 继续，与现在一致；契约已写明已消费的恢复 Cookie 不是任何凭据 |

这一点是本方案的代价：登出后浏览器不再主动丢弃失效的令牌。安全性依赖服务端撤销，这一点今天就成立（撤销结果不明时答复本来就不带 Cookie）。

### 前端

前端读不到 HttpOnly Cookie，判断一律来自服务端答复，答复内容不变，因此不需要改逻辑：

- 单标签页：结束会话后 `/auth/session` 仍是 401，`checkCodes` 仍显示恢复码；`refreshCsrf` 仍拿到 preauth。
- 两个标签页：A 的迟到答复不再删 B 的 Cookie，`checkCodes` 读到 B，丢弃 A 的恢复码；B 保持登录。

`AuthClient.logout` 里“被放弃时不清空客户端状态”的保护和相关注释保留，并把注释改成说明服务端不再删 Cookie。D4 的回到前台核对、新签发恢复码先隐藏这些既有保护也全部保留：它们处理的是“另一个账号此刻确实在罐里”，与本问题不同。

### 契约（HTTP 0.5.0，未发布，合并前补登）

响应结构、状态码、错误码和生成类型都不变，只改说明文字：

- `logout` 的说明“revoke server session and clear matching cookie attributes”改为：撤销服务端会话（或作废恢复流程），答复不设置也不过期认证 Cookie。
- `confirmRecoveryMfa`（POST `/auth/recovery/confirm`）的说明和 `RecoveryCompleted` 的 “clear restricted cookie / Clear recovery cookie” 改为：流程被消费，restricted Cookie 随之失效，答复不过期它。
- `sessionCookie`、`recoveryCookie` 安全方案补一句：服务端不在答复中过期认证 Cookie；结束会话或流程只在服务端生效，浏览器保留的旧值没有任何权限，由下次登录覆盖。
- `CHANGELOG.md` 0.5.0 下补登一条：行为、原因、消费者影响（旧客户端无需改动；依赖“登出后 Cookie 消失”的外部脚本应改为以 401 判断）。
- 若 `CONTRACT-CANDIDATE` 或生成类型包含这些说明文字，按惯例一并重新生成。

### 升级与回退

- 先部署后端即可修复，前端无需同时发布。已打开的旧页面只看答复，不受影响。
- 回退后端会恢复删除指令和原有竞争，不会产生不兼容的数据。

## 测试计划

全部合成数据，后端与浏览器只在 VMware 来宾运行。

1. **后端集成**（真实 PostgreSQL）：把 `test_authentication.py`、`test_auth_review_fixes.py` 中“答复后 Cookie 消失”的断言改为“Cookie 仍在、带着它请求 `/auth/session` 得到 401、`/auth/csrf` 落到 preauth”。新增不变量测试：遍历表中每个会结束会话或流程的命令，答复里没有任何过期 `Set-Cookie`。`email_action reset` 加一条：罐里另一个账号的会话在重置后仍然有效。
2. **真实 Chromium 双标签页**（新测试，沿用 `test_auth_browser.py` 的 uvicorn TLS + Playwright 结构，`PR03B_REAL_BROWSER=1` 收集）：
   - 测试自带的 ASGI 包装层**只在服务端**扣住指定路径的答复（应用已生成答复、事务已提交），直到另一路径的 200 答复发出后才放行。浏览器端不拦截、不改写任何请求或答复。
   - **正对照**：包装层额外提供一个测试专用路径，答复带 session Cookie 的过期指令，用同样方式扣住。放行后 B 的会话必须失效。这证明扣住的答复确实会把迟到的 `Set-Cookie` 交给浏览器执行，后面两条用例的通过不是因为扣住机制丢了响应头。
   - **迟到的登出**：标签页 1 以 A 登录，点“退出当前会话”，答复被扣住；标签页 2 打开应用，通过界面登录 B；放行。断言标签页 2 仍是 B（`/auth/session` 为 B，界面不回到登录页）。
   - **迟到的 MFA 确认**：标签页 1 以 A 登录，在账号页启用验证器，用 otpauth 地址算出 TOTP 后确认，答复被扣住；标签页 2 用页面内 `fetch` 登录 B（不经应用、不发登录广播，对应复审描述的路径）；放行。断言标签页 1 不显示恢复码，标签页 2 的会话仍是 B。
   - 在修复前的提交上运行同一测试，迟到的登出和 MFA 确认两条应失败、正对照应通过；在修复后全部通过。两次结果都记录。
3. 前端单测、tsc、ESLint 照常；PR-08b 浏览器门禁和来宾 r1 全量回归。

## 不在范围内

- 迟到的登录答复覆盖另一个标签页更新的登录（后登录者生效，前端 D1–D5 已处理）。
- 有效但被放弃的 recovery Cookie 与新登录并存时，`/auth/csrf` 优先回答恢复作用域。现状如此，与本问题无关。
- #51 的其他未修发现。

## 请 Astra 评审

1. (b3) 是否成立：有没有哪条路径依赖“答复后 Cookie 消失”才安全或才正确，包括上表以外的入口。
2. 保留失效的持久 Cookie 是否可以接受；若不可以，有没有不会重新引入答复时删除竞争的替代做法。
3. 契约补登的范围是否足够，0.5.0 内补登是否合适。
4. 双标签页测试的扣住方式能否证明结论，正对照是否充分。

## Astra 设计评审结论（2026-12-09，gpt-6.2-astra / ultra，只读）

结论：**修改后批准**。原文见 `outputs/auth-cookie/astra-design-r0/review.md`（不入库）。评审基于 `21508f5`，未运行测试。评审进行中本分支多了一个测试提交 `9f32411`，所以包装脚本的工作区比对报告“有变化”，变化来自本分支，Codex 运行在只读沙箱中。

四个问题的回答：(b3) 能修复迟到删除，但不能只删 `clear_*`，有几处入口按“Cookie 是否存在”选分支；可以保留已撤销的持久 Cookie；可以在 0.5.0 内补登，范围要扩大；服务端扣住答复可行，放行条件和正对照要加强。

| 发现 | 判定 | 处理 |
|---|---|---|
| P1 登出后人工恢复接收页无法登记：`recovery_receiver.py` 只要有 session Cookie 就用 session 作用域校验 CSRF | 成立 | 先校验 session：有效才用 session 作用域；401 时退回 preauth；其他错误照旧抛出。补“真实登出 → 取 preauth → 登记成功”的测试 |
| P1 迟到的 `checkCodes` 401 仍能显示恢复码：核对在服务端得到 401 后，答复到达前 B 无广播登录 | 成立，但与 Cookie 无关 | **不在本分支修复**，列为未关闭的 P1。本分支只保证迟到的答复不再删掉新会话。彻底关闭需要改恢复码的展示方式（401 也保持隐藏，展示前要求签发账号的显式身份确认），属于产品决定，交给负责人 |
| P2 保住 B 的 Cookie 后，A 标签页停在登录表单，表单带着 B 的 session CSRF，登录得 403 | 成立 | `loggedOut()` 改用 `bootstrap()`：服务端说罐里是另一个账号时，丢弃 A 的恢复码、采用该会话；同一账号保留恢复码；确认无人登录才进入登录表单。双标签页测试断言 A 页最终状态 |
| P2 现状表漏了确认邮箱和自动恢复确认 | 成立 | 已改表。后端测试按凭据所属账号断言：重置、确认邮箱、自动恢复确认之后，罐里 B 的会话仍是 200 |
| P2 管理员待 TOTP 时得到 401 而不是 403：`classroom_http.py` 的待 TOTP 分支要求没有 session Cookie | 成立 | 先查待 TOTP；有待 TOTP 时再校验 session，无效（401）才返回 403。补保留已撤销 Cookie 的测试 |
| P2 契约和现有浏览器门禁依赖旧行为 | 成立 | `logout` 声明 session 或 recovery 两种认证；补登 401/403 差异；重新生成 `openapi.ts` 和 PR-11a 的契约摘要。`browser_live.mjs` 改为断言旧 Cookie 失效，保留 403 敏感写不重放、WSS 因撤销关闭的覆盖 |
| P2 浏览器验收可能假通过 | 成立 | 放行改为显式控制：浏览器用独立请求读到 B 之后才放行 A，每个用例各自建立“读到 B → 放行 A → 页面核对完成”的顺序。MFA 用例等核对答复和暂藏状态消失后再断言。正对照另查 B 的服务端会话仍有效。不截取可能含恢复码的页面。后端不变量逐个检查 `Set-Cookie`：结束命令不得写 session 或 recovery，同名空值覆盖也算失败 |

另：“WS 升级返回 401”改为“握手被拒”，已改。
