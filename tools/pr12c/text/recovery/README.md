# PR-12c 文字内测备份与隔离恢复

负责人为林珈诚。此工具仅适用于[文字内测专库](../../../../docs/web-alpha/pr12c/TEXT-BETA.md)。禁止在已有实例上试恢复。独立开发费用账本另行保管，不能从本备份推定其余额。实测结果须另附候选、环境、时间、摘要、回执和 RPO、RTO 记录。

## 备份和保留

1. 在宿主受保护的凭据环境单独生成 RSA 4096 位密钥，指数为 65537。私钥及其合规恢复副本始终留在宿主的受控边界，使用独立备份密钥，与账号交付密钥分开。只将公钥的 DER SubjectPublicKeyInfo 原件和独立核对的小写 SHA-256 写为服务器 `/etc/classroom-text/backup.der`、`/etc/classroom-text/backup.sha256`，root 独占 0600。
2. 核对该集群只有课堂专库、postgres 和模板库。确认已在宿主独立登记新库的零代删除见证，数据库已有同一见证。核实 11 个应用账号、受控迁移、限制写入的数据库约束、独立角色和日志脱敏。首次备份可以在 HTTP 准入仍关闭时执行。备份脚本不登记见证、不改变准入、不启动 PostgreSQL。
3. 以 root 安装 [service](classroom-backup.service) 及 [timer](classroom-backup.timer)，核对名称未被占用、无未授权覆盖配置。检查 [backup.py](backup.py) 的目录、版本、权限和资源限制与目标一致。单元通过固定 Unix 套接字和 peer 映射连接 `classroom_operator`，使用与发布工具相同的维护锁。专用服务目录为 `/var/lib/classroom-backup`，root 独占 0700。PG17 同一 bin 目录须有 `pg_dump` 和 `pg_dumpall`，对应动态库完整。内存上限 144 MiB，CPU 上限单核的 30%，限时 300 秒。
4. 首次使用 `systemctl start classroom-backup.service`。检查服务的结果和退出状态。新建的 `text-<UTC>-<随机数>.ctb` 与同名 `.json` 必须同时存在。比对文件名、字节数、公钥摘要、密文 SHA-256 和 UTC 起止时间。用受信渠道将该回执和摘要独立固定到宿主，再通过 Workbench 转移密文。用宿主原始公钥与私钥验证完整性，记录实际核验时间和受控位置。持有公钥即可制作密文，不能仅信任与密文同处的散列值。
5. 核实首次归档和恢复演练后，使用 `systemctl enable --now classroom-backup.timer` 开启每天北京时间 03:15 起、随机延迟最多 10 分钟的备份。关机错过时由 systemd 补触发，若 PostgreSQL 未运行则失败并保持停机。逐日核对单元运行、异故障域复制和校验结果。仅服务器上有密文时，异故障域备份项仍待完成。按最后一次已验证且独立留存的快照计算恢复点，调度间隔不代表可达 RPO。
6. 单份上限 256 MiB，服务目录总量上限 1 GiB，起止检查预留 4 GiB 空盘，预留与单次额度按开工时可用空间取小值。每周复核空间和已归档批次。禁止自动覆盖、轮换删除或清空旧备份。满额、磁盘不足、依赖缺失或校验失败均中止，保留失败现场，不纳入可用备份，并由值守人员处理。到期处置按 [TBD-05](../../../../docs/web-alpha/DECISIONS.md) 的保留期和对应授权办理，复核独立副本、恢复可用性和最新删除撤权记录后才能清理，不得无限延长保留。

## 密文和宿主核验

[archive.py](archive.py) 用随机 AES-256-GCM 密钥加密整份流，认证头为 564 字节。按顺序包含 8 字节 `CSTXBKP1`、公钥 DER 的 32 字节 SHA-256、512 字节 RSA-OAEP 包装密钥和 12 字节随机 nonce。OAEP 和 MGF1 使用 SHA-256、空标签。末尾为 16 字节 GCM 标签。

明文只包含以下固定文件，顺序与代码的 `FILES` 一致。每个文件由若干 4 字节无符号大端长度及对应数据组成，每块最多 128 KiB，零长度表示当前文件结束。

| 文件 | 作用 |
|---|---|
| `roles.sql` | PG17 角色、属性及成员关系。禁止导出角色密码。灾后登录须重新配发独立 SCRAM 凭据。 |
| `classroom.dump` | 单个专库的逻辑快照，包含应用数据、权限与约束，排除未记录日志的准入行。 |
| `key-encryption`、`key-commitment`、`key-cursor` | 各 32 字节的受保护原始值。 |
| `passwords`、`passwords-approval`、`period-actor`、`release` | 弱口令表及批准记录、账期维护主体、配对构建和契约摘要。过期或不匹配时不得沿用。 |

服务器通过管道加密 PG 输出，不写明文转储。宿主只需检查时调用 `verify(path, expected_sha256, unwrap, public_der)`，成功返回 `True`。其中 `path` 为 Path，`unwrap` 是调用本机私钥解包 512 字节包装密钥、仅在内存中返回 32 字节值的回调。不得通过命令行、环境、日志或聊天传入密钥。

仅在受控灾难恢复或合成演练时调用 `extract(path, expected_sha256, unwrap, public_der, destination)`。先核验独立摘要、密文结构和认证标签，再创建全新绝对路径的私有目录，复核第二遍并独占写入。事先选择有足够容量的加密卷和受保护的父目录，Windows 须单独检查 DACL。目录已存在、路径含未核实重定向或文件已存在时不得覆盖。完成后应有 `verified.sha256` 且与独立回执一致。缺少完成标志的目录按未完成敏感现场隔离。解密内容只允许进入隔离恢复区，私钥不离开宿主。

## 隔离恢复

1. 在独立恢复环境准备 PostgreSQL 17，同源版本的 ICU、扩展和已核准的程序。离线核对恢复时间点、独立见证、应用签发记录、停用和撤权清单及费用记录。如有非零删除见证、外部撤销未落实、备份来源不明等情形，保持隔离，转入[完整恢复流程](../../../../docs/web-alpha/pr12c/RELEASE.md)。
2. 新建空集群，不得使用或覆盖在用目录、备份原件或旧恢复目录。固定恢复数据目录为 `/var/lib/classroom-restore/data`，Unix 套接字目录为 `/run/classroom-restore`，端口为 55439。独立初始化超级用户为 `classroom_restore`，不设口令，仅允许受控本地 root 经 peer 映射访问 postgres 和恢复库，拒绝其他来源。设置 `listen_addresses = ''`、禁用参数记录和 SQL 正文、`log_min_error_statement = 'panic'`，关闭网络出口、应用、邮件、工作进程和所有自动开闸入口。
3. 核验导出角色白名单、成员关系和还原脚本。以受信恢复身份和 PG17 客户端在受保护目录中执行下列命令。执行前检查目标空集群无同名角色和课堂数据库，禁用终端记录和明文诊断收集。任何错误均停止并保留隔离现场，下一次使用全新隔离目录。不得使用清库、替换、忽略所有者或跳过 ACL 参数。

```sh
set -eu
umask 077
psql -X -w -h /run/classroom-restore -p 55439 -U classroom_restore -d postgres \
  -v ON_ERROR_STOP=1 -f roles.sql
pg_restore -w -h /run/classroom-restore -p 55439 -U classroom_restore \
  --exit-on-error --create -d postgres classroom.dump
/opt/classroom-text/venv/bin/python -I -B /opt/classroom-text/current/tools/pr12c/text/recovery/check_restore.py
```

4. [check_restore.py](check_restore.py) 仅连接上述断网恢复目标，要求初始准入关闭。调用既有 `classroom_web_restore_seal()` 提升身份版本、撤销旧会话和再认证证明，再撤销剩余挑战和设备，暂停全部应用账号。核验强制行级隔离、外键、笔记归属及禁止媒体、任务和计费的约束。成功只表示隔离库已经封闭，HTTP 仍不可使用。
5. 逐项核验当前账号授权与禁用、改密、管理员验证器、最新撤权和备份后的内容版本。备份本身不能证明快照后无人改密。对证据不足的账号保持停用。独立核对后方可逐个重设或恢复所需身份、重新签发数据库口令、审查角色、验证认证密钥、配套应用及账期。核验恢复演练的实际数据、跨账号拒绝、失效会话、停服时长、可接受的数据损失和回退方案。后续切换和受控准入单独办理。此工具不自动恢复任何权限，不把恢复库接到原站点。

## VMware 验证

在现有受控 PG17 合成来宾运行 [test_text_recovery.py](../../../../web/backend/tests/integration/test_text_recovery.py)。测试对真实合成库执行角色导出、加密备份、篡改拒绝、独占解包和独立新库还原。测试库在同一临时集群复用合成角色，仅在隔离副本重新允许两名虚构用户做行级隔离核验，始终不开放该库 HTTP。该回归不证明正式 Linux 环境、异故障域保管或全新集群角色重建已通过。
