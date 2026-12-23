# CQU 会话约定

实现入口：`src/durable-objects/cqu-session.ts`；主机策略：`src/services/service-url.ts`；浏览器协议：`src/services/cqu-node-protocol.ts`。

## 取票与凭证

- 所有取票入口收敛到 DO 的取票策略：校验 serviceUrl、scope/客户端授权、广域 quicklogin opt-in、限流和审计。新增入口不得绕过 DO 直接调用 SSO client。
- serviceUrl 只允许 HTTPS 的 CQU 子域。浏览器节点保留同策略的第二层校验；中止导航不代替主机白名单。
- HTTP Bearer、RPC client secret、网站会话各自遵循对应入口的鉴权契约，不能把一种凭证当作另一种的通行证。
- TGT cookie 为 `SOURCEID_TGC`；会话还涉及 `SESSION` 与瑞数 cookie。完整浏览器 `storageState` 才能用于水化，不拿旧三-cookie 状态代替。
- D1 的学校密码使用 AES-256-GCM；完整 storageState 存在 DO storage，应用层未另行加密。排查时不得将两者的保护边界混称，也不得输出会话内容。
- CQU SSO 请求需要浏览器 User-Agent；Workers AES-ECB 的 IV 使用空字符串。

## 时序与自动重登

- 账号与 QuickLogin 设备均不发定时 CAS 探活。真实业务取票失败仍走原有恢复路径；验证码等待、操作超时、失败退避、撤销和设备离线暂停各自保留。
- 普通账号和 QuickLogin 设备每次成功登录都用 `sampleCquReloginAt` 在登录后 6 至 7 小时内均匀抽取一次重登时间，保存为 `reloginAt`。账号加载、设备维护时只补齐缺失或早于 6 小时的旧计划。DO 重启或 alarm 重试沿用已有的合规时间。平台延迟、验证码等待和失败退避可能推迟完成时间。
- QuickLogin 会话可用期按 `loginAt + 7h` 计算，与随机重登时间分开，刷新期间保留尚可用的旧会话。设备自身心跳与 WebSocket 心跳用于在线状态，不是学校探活。
- 普通登录和 QuickLogin 的定时重登、故障重试共用 `prepareCasLogin`。有旧会话时，用 `freshCasLoginSeed` 从提交给容器的副本中移除所有 `SOURCEID_TGC`、`SESSION`、`rg_objectid`，保留其余 Cookie 和 origins。即使容器报告成功，返回原 TGC 也按暂时失败退避，不更新 `loginAt`。普通账号与每台设备各自维护会话。
- 设备到点重登后，`quicklogin.scheduled_relogin` 在内存比较前后已保存的主票，`tgcChanged` 为 null 表示缺少可比的票。结合原登录时间、计划时间、状态和版本判断。禁止记录票值、摘要、账号或设备标识。手动重试和首次登录不计入。
- 升级前已经出票的 QuickLogin 探活回执仍可完成去重记账；该兼容路径只操作内部状态，不再发起学校请求。
- 回写刷新或登录结果前重新验证会话版本/撤销状态；外部 I/O 期间可能发生解绑，旧结果不能复活会话。
- DO 单值大小守卫保留超限前的可用状态；避免异常触发 alarm 重试而反复铸票。
- 取票、登录与数据抓取使用各自的 deadline/budget；读当前实现和配置，不将历史固定超时套到全部操作。
- 休眠 WebSocket 的 ping/pong 由 `setWebSocketAutoResponse` 处理，保留无需唤醒 DO 的路径。

改动后分别验证纯函数策略与 Workers pool 的 DO 时序行为；真实学校登录、2FA、ST 未核销及无探活会话存活需单独记录现场证据。

## 教务页面请求

- 个人课表从原始入口 `/workspace/curriculum` 导航。保留页面自动发出的课表与当前学期请求，通过工作台 `$u.request.get` 补读考试、学期列表。SSO 最终可能停在 token-index。
- 排课管理的搜索、教学班和课表采集只通过页面组件的 `getRequest` 串行读取学期详情、学期列表及院系，目录也使用同一页面客户端。缺少组件、目标不同源、请求异常或超时均按失败处理，401 保留原有状态分类。禁止从本地存储复制令牌、用备用凭据重试或将客户端错误对象传出页面。其他通用 GET 仅使用同源浏览器会话。
- 课程目录在浏览器内保留 `ok/status/code` 和每行 `id/name/codeR/code`，再将结果传给 Python。完整学校响应可能超过 CDP 单条消息上限，勿把原始大对象传回容器。Python 继续校验响应、行数、字段、重复 ID 和前后学期，畸形行不能过滤后发布。用 `test_cqu_external_directory.py` 的大响应回归验证。
- 课程目录的学校响应仍需完整下载。仅此批量 GET 使用 `browser_profile.INPAGE_FETCH_TIMEOUT_MS`（默认 15 秒，Cloudflare 60 秒），并受剩余操作时间约束。CDP 等待覆盖页面计时器。其他目录请求仍限 15 秒。
- 上线后核对 Schedule 的 `external_directory_state.catalog_run_id` 指向已完成批次，并核对五类目录和当前学期。仅看到学校 HTTP 200 不能证明已发布。

## 外部共享目录

- `cquExternalDirectory` 是固定类型 RPC，只接受六类目录 catalog 或最多 10 个唯一数字 `classId` 的 instructors 批量。调用方不能传 URL、method、selector 或其它传输控制；教师批量没有部分成功，任一学校请求失败时整批失败，调用方稍后最多重试 10 个类。
- 目录动作经 `/external-directory` 进入既有 CquSession DO：复用 external search/search capture 的每用户浏览器互斥、限流与审计，仅后台 `catalog / course_catalog` 的上限为 180 秒，其他目录和交互搜索仍为 90 秒。调用方给出的更早截止时间优先。DO 从剩余时间预留 20 秒清理，后台课程目录的容器工作时间最多 160 秒。RPC 在浏览器等待后、返回结果前还会重新读取 `calendar.external` 权益和 active binding。
- 课程目录的 `st_mint.catalogMs` 只记录容器启动任务后各步骤完成时的累计毫秒数。顺序为 `browser`、`navigate`、`app`、`component`、`before`（前置学期校验）、`fetch`（含请求间隔、页面下载与投影、CDP 返回和 JSON 解码）、`normalize`、`after`（后置学期校验）、`total`（含退出与收尾）。相邻时间差为分段耗时。超时时看最后完成的步骤，缺失字段不代表耗时为零。内部响应头不进 RPC 结果，不记录学校数据。
- 容器只在水合的 AllCourseSchedule 页面内调用固定业务 API。GET 使用页面组件的 `getRequest`，admin POST 使用 `postJsonRequest` 和绝对 timetable base；不得裸 `fetch`、读取或输出 header/cookie/token。所有学校请求串行，业务请求间隔随机 0.75–1.25 秒。
- 每次动作前后都读取当前学业 API session，并要求页面中恰好一个目录 Vue 组件、恰好一个数字 `sessionId`，且三者与调用方 `expectedSessionId` 一致；无法确认当前页面学期时返回 `CURRENT_SESSION_UNVERIFIED`，绝不替用户切换学期。instructors 的 `expectedSessionId` 必填；catalog 可选但一旦提供必须精确匹配。
- 输出只保留合同字段：目录行 ID 全局唯一且数量必须严格小于固定上限（不截断），名称/extra 不超过 200 字符，可选 `departmentId`/`grade`/`courseCode` 都是不超过 100 字符的字符串。admin 班级可把学校整数年级规范成字符串；学校缺 `departmentId` 时只用完整部门名在部门树中唯一匹配的 ID 回填，歧义或未匹配则省略。course catalog 的 canonical `courseCode` 只来自 `codeR`。
- 现场证据只支持“当前选定学期页面 + 当前学业 API 一致”的读取。学校接口没有独立 total，也未证明历史学期与当前 bulk 结果的完全隔离；不要把这些接口描述成全历史枚举，也不要移除页面学期 guard。
