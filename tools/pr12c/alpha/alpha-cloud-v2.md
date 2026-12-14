# Classroom OS Web Alpha 内测云服务扩展 v2

PR-12c 在原有实时字幕和单次问答上增加独立的服务配置。管理员可以给两项服务分别填写 API URL、模型名称和 API Key。扩展沿用主契约 0.7.0 的同源会话与错误信封。[v2 接口定义](alpha-cloud-v2.openapi.json)使用原路径，但要求新的逐次授权。保留 [v1 契约](alpha-cloud-v1.md)供旧版本回退时查阅。

## 管理员如何配置

在 `/admin/api` 选择实时转写或 AI 问答。先向服务提供方核实协议、数据处理条款、计价和用量回执，再输入请求地址、模型名称和目标服务的专用密钥。不要在地址或模型名称中夹带凭据。这两项会影响所有内测用户。

| 服务 | 百炼北京区完整 API URL | 原有模型名称 |
| --- | --- | --- |
| 实时转写 | `wss://dashscope.aliyuncs.com/api-ws/v1/inference` | `fun-asr-realtime`、`fun-asr-realtime-2026-02-28` |
| AI 问答 | `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions` | `qwen-plus`、`qwen-flash` |

AI 问答支持 OpenAI Chat Completions。新输入 HTTPS 域名时，页面会补上 `/chat/completions` 并显示实际请求地址。按 [DeepSeek 文档](https://api-docs.deepseek.com/) 填写 `https://api.deepseek.com` 和 `deepseek-flash` 时，保存的地址为 `https://api.deepseek.com/chat/completions`。也支持该域名的 `/v1` 基址，两种基址均可带一个末尾斜杠。请勿使用 Anthropic 接口。已保存的地址不自动变更。

其他路径请填完整地址，例如 `wss://voice.example.org/api-ws/v1/inference` 和 `https://chat.example.org/v1/chat/completions`，对应的示例模型名为 `org/custom-asr:2` 和 `org/assist-v2`。这些示例仅展示格式。服务必须实现下文相应的协议，网站不会识别其他协议或自动切换供应商。

- 地址限 512 个 ASCII 字符，域名用小写，必须有路径。仅允许公网 DNS 名称，拒绝 IP、内网域名后缀、显式端口、用户名、密码、查询、片段和百分号转义。路径区分大小写，不接受空段、单独的 `.` 或 `..`、末尾斜杠。
- 模型名称限 1 至 128 个字符，以英文字母或数字开头，其余还允许 `.`、`_`、`:`、`/`、`-`。
- 密钥可直接粘贴或分段输入。多行粘贴会被拦截，避免浏览器自动拼接。保存时校验完整密钥，限 16 至 512 个字符，只填密钥本身，省略 `Bearer ` 前缀，不加空格。通用格式见接口定义。主机为 `dashscope.aliyuncs.com` 时须使用以 `sk-` 开头的通用密钥，不接受 `sk-sp-`。
- 每次保存都需重新输入完整密钥、管理员当前密码及六位动态验证码。修改地址或模型会清空上述输入和价格确认。“恢复百炼默认值”只编辑地址和模型，仍需重新填写凭据并保存。禁用时保留当前地址和模型，提交 `key=null`，同样需要密码及动态验证码。
- 保存时只做本地校验、身份复核和加密写入。服务端不返回历史密钥，保存不会探测地址或发起推理。“已配置”只表示已保存凭据。能否连接、鉴权及按约定返回结果，需看用户主动使用的实际回执。

## 浏览器接口

全部路径相对于 `/api/web/v1/alpha-cloud`。每次请求均需会话 Cookie 与当前标签页的 `X-CSRF-Token`。写入还须带精确同源 `Origin`、`Sec-Fetch-Site: same-origin` 和本次操作独立的 `Idempotency-Key` UUID。禁止查询参数。POST 仅接受对应的单一内容类型，不接受 `Content-Encoding`。除音频帧外使用 `application/json`，请求体最多 65536 字节。成功返回 HTTP 200，响应禁止缓存。失败沿用 `failure()` 的 `error` 信封和脱敏请求编号。

| 方法及路径 | 约定 |
| --- | --- |
| GET `/status` | 返回 `asr` 与 `ai` 两项，各含 `configured`、`model`、`revision`、`host`、`api_url`。学生可见实际接收主机和模型，`api_url` 为 `null`。仅通过 TOTP 的管理员取得完整地址。 |
| POST `/configuration` | 仅管理员可用。必填 `kind`、`api_url`、`model`、`key`、`revision`、`password`、`mfa_code`、`price_confirmed`。按当前修订号修改单项，成功后该项修订号递增并返回两项最新状态。 |
| POST `/open` | 提交 `class_session_id`、`confirmed=true`、`consent=alpha-cloud-v2`、`host`、`model`、`revision`。登记成功返回 `stream_id`。首次有效音频到达前不连接上游。 |
| POST `/streams/{stream_id}/frames/{sequence}` | 只收 `application/octet-stream`，16 kHz 单声道有符号 PCM16LE 原始字节。每帧 2 至 32000 字节，长度为偶数。序号从零开始连续递增，收到前帧回执再发送下一帧。 |
| POST `/streams/{stream_id}/finish` | 请求体为 `{}`，停止送音，等待剩余结果并释放连接。 |
| POST `/streams/{stream_id}/abort` | 请求体为 `{}`，主动中止，成功返回 `accepted=true`。已送出的内容和已发生的费用无法撤回。 |
| POST `/ask` | 与 `/open` 使用相同的逐次确认字段，另传 `question` 和 `context`，分别最多 512 和 4000 个 Unicode 码点。问题不可全为空白，所选文字可以为空。成功返回 `answer` 和可选的 `reasoning_content`，每项最多 16384 个 Unicode 码点。 |

每次开启字幕或提问前，用户须了解实际接收主机、模型、发送内容及可能产生的费用，并单独确认。录音还须取得发言者授权和浏览器权限。用户端不能传入上游请求地址。服务器按课堂权限、会话、主机、模型及修订号核验，拒绝 v1 授权。即使只改了路径或密钥，旧修订号也不能启动新请求。进行中的流固定使用原配置，后续送帧须再次通过修订号检查。配置冲突时重新读取状态并重新确认，禁止把先前的同意转用到新服务。

仅本机录音时保留本机 WAV。选择实时字幕也只发送本次确认后新采集的音频，不补发已录片段。本站仅在内存中处理传输中的原音，不提供云端原音存储、回放或文件重转写。上游服务的数据留存以其实际协议为准。帧与结束回执中的 `partial` 替换预览，`finals` 是本次新增的定稿句子，按序追加一次。结束时丢弃未定稿的预览。回执不产生 `audio.chunk_durable`，需要保留的文字由用户另行保存。

## 支持的上游协议

- **实时转写**使用兼容百炼 Fun-ASR 的双工 WSS。发送 `run-task`，等待 `task-started` 后按实时节奏传输二进制 PCM。接收 `result-generated` 及对应的句子序号、句末标识和文字。发送 `finish-task` 后等待 `task-finished`。上游须以 `payload.usage.duration` 提供单调不减、覆盖已送音频的累计整数秒数，可在句末报告。单流最长 120 分钟，空闲 15 秒停止。断线后不自动恢复。
- **AI 问答**使用兼容 OpenAI Chat Completions 的 HTTPS POST。发送固定课堂助手指令和本次确认的问题、所选文字，使用 `stream=false`、`max_tokens=1024`。百炼原问答地址额外关闭思考和联网搜索。上游须返回 HTTP 200、无压缩 JSON、单条 `assistant` 文字答复及 `usage.prompt_tokens`、`completion_tokens`、`total_tokens`，总数须等于前两者之和。仅接受结束原因为 `stop` 或 `length` 的回复，不接受工具调用。达到长度上限时答复可能不完整。
- 服务商单独返回的非空 `message.reasoning_content` 作为纯文本显示，默认折叠。只在当前页面保留，展开和收起都不会调用服务商，也不会随下次提问发送。计费仍以完整用量为准。若上游只有思考文本，缺少实际答案，本次调用不能视为成功。
- 两项均使用 Bearer 鉴权。隔离进程通过专用 Unix 套接字接收请求，不连接数据库。实际连接前检查该域名的全部 DNS 结果，任一地址不合规即拒绝。仅连接核准的单个公网 IP 的 443 端口，TLS 证书、SNI 和虚拟主机仍使用原域名。禁用代理、重定向和自动重试。单进程同时最多一条音频流和一个问答请求。

## 费用和不确定结果

启用表中原组合以外的服务或模型时，管理员必须先核实上游按约定上报用量、无额外费用，并提交 `price_confirmed=true`。实时转写单价每秒不超过 ¥0.00033，问答每百万输入 Token 不超过 ¥4.80、每百万输出 Token 不超过 ¥48。自定义问答按该上限计入站内账本，即使模型名称与百炼相同也不自动享受原地址的低价。站内估算不能代替供应商账单。

服务继续核验个人额度、月度总预算、分项费用池和未结风险，先提交预留再发送。实时转写初始预留 120 秒，按累计采样量扩展。问答按单次上限预留。计量缺失、回退、覆盖不足、超额或回执丢失时保留待核风险。即便错误信封中 `retryable=true`，也不得自动重发已提交帧或收费请求。保存未收到回执时先重新读取修订号。

## 升级与回退

在维护锁下先停止新请求，等待活动流和问答结束，再使用 [cloud.sql](cloud.sql)。升级保留 GitHub #69 的原密文和修订号，仅允许旧密文用于其原百炼地址和原模型。v2 新保存的密钥使用 AES-GCM 加密，附加认证数据绑定服务类型、模型、更新后的修订号和完整地址。更改服务不得自动沿用原密钥。

- `upgrade` 为默认模式，供 v2 前后端与隔离进程配套使用。
- 退回 #69 时，用新版脚本的 `legacy` 模式配合旧程序。旧版只能使用原 v1 封装。v2 已改写的服务在旧版显示未配置，禁止调用或覆盖，即使该项填写的是百炼地址也一样。重新使用 `upgrade` 并恢复 v2 程序后可读取保留的 v2 配置。
- `rollback` 撤销网关访问云扩展的权限，适用于整体关闭该扩展。各模式均保留操作编号、修订记录与已记账风险，不重置账期。

## 验证边界

本契约描述实现应遵循的行为。VMware 用例和验收记录须对应具体发布提交。模拟上游可检查格式、授权、密钥隔离、网络限制及计量处理，无法证明真实接口可用、真实账单或转写质量。保存配置不触发联通测试，不代开麦。30 段测评和长时录音专项测试仍待安排。
