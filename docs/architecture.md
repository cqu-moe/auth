# 架构与状态所有权

Auth 提供中央账号、应用授权、学校账号绑定与已获准的学校能力。先按变更的业务事实找到写入方，再查消费该事实的入口。产品术语见[词汇表](../GLOSSARY.md)，跨产品边界见[开放平台 ADR](adr/0001-open-platform-boundary.md)。

## 运行图

```mermaid
flowchart TD
    SPA["React SPA / 浏览器扩展"] --> HTTP["Worker fetch → Hono /api/v1"]
    FirstParty["第一方 Worker"] --> RPC["AuthService · Service Binding"]
    HTTP --> Auth["createAuth · Better Auth 与账号插件"]
    HTTP --> Business["管理、权益、绑定与 QuickLogin"]
    Auth --> D1[(D1)]
    Business --> D1
    RPC --> D1
    RPC -->|读取认证适配器| Auth
    Auth --> Account["QuickLogin Account DO"]
    Business --> Account
    Business --> School["CquSession DO"]
    RPC --> School
    Email["入站学校邮件"] --> School
    Email -->|查询绑定地址| D1
    Workflow["恢复 Workflow"] --> School
    School -->|调度恢复| Workflow
    School -->|查询或更新绑定| D1
    Account --> Device["QuickLogin Device DO"]
    Account --> D1
    School --> Browser["CquLoginContainer → Python / Chromium"]
    Device -->|登录与维护| School
    Device -->|读取设备授权| Account
    HTTP --> Releases
    Releases["公开下载 HTTP"] --> R2[(R2)]
    Cron["定时任务"] --> D1
    Queue["课表通知队列"] --> Mail["邮件投递"]
    Auth --> Mail
    Cron -->|重试账号安全通知| Mail
```

箭头表示运行时调用或写入。读取当前检出的 TypeScript 文件级依赖图可运行 `pnpm exec tsx scripts/check-boundaries.ts --graph`，JSON 中每个键对应一个模块，值列出它直接引用的本地模块。Service Binding、DO、队列和 Python 进程之间的边界还要看绑定与消息格式。Worker 入口和绑定分别见 [src/index.ts](../src/index.ts) 与 [wrangler.jsonc](../wrangler.jsonc)。

运行 `python3 container/test_import_graph.py` 可读取容器逐模块的依赖图，包含函数体内的静态 import。CI 的容器测试在镜像内对实际打包的模块做拓扑排序。本地模块导入、DO 间调用与持久化写入的生命周期各不相同。[依赖方向决策](adr/0014-production-module-dependencies.md)

## 变更从哪里开始

| 变更对象 | 权威来源、写入方 | 消费者与验证入口 |
| --- | --- | --- |
| 页面、设计、会话视图 | `frontend/src/App.tsx` 挂载页面。页面/feature 拥有表单与加载状态。基础组件和主题由独立锁文件中的 `@cqu-moe/ui`、`@cqu-moe/theme` 提供 | `frontend/src/lib/api` 适配 HTTP，`auth-client` 消费中央会话。页面测试、design 检查、前端构建 |
| HTTP 路径、请求与错误 | `src/app.ts` 分派请求，`src/api/v1` 挂载业务路由，`listHttpOperations` 枚举已挂载的方法、路径与 ID；业务 schema、Better Auth 插件元数据和显式访问策略共同生成文档 | HTTP 客户端、SPA、API Shield 投影。`check:api` 比对实际产物，`auth-metadata.test.ts` 把挂载清单与原生插件逐项核对。[HTTP 契约](api/README.md) |
| 中央账号与认证流程 | `createAuth` 组装 Better Auth 插件。账号、会话、因子、申请、冷却、近期认证、审计与恢复码持久化在 D1，事务、修订号与一次性写入由对应领域模块拥有 | HTTP、RPC、定时维护。`test/do` 用真实迁移与 Workers 运行时覆盖时序。[账号恢复](account-recovery.md) |
| 业务权益、角色与 OAuth | `shared/capabilities.ts`、`shared/user-roles.ts` 定义词汇。`services/entitlements.ts` 由权益行、角色和消费场景计算有效值。`shared/cqu-service-scopes.ts` 定义学校服务标识与取票 scope，`services/oauth-scopes.ts` 维护普通客户端可用范围。普通交互 OAuth 归属中央会话，独立设备授权归属 Account DO | SPA 的编辑和授权界面、按 subsystem 投影的 token、自省与 RPC。权益、Feed、OAuth 和设备生命周期测试。[认证与数据约定](agents/auth-contracts.md) |
| 学校绑定与学校会话 | D1 保存绑定地址和加密的学校凭据。CquSession DO 按用户串行管理学校会话、待处理操作、alarm 与绑定变更通知；Workflow 调度恢复步骤，Python 容器执行一次浏览器操作 | HTTP、私有 RPC、Email Routing。纯策略、DO 时序、Python 容器测试分别覆盖各自边界。[学校会话约定](agents/cqu-session.md) |
| QuickLogin 账号、设备与投影 | Account DO 拥有设备名册、授权、配额及 outbox；Device DO 拥有设备运行状态。投影按 revision 写入 D1 的展示表及对应 CQU 权益，设备授权读取权威 DO | 扩展、网站设备管理、管理员和 OAuth 钩子。v3 与既有协议各有真实消费者。[设备授权 ADR](adr/0013-quicklogin-offline-device-grants.md) |
| 发布包与静态页面 | R2 中的版本记录与对象供 QuickLogin 下载，`ASSETS` 提供 SPA 资源。API fallback 由 Worker 处理 | 浏览器下载、版本查询、未知 API 路径及 SPA 深链接；见下载和 app 路由测试 |
| 配置、数据访问与缓存 | Wrangler 声明绑定和部署参数，`src/types.ts` 描述 Worker 接口，构建配置读取各自环境变量。Better Auth adapter 管理框架数据，应用查询使用 Drizzle 或 D1 语句，表和触发器随手写迁移发布 | 每请求的认证结果、按 Auth URL 缓存的 OpenAPI 是派生数据。持久化测试使用 `drizzle/migrations`；生产切换见[开发与验证](agents/development.md) |
| 邮件、错误与重试 | 账号邮件与课表通知各有发件身份；账号申请拥有失败后的预约释放，安全事件拥有 D1 投递重试，队列消费者拥有消息确认。DO outbox 与 Workflow 各自持有重试时钟 | Better Auth 原生错误、v1 Problem Details、扩展协议 DTO 各有已发布的消费方。检查 HTTP 状态、稳定错误码、响应头和持久化结果 |
| 日志与遥测 | Worker、SPA、Python 各自管理 SDK 生命周期，Worker 事件属性由 `src/lib/posthog.ts` 筛选，跨运行时异常字段在 `shared/posthog-exception.ts` | SDK 和脱敏测试；[遥测约定](telemetry.md) |
| 工具与发布 | 根/前端各有 pnpm 锁文件，浏览器容器从自己的 Dockerfile 构建。`scripts/check-boundaries.ts`、类型、契约、应用与 DO 测试接入既有 `check:ci` | GitHub 工作流另外执行浏览器、容器和归档任务；生产发布由 Workers Builds 驱动。[CI/CD](ci-cd.md) |

## 持久化写入边界

下面按迁移实际创建的 D1 表分组。一个操作涉及多个事实时，由执行该操作的领域服务持有事务。DO、浏览器和队列中的状态另有生命周期。

| 事实 | D1 表 | 入口与边界 |
| --- | --- | --- |
| 中央身份与原生因子 | `user`、`account`、`session`、`verification`、`passkey`、`twoFactor`、`rateLimit` | Better Auth adapter 与账号插件。密码尝试还使用独立的 Worker Rate Limiting binding，其窗口配置归 Wrangler |
| 申请、证明与恢复 | `account_flow`、`account_email_proof`、`account_email_cooldown`、`account_recovery_code`、`recovery_code_delivery` | 注册、邮箱、密码和因子变更消费申请；恢复码存储负责旧数据迁移和一次性消费 |
| 修订、提示与事件 | `auth_model_revision`、`auth_reset_revision`、`auth_model_cutover`、`browser_notice_marker`、`account_security_event` | 修订号参与提交时的校验；浏览器提示标记和安全通知的投递进度分别写入。定时维护重试待投递事件 |
| OAuth provider 与应用授权 | `jwks`、`oauthClient`、`oauthClientAssertion`、`oauthClientResource`、`oauthResource`、`oauthConsent`、`oauthAccessToken`、`oauthRefreshToken`、`oauth_client_cqu_scopes` | provider 经 adapter 签发与撤销；管理 API 维护客户端配置及获准的学校 scope，设备 grant 清理由 Account DO 的 outbox 驱动 |
| 准入、权益与邀请 | `user_entitlement`、`entitlement_config`、`entitlement_preset`、`registration_invitation` | 邀请、默认项、预设与用户已获权益分别有独立含义。解析有效权限时读角色、子系统和相应权益 |
| 学校与设备 | `cqu_bind_addresses`、`cqu_credentials`、`quicklogin_account_projection`、`quicklogin_device_projection` | 学校绑定负责 D1 与 CquSession DO 状态变化；设备投影按 revision 更新。实时设备授权与正在进行的操作从各自的 DO 读取 |

SPA 中的表单、请求状态与服务端会话视图归各 feature。学校绑定向导用 `sessionStorage` 延续当前标签页的进度，账号与学校状态重新从 API 读取。浏览器遥测 SDK 使用自己的持久化配置。[绑定向导](../frontend/src/pages/CquBindWizard.tsx) · [遥测约定](telemetry.md)

## 并行开发

同一条 D1 迁移、同一 DO storage key 或同一个公开响应属于同一写入面。并行任务可沿上表拆分，生产方负责迁移全部消费者，评审以外部入口和现有数据能否继续工作为准。历史决策从对应 ADR 追溯；正在处理的重复实现及复查条件见[治理进度](architecture-progress.md)。
