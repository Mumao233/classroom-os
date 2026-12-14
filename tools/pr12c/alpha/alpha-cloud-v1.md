# Classroom OS Web Alpha 内测云服务扩展 v1

本次 PR-12c 为邀请制网站增加实时字幕和单次文字问答。接口定义见 [alpha-cloud-v1.openapi.json](alpha-cloud-v1.openapi.json)。扩展具有独立版本，沿用主契约 0.7.0 的同源会话和错误信封。主契约、持久录音、原音恢复与转写来源版本均保持原有语义。

## 有哪些变化

此前的本机录音由当前页面保管。本版保留这条路径，并给每次课堂提供单独开启云端实时字幕的选择。仅在本人确认后发送该次新采集的音频。用户未选择云端字幕时，录音仍留在本机。已录片段不会因随后开启字幕而补发。

问答仅提交本次确认的问题与用户选择的文字，上限分别为 512 和 4000 个 Unicode 码点。北京区模型限定为 `qwen-plus` 和 `qwen-flash`。服务端添加固定的课堂助手指令，关闭思考和联网搜索，不提供工具，回答最多 1024 个 Token。达到输出上限时，答复可能不完整。

## 请求与响应

全部路径均相对于 `/api/web/v1/alpha-cloud`。会话 Cookie、当前标签页的 `X-CSRF-Token` 对读取与写入均必需。写请求还须携带同源 `Origin`、`Sec-Fetch-Site` 和独立的 `Idempotency-Key` UUID。成功返回 HTTP 200，响应禁止缓存。失败沿用 `failure()` 的 `error` 信封和脱敏请求编号。

| 方法及路径 | 约定 |
| --- | --- |
| GET `/status` | 返回字幕和问答各自的配置状态、模型与修订号。`configured` 仅表示已保存凭据，不证明模型可用、额度充足或账单已核对。 |
| POST `/configuration` | 仅管理员可用。每次更改一项，提供当前修订号、管理员当前密码及六位动态验证码。配置写入使用独立的加密封装，明文密钥仅作输入。将 `key` 明确设为 `null` 禁用该项。成功后重新读取状态，配置本身不触发推理。 |
| POST `/open` | 按课堂、当前模型与修订号，传入 `confirmed=true` 和 `consent=alpha-cloud-v1`。注册成功返回 `stream_id`。首次有效音频到达前不连接供应商。 |
| POST `/streams/{stream_id}/frames/{sequence}` | 仅接受 `application/octet-stream`，16 kHz、单声道、16 位有符号小端 PCM。每帧 2 至 32000 字节，长度必须为偶数，通常 100 至 1000 毫秒，末帧可以更短。序号从零开始连续递增，等待前帧回执后再发下一帧。 |
| POST `/streams/{stream_id}/finish` | 请求体为 `{}`。停止送音，等待剩余结果并释放连接。 |
| POST `/streams/{stream_id}/abort` | 请求体为 `{}`。主动中止，成功返回 `accepted=true`。已交给供应商的内容和已发生费用无法撤回。 |
| POST `/ask` | 与 `/open` 使用相同的逐次确认字段，另传 `question` 与 `context`。成功只返回 `answer`。 |

帧与结束回执中的 `partial` 替换当前预览，`finals` 是本次新增的定稿句子，按序追加一次。没有返回新句子时数组为空。结束后丢弃未确认的预览。回执不构成音频持久确认，不产生 `audio.chunk_durable`。需要保留的文字由用户另行保存。

## 生产边界

- 北京区实时模型限定为 `fun-asr-realtime` 或 `fun-asr-realtime-2026-02-28`。网站仅在内存处理传输中的 PCM，不将原音写入数据库、对象存储、日志或备份，不提供 Filetrans 和云端原音回放。百炼会依服务协议处理调用产生的数据，不能承诺供应商零留存。
- 使用者须事先取得发言者同意，了解接收方、发送范围和可能费用。切换模型、修订号冲突、授权失效后须重新核对。应用不得自动开麦、自动重送、自动补偿识别或换用其他模型。管理员自行输入北京区通用 API Key，不迁移本机测试密钥。
- 字幕与问答服务通过专用 Unix 套接字通信。隔离进程只接收 systemd 传入的监听描述符，使用固定北京区 HTTPS 和 WSS 地址，启用 TLS 证书及主机名验证，禁止代理、重定向和重试。服务不连接数据库。单进程同时仅接受一条音频流和一个问答请求。每条音频流最多 120 分钟，15 秒无新音频即停止，网络中断后不自动恢复。
- 已登录的内测账号可逐次发起请求。应用仍须检查课堂访问权、会话、个人额度、月度费用池和未结风险。先提交预留，再向上游发送。标识不得复用。计量以供应商的累计秒数或实际输入输出 Token 为准。证据缺失、覆盖不足、计量回退、超额或响应丢失时，保留未知风险待核。即使错误信封包含 `retryable=true`，也不得自动重发已提交帧或收费请求。
- 旧版回退先停止新请求并处理活动流。保留已经提交的操作编号、配置修订、密钥密文及费用记录。回退不释放待核费用，不重置账期。

## 验证范围

[隔离服务单元用例](../../../web/backend/tests/unit/test_alpha_provider.py) 使用进程内 ASGI、模拟 WebSocket 和模拟 HTTPS 响应，覆盖首帧前不连接、单流互斥、分帧、句末排空、异常断连、超时、禁止重发、密钥格式和计量校验。项目测试在 VMware 运行，结果以对应候选的验收回执为准。模拟结果不能证明真实密钥可用、实际转写质量、真实时长计费或长时稳定性。30 段测评与长时录音专项测试仍待后续安排。

官方资料见[地域与接入域名](https://help.aliyun.com/zh/model-studio/regions)、[实时识别接入](https://help.aliyun.com/zh/model-studio/fun-asr-realtime-websocket-api)、[实时识别服务端事件](https://help.aliyun.com/zh/model-studio/fun-asr-server-events)、[文字问答](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions)、[模型计费](https://help.aliyun.com/zh/model-studio/model-pricing)和[隐私说明](https://help.aliyun.com/zh/model-studio/data-security)。
