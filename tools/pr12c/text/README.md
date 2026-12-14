# PR-12c 文字内测部署

沿用 [文字内测的授权范围与检查表](../../../docs/web-alpha/pr12c/TEXT-BETA.md)。这些命令只适用于经过验收、复审、合并的对应源码及前端产物。只有在部署主机、域名、备份和授权全部符合时才开放入口。此目录不含凭据、账单、学生资料、录音和授权原件。

## 独立资源

- Web 在广州既有 ECS 上使用单独的 PostgreSQL 17.12、Python 3.12.16 和 `/opt/classroom-text/venv`。保留系统 Python。PGDG 的 InRelease 由 B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8 签名，依次核验索引和 deb 的 SHA-256，再单独解包至 `/opt/classroom-text/pg`，不安装系统级数据库。PG 的 TCP 只监听回环 55437，作业、HTTP、数据库分别限额。PG 日志不收查询或参数。
- `/etc/classroom-text` 由 root 独占写权限。弱口令表只允许 HTTP、初始化服务和 root 读取。来源为 Django 5.2.10 wheel（SHA-256 `cf85067a64250c95d5f9067b056c5eaa80591929f7e16fbcd997746e40d6c45c`）中自带的 common-passwords.txt.gz。以非空原始字节行及其 ASCII title、upper 变体的 SHA-256 去重，按小写十六进制排序，每行以 LF 结束。部署和宿主独立计算 55,554 条，核对 `site_ops.WEAK_DIGEST`。有效期至 2027-03-01 00:00 UTC，须提前复核更换，过期不自动批准。该表不等于完整泄露口令库。
- `/opt/classroom-text/current` 指向 root 拥有且应用用户不可写的新版本。保留 web/backend 的 Python 包和迁移 SQL、tools/pr12c/owner/roles.sql、tools/pr12c/text 的运维代码，根目录提供 openapi.json、release.json 和 site/。后两者取自同一候选的 VMware `text_site_browser.py` 实测产物。以 SHA-256 核对所有资产，禁止把验证环境、模拟运行配置和项目私有目录一起部署。
- [累计开发账本](../../pr12b/ledger/README.md)在专用 VMware 持久目录。它与网站十人月账期分别存储，网站不具备用量发送、模型凭据或账户审批权限。

## 首建与发放

1. 来宾在 PG 17 的现有隔离测试入口执行 `test_beta_accounts.py`、`test_text_beta.py`、`test_text_recovery.py`，另显式执行 `text_site_browser.py` 和 `text_delivery_windows.py`。后两项依赖来宾 Chromium、MS Playwright 及已核验的 PowerShell 7.6.3 便携包。正式构建和 text 构建分目录验收。保留原始失败、截图、JUnit、全量与全栈结果。
2. 在宿主 pwsh 7.4+ 使用 `delivery/Delivery.ps1 -Initialize -Directory <新的绝对路径>`，选择 J 盘 NTFS 私有目录。另生成独立备份收件密钥。私钥由 Windows 当前用户 DPAPI 保护，不进入服务器、仓库或作业。独立保管该用户的恢复能力。只交付两份公钥和备份公钥摘要到服务器，逐项比对。
3. 在全新私有目录、无同名账户、服务或覆盖配置时运行 `sh tools/pr12c/text/install-private.sh`。核对 Nginx 工作进程可使用套接字的 `www-data` 组，其他站点的应用进程不得加入该组。首建前检查 Python 版本、环境、静态文件、端口和目录占用。创建三个无交互登录能力的系统服务身份，学生和管理员仅存在于应用库。安装后用 `systemd-analyze verify` 一并检查服务、套接字和定时器。启动数据库后确认私有监听、角色、当前迁移、费用开关和准入关闭。系统服务密钥由本机生成，不上命令行。失败保留现场，不重复首建。
4. 把 delivery.der、backup.der、backup.sha256 分别置于 `/etc/classroom-text`，root 0600。下述运维动作用 `/opt/classroom-text/venv/bin/python -I -B /opt/classroom-text/current/tools/pr12c/text/site_ops.py` 加单个动作名执行。仅一次 `provision` 建 11 个应用账号。签发结束即撤销独立登录，确认旧连接已退出，核对签发摘要和名额，保存唯一管理员的账期维护标识并核实当月十人账期。若状态不明，按下节处理。用独立的数据库已提交摘要核对密文，保存为宿主私有目录的 package.sha256 和 delivery.enc。运行 `Delivery.ps1 -Verify`，确认 10 名学生和 1 名管理员、初始真人改密数 0。双击 Delivery.cmd 逐个查看，不记录明文，不自动发送。管理员先将独有的 Base32 种子添加到验证器，首次登录与改密用不同时间步的验证码。
5. 在宿主留存当前集群标识、发布提交、空删除账本的初始见证（代次 0、64 个 0）和签发摘要。执行 `genesis` 写入见证并保持关闭。安装 [备份服务](recovery/classroom-backup.service)，生成首份加密包并在宿主核验，确认独立恢复演练、隔离、容量和回退条件。只有完成外部检查后才可执行一次 `admit`。启用独立 PG 服务、账期定时器与备份定时器。准入成功后用 `systemctl start classroom-text.socket classroom-text.service` 启动本次入口，检查同构建及身份隔离。将 PostgreSQL 启动顺序依赖放在 HTTP 服务上，套接字保持默认系统启动顺序，不设置开机自动开放。
6. 分配独立 Nginx 虚拟主机前保持 HTTPS 拒绝握手，仅允许 80 的 ACME 静态验证。确认 AliDNS 无冲突后新增唯一 class A。使用既有 Certbot 以 webroot 模式申请独立证书，禁止自动改写其他站。正式启用 [配置](class.mumao.cc.conf) 前核对 server_name、证书、配置摘要与 `nginx -t`，使用无中断 reload。复查主站和 tree，真实入口只做已授权的必要验证。不得使用真实用户凭据代替本人改密激活或代签。

## 备案与初始密码

文字站的 HTML 内含[备案页脚](../../../web/frontend/src/text/filing.html)。号码、公安备案图标与查询地址沿用 mumao.cc 的公示内容。图片随构建内嵌，用户主动点击时才在新窗口打开官方查询页。变更域名或备案信息时需重新核对。

在本人可信的 Windows 电脑双击已签收目录的 Delivery.cmd，选择对应账号，点「复制初始密码」后切到浏览器粘贴。只复制所选账号的初始密码，验证器设置密钥仍只显示。该操作要求 Windows 排除历史记录和云同步，同机程序或第三方剪贴板工具仍有可能读取内容。查看器会在 30 秒、换号或正常关窗时检查剪贴板所有者和序列号，仅清除本次复制。占用期间延后重试。强制结束程序可能使自动清除失效。

更新已签收的工具只需在验证后替换受限目录内的 Delivery.cs，沿用原启动器和收件材料，再执行 Delivery.ps1 -Verify。不要重新初始化或重新签发。VMware 模拟测试在来宾会话 0 的非交互窗口站检查格式、到期和替换行为，不接触真实账号或用户剪贴板。

## 签发中断

保持 HTTP 和套接字关闭。先查 `classroom-issue.service` 的状态和现有作业，禁止重复 `provision`、重启签发单元、覆盖原包或重建库。执行 `seal` 会单独提交撤销临时登录及 CONNECT 的事务，再等待原连接退出。超时保留原事务现场，待现有作业结束再执行 `seal`，不强制断开。若签发尚未提交、摘要不符或有未知状态，保持关闭，核查授权行和原始密文。

若已提交且尚无人改密，`seal` 可补齐同一批次的收尾。它按库中唯一的在用管理员核对 `period-actor`，缺失则独占创建，已存在须为 root 持有、权限受限且内容一致的常规文件。维护服务在上海时区按月幂等开期。须看到 `period=confirmed stage=10` 并核对进程退出码为零，才可继续首次见证和备份。不能仅凭签发计数认定开期成功。

## 关闭和恢复

出现隔离、保存、证书、费用或资源异常时优先关闭本虚拟主机入口并核对其他站点。保留 PG、凭据、静态产物及密文。不在其他站点回放请求，不回切到旧的合成入口，也不重建账本。PG 重启或还原后准入自动失效。重新准入前执行 `systemctl stop classroom-text.socket classroom-text.service`，确认两者都已停止且套接字路径已消失。核对外部见证、授权、备份与撤权，任何缺口维持关闭。恢复使用独立目标和 `recovery/check_restore.py`，不操作在线库。恢复前所有应用身份暂停，旧会话和认证证明不能沿用，管理员需复核后才可分步恢复。
