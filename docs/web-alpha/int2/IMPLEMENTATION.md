# INT-2 目录与账户

基点 `e37b41e`，分支 `feature/web-int2-catalog`，HTTP 0.5.0。交付 A 组 15 项、从 Filetrans 迁出的 `getClassSession`，以及共用目录投影的既有 `getCourse`。语义依据见[裁决第 2、7 节](../coordination/INT1-CONTRACT-DECISION-20261202.md)。

## INT-3 构造与挂载

```python
from classroom_web.application.catalog import CatalogService

catalog = CatalogService(auth=auth, database=database, deployment_meta=deployment_meta)
app = create_app(auth=auth, contract=contract, origin=origin, deletion=deletion,
                 catalog=catalog, **other_services)
```

`database` 使用注入稳定 `cursor_secret` 的 runtime `Database`。目录与删除服务共用认证和数据库，删除账本通过现有恢复门禁后开放路由。目录本身提供课程、课堂详情；挂载旧 `business=CourseReader(...)` 时只注册一次课程详情。搜索的课程与课堂可读能力跟随已挂载的目录。

`deployment_meta()` 是无参数同步函数。每次 GET Meta 都调用一次，以下字段由接线方从实际部署和开关取得。

| 返回键 | 值 |
|---|---|
| `product_version`、`schema_revision`、`minimum_client_build` | 当前部署版本、实际数据模式版本、首个兼容前端构建标识，均为字符串 |
| `features` | 五个布尔值 `registration`、`asr`、`ai`、`persistent_recovery`、`trusted_cache` |
| `limits` | 三个正整数 `max_upload_bytes`、`max_archive_entries`、`max_audio_chunk_bytes`。可提供正整数 `heartbeat_seconds`，未配置时为 null |

`server_time` 取数据库时钟；`capture_lease_seconds` 取已启用策略的租期。一次查询同时读取 `capture_policy` 及三份匹配原文。原文表为 `public.capture_consent_texts(kind,version,body)`，主键是类别和版本，禁止 UPDATE、DELETE、TRUNCATE。INT-3 用受控配置身份 INSERT 明确标注合成用途的纯文本，再在同一事务设置策略版本。runtime 只有 SELECT。策略关闭、策略缺失或任一类别缺少匹配原文，整体返回 null。读取无授权记录副作用；版本切换后，旧确认仍由既有 acquire 返回 403。

## 实现位置与语义

后端路径以 `web/backend/classroom_web/` 为起点。

| 位置 | 职责 |
|---|---|
| `application/catalog.py`、`catalog_reads.py`、`catalog_writes.py` | Meta、会话本人资料、逐页鉴权、事务写入与幂等重放 |
| `entrypoints/catalog_http.py`、`http.py`、`operations_http.py` | 注册 17 个契约操作，复用 HTTPS、CSRF、参数校验、no-store、错误响应，按实际读服务开放搜索 |
| `infrastructure/catalog_projection.py`、`page_cursor.py` | 同一组可见课堂用于详情、列表、计数和搜索，沿用原有签名游标格式 |
| `application/course_read.py`、`infrastructure/{operations,sync,transcript}_repository.py` | 旧课程读取、同步课程 DTO、搜索、转写采用接入共用投影 |
| `infrastructure/{repositories,database,task_events,task_schema,schema}.py`、`domain/{data,ports}.py` | 不可变材料、目录 CAS、会话内本人资料锁、原操作回执与字段映射 |
| `application/{asr_worker,filetrans,filetrans_worker}.py`、`asr_dashscope/{adapter,wire}.py`、`domain/filetrans.py` | 实时／追赶及 Filetrans 向模拟识别器传递课堂冻结语言 |

- 课程初始材料为 v1。写材料以材料修订 CAS，同时推进课程修订、指针和默认语言。课堂创建在课程锁内分别冻结语言和材料，显式 `auto` 有效。移课保留两者。材料绑定 ID 沿用库内字段；正式课堂 DTO 通过 `language` 展示冻结语言。
- 首次 acquire 对课堂持共享锁至 epoch 提交；PATCH 取得同一行的写锁，检查 CAS，再检查历史。准备态以外首次持久采集、起止时间、流、已有转写、导入包中仅存于归档修订的转写，或冻结重转写计划均可锁定不同语言。锁定返回 `409 CLASS_LANGUAGE_LOCKED`，混合 PATCH 全笔回滚。同语言仍可改标题。
- 课程课次数包括准备中课堂。课堂有 epoch 时取最早的 `wall_started_at`，无 epoch 时取课堂开始时间。课程最近时间、课堂排序和详情均使用这个值。列表用数据库排序及 UUID 升序破同序；归档学期保留子课程自己的归档标志。
- `PgCatalogRepository.readable_class_session` 是课堂内容的统一归属检查，同时要求当前课程和所绑材料的课程有效。媒体、采集、录音密钥、导出和目录回执都经过它；删除入口仍能找到这类课堂。
- 教材历史每页除 `limit` 外另有 1 MB 正文预算，至少返回一版，未返完时给出 `next_cursor`。`writeCourseMaterial` 先校验会话和 CSRF 再收正文，同时最多接收 4 个；整次上传最长 30 秒，连续 5 秒没有新数据即中断，收完后重新计 5 秒处理时限。请求解析、响应校验和 JSON 序列化都在工作线程中完成。
- 写操作在提交阶段失去数据库连接时返回 `RESULT_UNKNOWN`，用同一操作键重放即可得知是否已写入。资源 ID 按 UUID 值比较，不区分大小写；操作键仍要求规范小写。
- 列表排除撤权对象和祖先；移动后的课堂也检查原材料的归属链。每次续页重新校验账号、操作、父级、过滤和排序。15 分钟过期返回 409，签名或作用域错用返回 422。长中文名用名称摘要及最后一项 ID 续页，名称锚点已不可用时要求重读首页。
- 回执的 `request_sha256` 是客户端可自行复算的普通 SHA-256，输入为 UTF-8 JSON `{"body":请求体,"target":路径参数}`，路径参数按 UUID 比较，写成小写带连字符的标准形式，键排序、无空白、Unicode 不转义、修订号保持任意大小的整数。回执只保存资源引用、父级 ID 和已应用修订。同键同体重放重新鉴权后读取该引用当前可读的结果。中途再编辑过的可变对象可返回新修订，材料仍返回当次不可变版本。同键异体返回 409。三个目录详情仅提供当前可用修订，陈旧修订返回 `REVISION_CONFLICT`。

## 第 2 轮复审后的修改

- 删除门在请求进入时检查一次；教材上传最长 30 秒，收完正文、开事务前再检查一次，已关闭则 503 `SERVICE_DISABLED`，不写入。
- 回执摘要中的路径参数按 UUID 规范化，同键同体、仅大小写不同的重试得到原结果。
- 搜索只在课堂详情也挂载时提供转写命中，避免命中后打不开。
- `class_sessions.language` 增加 `BEFORE UPDATE OF language` 触发器，对所有数据库写入者执行与 PATCH 相同的历史检查。
- 教材版本增加生成列 `body_bytes`（存储时计算），历史分页按它计算字节预算，不再为候选行序列化术语表。

## 移出课堂随教材关闭（负责人 2026-12-05 选 B）

课堂从课程 A 移到 B 后再删除 A：课堂仍绑定 A 的教材，沿用 PR-02a 起的存活规则，目录、媒体、采集、问答和导出一起关闭（410）。录音和图片不做物理删除，用户可在该课堂单独删除。

- 课程和学期的删除预览新增可选只读字段 `moved_class_sessions`（契约 0.5.0 合并前补登），按 ID 排序列出范围外、绑定范围内教材、仍可读的课堂，不计入课堂数和媒体字节。只在列表非空时发送；单节课堂和录音预览没有该字段。
- 确认令牌覆盖每条记录的 ID、标题和所在课程。预览后名单或其中记录变化（单独删掉一节、改名、再移动）时提交返回 422 `VALIDATION_FAILED`，需重新预览。
- 名单最多 5000 条。读取上限加一条，超出时预览和提交都返回 422 `CAPACITY_EXCEEDED`，不截断。
- 前端把名单随删除请求交给撤销账本：收到删除回执后按 ID 撤销这些课堂（缓存内容消失、绑定的采集停止）；结果不明时只隐藏，不记为已撤销。Mock 按课堂创建时的课程记录教材归属，预览、令牌和删除后的 410 与服务端一致。
- 发布顺序：此前的 0.5.0 前端不认识该字段，严格校验会拒收预览，宽松解析会在不展示这些课堂时确认删除。须先部署能展示名单的前端，再部署服务。
- 网页版没有单节课堂删除入口。对话框如实说明这些课堂的录音和图片会继续保留；补入口留给后续前端工作包。
- 移课锁旧课程、目标课程和教材所属课程（FOR SHARE），删除提交锁范围内课程（FOR UPDATE），名单在提交事务内不会变化；不对名单中的课堂加行锁，保持祖先优先的锁序。
- 删除对话框在影响统计下方列出这些课堂，说明它们会一并关闭、录音和图片继续保留。
- PR-04b 的已有行为随之改变：此前问答和文字会关闭，录音和图片仍可读。`test_deletion_restore.py::test_restore_stops_when_the_copy_would_widen_an_accepted_cascade` 现断言 HTTP 返回 410、记录仍为 `committed`、对象字节不变。

## 第 3 轮复审后的修改（负责人 2026-12-05 批准修复并加第 4 轮复审）

- 上节的撤销账本、记录绑定、5000 条上限、Mock 和发布顺序五项。
- `course_material_versions.body_bytes` 是 SQL 迁移生成的存储列，不进入领域模型和 SQLAlchemy 元数据。`test_data_foundation.py` 把它列入 `SQL_GENERATED_COLUMNS`：两处精确比较跳过它，再单独核对生成方式、类型 `bigint` 和表达式。其他列仍逐一精确比较。

## 迁移与回退

`web/backend/migrations/versions/0020_catalog.{py,sql}` 接 `0019_search_operations`。在隔离来宾用项目已有 Alembic 配置升级到 `0020_catalog`。迁移身份需能覆盖所有 RLS 行、修改触发器及创建受限角色；PostgreSQL 需支持 ICU 的 `zh-CN` 排序。

同一 DDL 事务内，以 `(owner_id,course_material_version_id)` 连接课堂当初的材料，回填包括移课、已删除行在内的识别语言，再加非空和四值约束。回填不推进业务修订、不写同步事件。原 INSERT 材料归属检查、UPDATE 旧／新父级检查及材料不可换绑触发器继续生效。已有日期、归档和教材字段直接复用，增加学期分页、课程名称／更新／英文筛选、课堂排序和 epoch 起时索引。

升级前先检查每门未删除课程是否指向最高修订的教材，所属学期或账号已删除的课程不检查。不是则以 `55000` 停止并列出课程 ID，数据不变；由负责人为这些课程把选定内容追加为新的最高修订后重跑。现有应用代码只在创建课程和追加教材两处写指针，且只会向前推进，正常数据不会触发。升级后没有再加数据库约束：运行身份直接执行 SQL 才能把指针移回旧修订，而这会让该课程下次写教材时返回冲突，不会丢失任何版本。

本人资料的读写函数以会话令牌哈希调用 `identity_api.validate_session`，账号取自会话，并须与 `app.owner_id` 一致。只有账号 ID 的后台进程读不到邮箱和资料，也改不了资料。

新增的两个 NOLOGIN 角色只持所需列权限，分别供本人资料和同账号历史存在性函数使用。部署账号不得继承它们。三个工作包合并时由负责人串接后续迁移，并同步校正检查当前 head 的测试。

回退前停止写入。DDL 失败由 PostgreSQL 回滚整个事务。迁移已经生效后优先向前修复；若需整套回退，使用升级前的来宾备份、匹配的应用版本与删除账本，按现有恢复流程先重放墓碑再开放访问。Alembic downgrade 会拒绝丢弃课堂冻结语言和同意文案版本。新增写入需随恢复点一起核对。

## 来宾测试清单

在已有合成 PostgreSQL 环境运行，文件均位于 `web/backend/tests/integration/`。

| 测试 | 重点 |
|---|---|
| `test_int2_catalog_migration.py`、`test_data_foundation.py` | 旧库回填、已撤销及已移课行、同一修订重复升级、既有行和 outbox 保持、索引与约束 |
| `test_int2_catalog_pages.py` | 默认 20、中文排序、同序 UUID、字面过滤、过期与错用游标、归档及绑定材料祖先撤权 |
| `test_int2_catalog_history.py`、`test_material_revocation_race.py` | 已撤销的导入转写、历史计划、起止时间、CAS 优先级、材料撤权竞争与列权限 |
| `test_int2_catalog.py` | 两账号完整来宾样例、独立设备并发本人资料 CAS、幂等、撤权、PATCH 与首次 acquire 两种顺序、Meta 整组发布及轮换、删除预览列出并绑定移出课堂 |
| `test_filetrans.py::test_range_uses_durable_pcm_and_explicit_cas_adoption`、`test_realtime_asr.py` | 模拟实时及 Filetrans 收到 mixed，既有任务与采用继续工作 |
| `test_pr11c_operations.py`、`test_task_migrations.py`、`test_migration_remediation.py`、`test_pr07a_sources.py`、`test_pr11c_migrations.py`、`test_trusted_device_guard.py` | 搜索可达性、既有历史修订迁移、可信设备门禁回归 |

采集与撤权 HTTP 用例复用来宾现有两套对象服务和独立删除账本。使用已有 `PR02A_TEST_ADMIN_URL`、`PR04B_OBJECT_ROOT` 和对应测试夹具。组合用例启用 `PR04B_DELETION_INTEGRATION=1`、`PR05B_CAPTURE_INTEGRATION=1`，搜索回归另启 `PR11C_OPERATIONS_INTEGRATION=1`。来宾测试结果待负责人执行后记录。

宿主 Windows、Python 3.12.14。下列检查均针对本工作树，退出码均为 0。

| 静态检查 | 结果 |
|---|---|
| `python -m py_compile` | 42 个新增或修改的 Python 文件编译通过，字节码在 `work/int2/` |
| `git diff HEAD --check` | 无差异格式错误 |
| `tools/overnight/check_contracts.py` | 9 项通过，报告 `work/int2/overnight-b.json` |
| `tools/pr07b/check_contract.py` | 正式契约及 billing 组合各通过 119 个正例、164 个反例（选 B 后重生成 `docs/web-alpha/pr11a/CONTRACT-CANDIDATE.json` 的基线摘要），报告 `work/int2/compositions-b.json` |

两个契约脚本只读使用 INT-1 的 `work/int1/validation-deps`。PATH 上的 `python3.12` 启动器找不到子进程，改用本机已有 3.12.14 解释器执行。宿主未执行 pytest、SQL 或迁移。

## 待负责人确认

- 三项真实采集授权原文、各自版本号及首次生效时间由负责人审定。INT-3 先提供合成文案与实际部署参数。
- 裁决第 7 节要求验证旧课堂的材料绑定。0.5.0 的 `ClassSession` 提供语言，没有材料版本 ID。本次在 HTTP 验证语言，并在同一用例查询数据库核对不可变 ID。若验收要求客户端直接从课堂详情取到该 ID，最小契约增量是在下一版 `ClassSession` 添加只读 UUID `course_material_version_id`，同步示例和消费端类型。
