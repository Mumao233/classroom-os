# INT-7 设计：离线与账户注销

依据：[TBD-03 签署与 R3 批准](../coordination/TBD-03-SIGNOFF-20261209.md)（含 2026-12-10 补充），[集成缺口清单](../coordination/INTEGRATION-GAP-20261202.md) 第 2.3 节、D2、D3。起点 `main` `8a07502`。全程只用合成数据，不调用真实服务商，不用真实麦克风，不部署。INT-7 的能力在生产配置中默认关闭，只在 VMware 合成环境显式开启。

## 范围与分段

INT-7 分两段交付，每段一个 Draft PR，前一段合并后再做后一段。

| 段 | 内容 |
|---|---|
| **7a** | 后端：可信设备、解锁窗口、账户注销路由。前端：信任本设备、按用途解锁与到期、正式工作区接入同步、注销页面 |
| **7b** | 未信任设备录音恢复（7 天）、共享设备退出盘点、重置或撤销后的历史 key 恢复通道、封装 key 留存 180 天与提醒、旧 DEK/KEK 退休 |

7b 依赖 7a 的信任和解锁路径，而且历史 key 恢复需要新的同账号恢复通道（每次完整登录都会生成新的设备 ID，现有 `PgCacheKeyRepository.historical` 只查当前设备），工作量和风险都更大，所以分开。

## 7a 后端

**迁移 `0025_int7_offline`（`.py` + `.sql`，父修订 `0024_deletion_followups`）**

- 去掉 `devices_trusted_check`。新设备仍默认 `trusted=false`。
- 收窄 `classroom_web_session_writer` 对 `devices` 的整表 INSERT/UPDATE，改由新函数 `identity_api.trust_current_device(jsonb)` 设置信任：固定 `search_path`，锁内复验并单次消费再认证证明。普通角色直接写 `trusted=true` 必须失败。
- `identity_control.cache_policy.unlock_window_seconds` 设为 1800（30 分钟）。解锁租约按用途独立计时，不再被证明的 `expires_at` 截短，仍受会话截止约束。`reauth_window_seconds` 按 TBD-08 只约束证明的新鲜度。
- 0025 只能向前修复，`downgrade` 报错，与 0024 一致。

**可信设备**

- `AuthService.reauthenticate` 在信任能力挂载时开放 `trustDevice`：当前密码，加适用的 TOTP；证明绑定 owner、session、当前设备、security epoch、幂等键和完整的 `TrustDeviceRequest`。
- `POST /me/devices/trust` 校验 CSRF，调用 `trust_current_device`，返回 `201 TrustedDevice`。信任设备和同意某次录音是两个独立操作。
- 撤销设备时取消信任、推进 `key_epoch`，并撤销该设备的会话和解锁授权。

**账户注销（R3）**

- `GET /me/deletion-preview`：owner 取自会话。扩展 `PgDeletionRepository.impact`，计算全账户范围，包括课堂外的媒体。复用 `DeletionService.preview`、`_signature`、`_confirm`，确认令牌绑定会话、范围、版本和期限。
- `POST /me/delete`：严格的 `DeletionSubmit`，加 CSRF、`X-Reauth-Token` 和幂等键。`deleteAccount` 证明要求当前密码加适用的 TOTP，单次使用，最长 120 秒。锁内复验期限、账户、会话、设备、epoch 和请求体；范围变化必须重新预览。
- 内部的 `erase_account` 接入受认证的事务，先写日志：删除日志明确不可用时返回 503，回滚，不做本地封存，账户可以重试。日志写入后崩溃，由 `reconcile` 按同一 intent 补做。成功时写墓碑和回执，撤销设备和会话，封存账户，返回 `202 Deletion`。
- 两条路由和 `deleteAccount` 证明签发由同一个开关控制，默认关闭。

**测试**

- `test_cache_keys.py`、`test_trusted_cache_browser.py`、`test_pr08b_browser.py` 不再删除 0013 约束或直接写 `trusted=true`，改为真实登录、再认证、信任。相应地移除 `tools/pr05a`、`tools/pr08a`、`tools/pr08b` 浏览器脚本中等待宿主改库的握手。
- `test_trusted_device_guard.py` 保留历史升级断言，并新增：0024→0025 升级、升级后不会自动信任、角色直写被拒、默认关闭。
- 新增 `test_int7_trust.py` 和 `test_int7_account_deletion.py`，覆盖：
  - 证明串用、锁等待期间过期、并发双重消费；
  - 撤销后解锁失败；
  - 删除日志不可用；
  - 日志写入后崩溃再补做；
  - 迟到的注销答复。

## 7a 前端

1. **信任与解锁。**
   - `AuthWorkbench` 的设备列表增加“信任本设备”，目标取当前 `session.device_id`。
   - `TrustedCache` 现在由最早到期的那把 key 一次锁住全部用途。改为学习、草稿、录音分别计时，到期前提示，读写前后校验期限。到期只撤下该用途的明文并停止编辑，IndexedDB 中的唯一稿保留。
   - 重新打开页面时默认锁定。
2. **正式同步。**
   - `Workspace` 按会话创建一个 `createOfflineSync()` 实例：阅读器接学习缓存，编辑器接操作队列，并挂上 `ConflictPanel`。
   - 重新联网时先核对身份、权限和墓碑，再拉取变更、提交队列。
3. **注销页面。**
   - 依次展示预览、再认证、最终确认和受理状态。
   - 遇到 503 时保留会话，供用户重试。
   - 受理后显示“注销已受理，账户访问已关闭”。

**浏览器验证**：真实 Chromium 从正式页面验证：

- 三种用途错开到期；
- 关闭后重开；
- 换账号；
- 两台合成设备之间的冲突；
- 丢失响应后用原 `op_id` 重试；
- 删除优先；
- 注销的完整流程。

## 7b 要点（7a 合并后细化）

- 未信任设备录音：本次录音单独授权，密文恢复期 7 天，每次解密最长 30 分钟，到期前提示上传或导出，服务端确认持久保存后清除本地块。录音 consent、key 和块都绑定 `capture_epoch_id`。
- 共享设备退出：在 `AuthClient.logout()` 之前盘点未同步内容，提供同步、导出、明确放弃或取消；处理失败时保留原稿。
- 重置或撤销后的恢复：事件之后的新完整登录，加近期再认证，加对恢复历史 key 的明确确认；绑定源设备、目标设备和历史 `key_id`。旧 key 只用来读旧稿，重新加密或同步后登记。
- 封装 key 留存：按 key 版本登记唯一稿依赖和处理回执。第 180 天自动销毁封装 key。提醒时点为下次登录、之后每 30 天、到期前 7 天和 1 天。
- 旧 DEK 在清单确认没有依赖后退休；旧 KEK 在全部封装重包并核对后退休。

## 关闭 TBD-03 前还需要

- 7a 和 7b 都合并；
- Chrome、Edge 当前稳定版上的实测证据；
- 独立安全复审，确认没有未关闭的 P0/P1。

## 分工

后端代码由 Codex 编写，我审核。前端、测试脚本和文档由我完成。每段都要完成访客机完整 r1、PR-08b 浏览器门禁和 Astra 复审后才开 Draft PR，最多两轮修复加复审。
