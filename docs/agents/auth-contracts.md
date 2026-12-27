# 认证与数据约定

## Better Auth 与角色

- Better Auth 自有表通过 `auth.$context` 的 adapter 访问，底层使用 `withCloudflare` 的 `d1Native` / Kysely。SQLite 中的数组与 JSON 按字符串存取。应用自有表使用 `drizzle-orm/d1`。
- [登录入口](../../src/services/auth-entry.ts)只为选择下一步表单做一次只读 D1 聚合。查询用 `EXISTS` 返回密码、Passkey 和已验证 TOTP 的可用标志，避免把凭据内容读入 Worker。实际登录仍由对应的认证流程验证。
- 管理员编辑 OAuth 客户端或轮换密钥时，用 `authDatabase(db, request)` 读取参与校验的列，并将整份快照作为 adapter 写入条件。这样也能精确匹配旧行保留空格的 JSON。见[决策 0015](../adr/0015-v1-response-ownership.md)。
- 删除 OAuth 客户端时，provider 的令牌、授权同意和客户端记录需要与应用的学校权限一起提交。使用 `authDatabase(db, request).batch`，让账号版本检查与全部删除处于同一个 D1 事务。
- 自定义 admin access control 保留 `defaultStatements` 与相应 `adminAc.statements`，否则插件内置动作会返回 FORBIDDEN。前端管理入口同时处理 admin 与 superAdmin。
- 权益写入仅限 superAdmin，路由还需校验 `entitlement` 的 assign/revoke 权限。
- 管理员直写 OAuth client secret 复用 `src/utils/oauth-secret.ts` 的哈希；插件 rotate/delete 的 owner 检查不能代替管理员权限判断。
- `withCloudflare` 的 Better Auth 顶层选项放在第二参数中；`createAuth(env, req)` 为函数式配置，迁移按根 AGENTS.md 手写。

## OAuth 与权益

- `shared/capabilities.ts` 是能力键与预设的定义；`user_entitlement` 行是用户权益事实源，预设只用于赋值。
- `feed.admin` 的有效值为显式用户权益或 `admin` / `superAdmin` 角色继承；角色继承不写入权益行。此权限仅支持逐用户手动授予，不进入预设或默认权益，与 `feed.access` 分开。Feed 管理请求通过实时 introspection 消费有效值。
- OAuth access token 的能力使用 `customAccessTokenClaims`，按客户端 subsystem 最小披露；没有映射时不披露能力，不能返回全量。`jwt.definePayload` 不是 OAuth access token 的注入点。
- `customSession` 位于插件数组末尾，显式返回 `{user, session, caps}`，SPA caps 排除 `cqu`。每次请求从 D1 读取权益，复用本次会话的 `user.role`，缺少该字段时另查角色。角色和权益变化在下一次请求生效。
- 仅 `GET /api/v1/auth/get-session` 启用 Better Auth 的 `advanced.database.joins` 合并会话和用户读取。每个 Worker 实例按 D1 绑定复用首次成功的表结构检查，失败后下次请求重试。单独改表不会使该标记失效，新实例或新绑定会重新检查。该请求不初始化 OAuth 资源。认证成功后并行读取业务权益、浏览器通知标记和 JWT 密钥，结果仅供本次请求使用。标记续期仍在响应钩子里核对有效期，签名密钥选择和轮换由 JWT 插件负责。
- 会话读取沿用 Better Auth 的 IP 限流键、窗口和 429 响应。`customStorage.consume` 通过 `authDatabase` 在同一 D1 事务内检查认证版本、读取原计数时间并按限额更新原有 `rateLimit` 行。拒绝请求不延长窗口。窗口重置时须先提交计数，仅将其他过期会话限流记录的清理交给 Worker 的 `waitUntil`。其他端点沿用框架的数据库限流。
- OAuth 客户端 API 使用 snake_case（如 `client_id`），consent 响应读取 `{redirect, url}`。
- 中央 Auth 使用 host-only cookie，第一方应用各自持有隔离会话；保持 `isolatedAuthCookies` 与精确来源边界，不能恢复跨子域会话共享。迁移按 [会话隔离 ADR](../adr/0002-first-party-session-isolation.md) 和 [切换清单](../auth-cutover.md) 执行。
- Service Binding RPC 验证服务凭证、允许的业务操作和目标用户状态；自报 clientId 不构成身份凭证，私有 RPC 不等于任意 userId 授权。遵循 [服务身份 ADR](../adr/0009-private-rpc-service-identity.md)。
- `cquExternalDirectory` 刻意复用 `cquExternalSearch` 方法审批：两者都是 calendar external 目录特权，避免同一学校目录能力出现两份 client 权限。除服务凭证外还要求 calendar subsystem、`caps.calendar.external` 与 active CQU binding；浏览器批量等待结束后必须重新校验权益和绑定，撤销期间取得的目录数据不得返回。

## 安全能力与生命周期

会话、verification 和限流以 D1 为事实源。变更设备退出、改密或撤销时读 [设备生命周期](../device-session-lifecycle.md)；变更 Passkey 或账号恢复时分别读 [Passkey](../passkey.md) 和 [账号恢复](../account-recovery.md)，并读取对应 ADR。
