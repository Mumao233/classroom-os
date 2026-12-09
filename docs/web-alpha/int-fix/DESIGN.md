# INT 修复包设计（F、A1/A2）

分支 `feature/web-int-fix`，叠在 INT-6（#50，`c4b9459`）上。负责人林珈诚，2026-12-05 授权。分诊见 `docs/web-alpha/coordination/INT-TRIAGE-20261205.md`（主仓库，未提交）。本文只写需要 Astra 先评审的两项设计；C2、E1、E2、C1、C3、D1 到 D5 是局部修改，不改契约和数据库设计。

## F：同一会话的请求互相阻塞，返回 503

### 现状

- 每个请求的认证步骤调用 `identity_api.validate_session`（`0007_authentication.sql`），单独开一个短事务，`lock_timeout` 为 500 毫秒（`auth_repository.py`）。即使 `touch=false`，它也对 `auth_sessions` 这一行加 `FOR UPDATE`。代码里所有调用都传 `touch=false`。
- 带 `activity=True` 的业务事务调用 `classroom_web_touch_session`（`0008_manual_recovery.sql`）：加 `FOR UPDATE`，每次都更新 `idle_deadline`，锁持有到业务事务提交。不带 activity 的业务事务，以及 ASR、重转写 worker，调用 `classroom_web_session_valid`，加 `FOR SHARE`。
- 结果是，只要有一个业务事务还没提交，同一会话的下一个请求在认证步骤就要等这把锁，超过 500 毫秒即返回 503 `STORAGE_UNAVAILABLE`。INT-6 验收里那 2 次约 530 毫秒的 503 就是这样产生的。

### 方案

新迁移 `0023_session_touch`，只替换这两个函数，不改表：

1. `validate_session`：`touch` 为假时对会话行加 `FOR SHARE`，为真时仍加 `FOR UPDATE`。认证事务很短；`FOR SHARE` 仍能挡住同时进行的撤销（`UPDATE revoked_at`），读到的仍是一致的状态。
2. `classroom_web_touch_session`：先不加锁读一次会话行，只用来决定加哪种锁。如果离上次续期不到 60 秒（`idle_deadline >= now + 空闲时长 - 60 秒`），就加 `FOR SHARE`，只做有效性检查，不更新；否则加 `FOR UPDATE`，检查并续期（与现在相同）。有效性始终按加锁之后读到的行判断。锁的类型在加锁前就已决定，不存在“两个事务都先拿共享锁、再升级”的死锁。0008 里那条注释要防的就是这种情况。

效果：60 秒内，同一会话的业务事务和认证步骤都只加共享锁，彼此不阻塞。每分钟最多有一个业务事务加排他锁；它没提交之前，同时到达的认证步骤仍可能等待。这个残留的窗口小得多，代价是空闲期限的精度降到 60 秒（学生 14 天，管理员 15 分钟）。

请 Astra 评审：

- (a) 这种取舍是否可以接受。另一种做法是把续期移出业务事务，放到认证步骤自己的短事务里用 `SKIP LOCKED` 尽力续期，代价是业务失败的请求也会续期。
- (b) 认证步骤改用 `FOR SHARE` 是否破坏任何身份认证不变量，比如撤销、`logout-all`、`security_epoch` 变更之间的串行关系。

## A1/A2：移出课堂的撤销要传到其他设备，并以服务端接受的名单为准

### 现状

- 课程或学期的删除预览里有 `moved_class_sessions`（INT-2，契约 0.5.0 合并前补登）。这些课堂因为所用教材归属被删除的课程，随删除一起关闭，访问返回 410。
- 同一账号的另一台设备，通过同步变更流发现删除，即 `object_type='deletion'` 的变更。它读取 `GET /deletions/{id}`，只按 `scope_type/scope_id` 清理离线缓存，移出课堂留在缓存里（A1）。
- 发起删除的设备，按自己提交时的预览名单撤销。新幂等键遇到已有删除时，服务端在核对令牌之前就返回已有记录，于是设备可能按一份过期名单撤销（A2）。

### 方案

一处契约增补加一张表，同时解决 A1 和 A2：

1. **契约（0.5.0 合并前补登，与 INT-2 相同做法）：** `Deletion` 增加必填字段 `moved_class_session_ids: uuid[]`，最多 5000 项。课程或学期的级联删除时，它是服务端接受这次删除时一并关闭的移出课堂；其他范围为空数组。字段放在 `Deletion`，所以提交回执（202）、`GET /deletions/{id}` 和列表都带它。
2. **数据库（同一个迁移 `0023`）：** 新表 `deletion_moved_class_sessions(owner_id, request_id, class_session_id)`，主键 `(owner_id, request_id, class_session_id)`，外键指向 `deletion_requests (owner_id, id)`，启用 RLS，权限与 `deletion_requests` 相同。`submit` 在同一个加锁事务里写入：名单来自已核对令牌的 `impact['moved_class_sessions']`。账本重放（`_apply`）时，若课程或学期的请求尚无记录，就按当时的状态补算。所有返回 `deletion_dto` 的地方都读这张表。
3. **前端：**
   - `submitScopeDeletion` 只用回执里的 `moved_class_session_ids` 撤销，不再用提交时的预览名单，这样修复 A2。回执缺这个字段或格式不符时，视为结果不明，名单内的课堂只隐藏。
   - 同步运行时 `reconcileDeletionDetail` 先按范围清理，再对每个 `moved_class_session_ids` 调用 `applyDeletion({object_type:'class_session', ...})` 并移除其投影，这样修复 A1。
   - Mock 后端同步实现。

兼容性：0.5.0 尚未发布，与 INT-2 的 `moved_class_sessions` 一样在合并前补登。旧的 0.5.0 前端看到额外字段会被 `additionalProperties:false` 拒绝，所以仍须先部署新前端，再部署服务。

请 Astra 评审：

- (c) 用必填字段还是可选字段。
- (d) 重放时补算名单是否可能与原始接受时不一致，不一致时应当返回空、返回补算的结果，还是拒绝。
- (e) 回执超过 5000 项时，响应体积和分页是否需要特别处理。

## Astra 设计评审结论（2026-12-05，gpt-6.2-astra / ultra，只读）

原文见 `outputs/int-fix/astra-design.md`。两项都是“修改后批准”。

**F：**
- 节流可以接受，续期仍随业务事务一起提交。不要改用认证事务里的 `SKIP LOCKED`，否则失败的请求也会续期。
- 是否到期按 `updated_at` 判断。不加锁的预读只用来选锁的类型；拿到锁之后，用数据库当前时间重新检查有效性；拿到排他锁后，再判断是否真的需要写。
- 删掉“每分钟最多一个排他锁”的说法：并发请求仍可能同时排队取排他锁。
- 纯校验可以改用 `FOR SHARE`，但单会话登出（`revoke_session`）要改为一开始就对会话行加 `FOR UPDATE`，否则两个并发登出可能都从共享锁升级、互相等待。
- 要用真实 PostgreSQL 覆盖：并发读取、两个并发登出、撤销之后访问被拒。

**A1/A2：**
- `moved_class_session_ids` 用必填字段，空名单返回 `[]`。
- 不能在重放时补算名单。要在第一次加锁、核对令牌之后，把有序、去重的名单写进独立账本，并在本地撤权事务里保存不可变快照，明确区分“已确认为空”和“快照缺失”。账本不可用时，同样先撤权、再保存名单。追认、崩溃恢复、同键重试、新键命中已有删除，一律使用第一次的名单。旧的级联记录如果证明不了名单，就保持撤权，并拒绝给出确认详情或重新开门。
- 移出课堂只关闭访问，不能加入会触发物理清理的 `members`。
- 前端：A2 的成功路径只用不含预览名单的成员和有效回执构造，结果不明时才按预览临时隐藏；A1 要先校验完整详情，批量写入范围和全部课堂的墓碑，全部成功后才解除持久缓存屏障、推进游标。
- 账本单条记录最多约 390 KB，超过现在的 256 KiB 上限，新格式必须能完整写入并读回这个边界。

## 分诊复核

C3（中途中断的音频被记为成功）复核后不成立。窗口记录保存 `submitted_end_sample`；前端的 `createTranscription` 把这个位置当作新的起点，下一个窗口提交剩下的音频。现有测试 `test_switch_blocks_next_frame_but_allows_final_and_usage` 明确要求这一行为。本包不修改。
