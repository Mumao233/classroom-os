# INT-4 生产外壳

分支 `feature/web-int4-shell`，叠在 INT-3 上。负责人林珈诚。目标是登录后能打开的真实应用，页面与开发预览共用一套外壳，并用检查节点 1 在真实后端上验收。

## 行为与实现位置

路径相对 `web/frontend/src/`。

| 位置 | 职责 |
|---|---|
| `app/shell.tsx` | 导航、全部已登录路由、外观和搜索快捷键。生产外壳与 `MockWorkbench` 共用，账号相关的内容都由 `AppData` 传入 |
| `app/Workspace.tsx` | 每个会话一份查询缓存、撤权账本和页面树，换会话即整体重建。旧会话迟到的回答不能进入缓存 |
| `app/AuthWorkbench.tsx` | 登录后交给 `Workspace`。标签页返回、其他标签页登录、写请求被拒时，先核对 Cookie 现在属于哪个会话，再刷新页面 |
| `app/connectivity.ts` | 依据真实请求结果判断在线状态 |
| `app/viewer-classroom.ts` | 采集不可用时的课堂端口：可以准备和阅读，不能开始采集。INT-6 换成真实端口 |

账号与安全页在 `/account/security`，由登录宿主提供。自动解释的偏好开关不展示，接口按 D4 暂缓。

## 检查节点 1

[`tools/int4/acceptance.mjs`](../../../tools/int4/acceptance.mjs) 在 INT-3 启动的完整合成环境上运行：真实 HTTPS、生产构建、PostgreSQL、两套对象服务和 worker，浏览器只信任本次测试证书的公钥。浏览器、登录和判定逻辑在 [`stack.mjs`](../../../tools/int4/stack.mjs)，检查节点 2 也用它。

1. 用邀请注册新账号，从合成邮箱取链接验证邮箱，登录。
2. 建学期、建课程、写大纲和术语、建课堂，刷新课堂地址。
3. 从地址直接打开每个学生页面。任何失败请求、页面异常或错误提示都算不通过。
4. 改昵称，在全新的第二个浏览器里核对同一份数据，再用关键词搜索。第二个浏览器退出后，第一个仍在登录状态。
5. 另一名学生和管理员用同样的地址打开，看不到任何私人内容。管理员经 TOTP 登录后打开四个后台页面。

```powershell
pwsh -NoProfile -File tools/int3/submit.ps1 -AcceptanceScript tools/int4/acceptance.mjs
```

结果写入证据包的 `acceptance.json`，包括走过的步骤和全部问题，路径中的 ID 已替换。失败时另存一张截图，页面上只有合成数据。
