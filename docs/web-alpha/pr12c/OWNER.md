# PR-12c 首位管理员和本人查看范围

负责人为林珈诚。本页只适用于单独的正式新库。操作前须满足[发布门禁](RELEASE.md)和[部署条件](../../../tools/pr12c/owner/README.md)。不把管理员凭据交给开发代理或普通应用。本人访问权、团队邀请和付费能力分别管理。

## 独立新库

只在经核验的隔离 PostgreSQL 17 集群使用。核对 UTF-8、pg_trgm、集群全局角色、本机连接限制、备份和日志。应用及运维数据库登录仅能经受控本机通道用独立 SCRAM 凭据连接专库。防止连接其他数据库，核实 PUBLIC 的默认权限、HBA 顺序和实际拒绝结果。

按 [0006 的已验证范围](../../../web/backend/README.md#0006-migration-support-boundary)使用受信迁移身份。单独交付已签的迁移目录和两份计费 SQL，不假设它们已装在后端 wheel。给 [Alembic](../../../web/backend/migrations/env.py) 注入显式受控连接，迁移跨事务持锁，核对实际版本。拒绝非受支持的普通迁移身份，不改合成环境保护。逐版本提交失败时保持停服，按实际版本前滚修复。

完成以下第 1 步后、执行第 2 步前，在同一维护窗口以单一事务安装 [roles.sql](../../../tools/pr12c/owner/roles.sql)。仅适用于尚未创建用户的全新本人环境。脚本新建六个 NOLOGIN 数据库角色，不设置口令。核准后再通过私有通道逐一配置凭据并授权登录。不能在旧库或其他工作进程共用的库执行。服务器进程只取得 runtime、session、verifier、deletion 四个登录。独立的 period 只负责开期，checkpoint 单独登记见证。此库撤回 deletion_worker 的见证写权，保护新见证免受旧配置覆盖。以后升级或转为内测前，须重新验证见证登记、恢复、清理和所有调用方。

## 首次绑定

1. 核验已签版本、独立备份和撤销流程、本人身份、邮箱所有权、预定管理员 UUIDv4 和受控运维入口。保持 API 和 worker 停止。使用 PostgreSQL 17 专库、独立的迁移身份和迁移锁，核实唯一头 `0029_admin_seat`。先关闭 identity_capacity 中注册许可，核实计费的七项开关全关，安装匹配的[计费 SQL](../pr11a/README.md)。全程禁用参数、正文及终端录制，预先核对数据库、代理、驱动和审计服务实际日志。
2. 仅在用户表为空、累计激活为零的 10 人档，用受信迁移身份在单个事务安装 [bootstrap.sql](../../../tools/pr12c/owner/bootstrap.sql)。通过受控绑定参数向 `identity_control.owner_bootstrap_authorization` 写入唯一一行，使用核准的 user_id、规范化邮箱 UTF-8 的 SHA-256 原始 32 字节 email_sha256、按数据库时间起算不超过 15 分钟的 expires_at。规范化保留邮箱本地部分大小写，仅转换域名。授权记录不能替代实际的邮箱核实。
3. 只在该时间窗内临时允许受限数据库角色 `classroom_alpha_bootstrap` 登录，用独立、随机、限时的本机凭据。由专库管理员在撤销 PUBLIC 连接权的专库上单独授予此角色 CONNECT，核对 HBA 仅放行该库的本机 SCRAM。写入函数的所有者保持 NOLOGIN。受限身份只能调用初始化函数。临时数据库登录与应用管理员不同。停发或不确定时先停此登录并确认相关连接已关闭。
4. 本人在无录制、无回显的私有 Linux 终端内通过独立的 `classroom-os-owner-bootstrap.service` 启动一次性非 root 运维进程。HTTP 和 socket 保持停止。初始化身份使用独立 UID，仅在本单元通过 `SupplementaryGroups=classroom-os-owner` 取得路径穿越和读取口令表的权限，不加入代理组，不给 sudo，不自动重启。专用交互终端连接标准输入输出，禁止转录、调试和内存转储。由 systemd 为该进程挂载四个凭据 deployment、db-bootstrap、key-encryption、key-commitment。使用与 HTTP 服务相同的受核配置、密钥和只读口令表，db-bootstrap 只供这次初始化。禁止用命令参数、普通环境变量、历史或共享剪贴板传递秘密。不能在可回放会话的远程命令工具中输入秘密。
5. 本人通过离线密码管理器生成独立的 160 位随机验证器密钥，以 32 个大写 Base32 字符导入验证器并安全保管。用下方[一次性终端](#一次性终端)启动，按本地提示核对邮箱、设置独立强口令、输入验证器密钥和当前 TOTP。工具要求批准的弱口令表且验证当前验证码，事务内同时建立管理员、已确认 MFA、初始化审计和授权消耗记录。初始化不签发会话。
6. 无论成功还是失败均关闭临时数据库登录，撤销临时 CONNECT，核对活动连接、授权消耗和审计，安全销毁临时登录凭据。提交结果不明时不得自动重试、补造审计或新建第二个管理员。仅对已核实的成功结果，在完成第 7、8 步和接入核准后，用新的 TOTP 从本人设备完成独立登录。另核 MFA 恢复、撤权、管理员运维身份绑定和 D0，初始化不签署这些项目。
7. 用独立的 period 运维身份调用 `billing_api.maintain_period(uuid)`，绑定已核准的管理员 UUID，核对北京时间当月、10 人档、审计和全部关闭的开关。按北京时间每月更替安排独立续期、重试核验及失败告警。此操作只开账期，不调用供应商。HTTP 无权开户或续期。缺当期账本时不接入，先核实账本再恢复。
8. 先由恢复运维核对异故障域保管的删除账本见证与实际账本，受控登记 `public.classroom_web_state_ledger_witness(bigint,text)`，同时关闭准入。仅真正空的新账本允许零代和 64 个零。核对 PG、外部见证、发布配置和账本头一致，启动进程不写入见证。缺失、冲突或对账期间变化时停止，按恢复流程处理，不能把旧配置回写。

## 一次性终端

以下是第 5 步的 systemd 259 临时单元模板。先在隔离 Linux 环境用合成材料验证终端、取消、超时、凭据挂载及日志保密。确认目标已核准、具备交互终端的管理权限，且初始化单元名未被占用，无额外 drop-in、启动任务、进程或继承的配置。独立的无登录服务身份和同名主组均为 `classroom-os-owner-bootstrap`。四个输入文件由 root 独占，`db-bootstrap` 仅在授权窗口内存在。不得在提交器、会话录制工具、聊天或无人值守任务中执行。

在同一个维护窗口保持 HTTP、socket 和 worker 无法启动。下例要求已装载的两个课堂单元均处于 inactive。检查失败、终端中断或超时保留关闭状态，立即按第 6 步处置。不能根据临时单元消失推断初始化结果。

```sh
(
  set -eu
  test -t 0 && test -t 1 && test -t 2 || exit 1
  for unit in classroom-os-owner.socket classroom-os-owner.service
  do
    loaded=$(systemctl show --value -p LoadState "$unit")
    state=$(systemctl show --value -p ActiveState "$unit")
    test "$loaded" = loaded && test "$state" = inactive || exit 1
  done
  exec systemd-run --unit=classroom-os-owner-bootstrap.service --service-type=exec \
    --pty --wait --collect --property=Restart=no --property=RuntimeMaxSec=15min \
    --property=User=classroom-os-owner-bootstrap --property=Group=classroom-os-owner-bootstrap \
    --property=SupplementaryGroups=classroom-os-owner --property=UMask=0077 \
    --property=NoNewPrivileges=yes --property=ProtectSystem=strict --property=ProtectHome=yes \
    --property=LimitCORE=0 --property=CoredumpFilter=0x0 --property=MemoryMax=448M \
    --property=MemorySwapMax=0 --property=CPUQuota=80% --property=TasksMax=64 \
    --property=IPAddressDeny=any --property=IPAddressAllow=127.0.0.1/32 \
    --property=BindReadOnlyPaths=/etc/classroom-os/owner/password-list \
    --property=LoadCredential=deployment:/etc/classroom-os/owner/deployment \
    --property=LoadCredential=db-bootstrap:/etc/classroom-os/owner/db-bootstrap \
    --property=LoadCredential=key-encryption:/etc/classroom-os/owner/key-encryption \
    --property=LoadCredential=key-commitment:/etc/classroom-os/owner/key-commitment \
    /opt/classroom-os/current/venv/bin/python -I -B -m classroom_web.entrypoints.owner_bootstrap
)
```

启动前独立验证主机的出口限制和崩溃收集策略。仅允许访问专用本机数据库，不能仅依赖 systemd 的地址过滤或核心文件限制。不要装成可开机启动的服务，不提供 HTTP 所用的其他密钥和存储凭据。临时单元的 15 分钟运行上限不会延长数据库授权窗口。

## 学生名额

计费 SQL 版本为 `classroom-admin-0.4.0-sql-6`。10 人档另容纳一名符合条件的管理员。新注册激活与账号恢复串行核对同一名额，保持累计激活高水位。30 人档原规则不变。既有库无需也不能用首管理员工具补登。已有计费库要先验证增量升级和回切，不得重装库或清除历史账本。

本人查看入口只显示本人学习列表和退出功能。禁止邀请、注册、写课程、麦克风、费用开关或供应商提交。学生内测开放前须确认独立审核、正式邮箱验证、真实设备采集与服务能力。获准后沿用原有邮箱绑定、一次性邀请和密码自设路径，逐人私下交付。不批量外发邀请，不共享默认密码，不用 RAM 或系统账号替代应用用户。
