# INT-7a 后端实施记录

本次只实现 7a。两个能力分别由 `create_app(trust_device=True)` 和 `create_app(account_deletion=True, deletion=...)` 挂载，默认均关闭；已有删除路由的挂载不意味着用户可以注销账户。登录不会自动信任设备。信任设备不是录音同意。

| 位置 | 改动 |
| --- | --- |
| `web/backend/migrations/versions/0025_int7_offline.{py,sql}` | 只允许从 0024 向前升级。用列权限代替全表写权限。信任函数以独立无登录角色执行，在锁内核对当前设备、会话、账户、安全代次、幂等键与请求承诺，原子写入信任、消费证明并保存回执。撤销设备清除信任并推进密钥代次。 |
| `web/backend/classroom_web/application/auth.py`、`infrastructure/auth_repository.py`、`entrypoints/http.py` | 按挂载能力开放两种再认证用途；设备信任经 CSRF、再认证和幂等检查后返回 201。迁移不向 PUBLIC 或通用 runtime 开放信任函数；既有独立 session 登录需按更新后的 `SESSION` 清单配置 EXECUTE。 |
| `0025_int7_offline.sql` 缓存策略 | 解锁窗口改为 1800 秒，并未打开缓存策略。签发时仍检查证明期限和新鲜度；签发后只按策略和会话的空闲／绝对截止取最早期限，不因一次性证明到期而提前失效。 |
| `application/deletion.py`、`infrastructure/deletion_repository.py` | 账户范围来自当前会话。预览包含课堂外媒体，确认签名绑定会话和范围指纹。提交在账户锁内复核预览和不超过 120 秒的单次证明，先追加独立删除日志，再于数据库事务内保存回执、墓碑，撤销设备与会话并封存账户。202 表示访问已撤销，不代表物理清理结束。 |

日志明确不可用时返回 503，证明消费与本地变更一并回滚，可用原请求重试。若日志已追加而本地事务未提交，由既有 `reconcile` 核对同一 intent 并补做。不变更未知扣费的处理规则。

## 验证与交接

- `web/backend/tests/integration/test_int7_trust.py`：错误绑定、锁等待期间过期、并发消费与幂等回执、30 分钟租约、设备撤销后拒绝解锁。
- `web/backend/tests/integration/test_int7_account_deletion.py`：课堂外媒体计入预览、范围变化、过期或已用证明、日志不可用后原请求重试、追加后故障与恢复、旧会话失效。
- `test_trusted_device_guard.py`、`test_capture_migration.py` 和迁移链断言区分历史约束与新版本。`test_cache_keys.py` 提供登录后再认证、再调用信任端点的夹具；两个浏览器测试入口不再替浏览器直接写信任标记。
- 本机运行 `python -m compileall -q web/backend/classroom_web web/backend/migrations web/backend/tests`，以及 `pytest -q web/backend/tests/unit/test_deletion_values.py web/backend/tests/unit/test_measured_reauth.py`：编译成功，10 项纯测试通过。
- 尚未运行 PostgreSQL 迁移或集成测试，亦未运行对象存储、浏览器或远端 CI。VMware 应先验证 0024→0025 的角色权限、锁等待和日志故障恢复，再跑缓存及删除回归。浏览器脚本由用户另行更新后联测。
- 现有 OpenAPI 已包含三条路由和 DTO；未改契约、示例、生成类型、前端和 `tools/`。未提交、部署或调用真实服务。
