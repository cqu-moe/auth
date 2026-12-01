# 开发与验证

## 本地开发

- 根目录和 `frontend/` 各自保留独立锁文件；分别执行 `pnpm install --frozen-lockfile` 与 `pnpm --dir frontend install --frozen-lockfile`。包管理器版本由各自 `packageManager` 固定。
- Miniflare 补丁由 `pnpm-workspace.yaml` 的 `patchedDependencies` 应用，根 `postinstall` 校验版本、补丁散列和生成握手代码；不要手改共享 store 或跳过该校验。

- 根目录 `.dev.vars` 提供本地 secrets；`BETTER_AUTH_URL` 应与本地服务一致。变量名及 bindings 查 `wrangler.jsonc`，值不写入文档。
- 前端 `createAuthClient` 使用同源 `/api/v1/auth` basePath；需要 baseURL 时使用绝对地址。
- 邮件客户端延迟初始化，避免缺少 Resend key 时使无关路由失败。
- 前端构建产物不入 Git；修改设计系统消费页面时读取安装包内随版本分发的 DESIGN.md。

## Web 平台指南

- 使用已安装的 `modern-web-guidance` skill，按单一 UI 模式搜索并读取匹配指南；调用参数以该 skill 当前版本为准。框架/库 API 另查 Context7，指南中的原生示例需适配 React。
- 未另行约定浏览器范围时，按指南的 Baseline Widely available 基线选择平台能力；较新能力保留指南要求的特性检测与降级，并验证降级后的核心操作。
- 优先复用 `@cqu-moe/ui` 的现有组件与安装包 `DESIGN.md`。通用组件的缺口归属共享包；平台指南用于核对行为、语义和兼容性，不据此在业务页面复制 Dialog、Select 等基础组件。
- 全项目现代化检查才运行 `legacy-scan frontend --json`，逐条核对适用条件并排除已有降级、依赖代码和历史样例。单个功能修改使用 `search` / `retrieve`。扫描仅覆盖约 20% 的指南，零命中不代表可访问性、性能或浏览器验收通过。
- 完成后对照已读取指南复核，并运行下表中与改动相关的现有检查。性能结论附构建或浏览器测量；键盘、焦点、减少动态效果与自动填充按受影响流程验证。仅用作审查的 CLI 按需运行，不作为应用依赖或未经筛选的 CI 门禁。

## 按改动验证

| 改动 | 验证入口 |
| --- | --- |
| 后端类型/纯函数 | `pnpm run typecheck`、`pnpm test` |
| DO/会话时序 | 另跑 `pnpm run typecheck:do`、`pnpm run test:do` |
| HTTP 契约/鉴权边界 | [API 文档](../api/README.md) 的生成与校验流程，另跑 `pnpm run check:boundaries` |
| 前端 | `pnpm --dir frontend build`；相关页面行为、设计检查与 lint 按前端 scripts 执行 |
| 浏览器容器 | 按 `.github/workflows/test.yml` 的 container 测试方式；现场登录另作验收 |

## 部署与证据

部署前读取当前 `package.json`、Wrangler 配置和 `.github/workflows/`。旧交接中的部署工作流及分支状态仅为历史，不假定 push 就会上线。`pnpm run deploy` 会实际部署，需在用户授权范围内执行。

报告区分本地检查、CI、合并、Worker 部署与已登录业务验收。分支版本上传不能当作生产部署，也不能假定 DO Worker 有可用的 preview URL；需要时核实独立预览环境。

生产发布由 Cloudflare Workers Builds 在 `main` 更新后自动执行。合并前确认 PR 的 GitHub `Tests` / `CI` 全部通过；Cloudflare 构建独立执行 `pnpm run build:cloudflare`，通过代码检查、应用/DO 测试、容器测试和前端构建后，再执行 `pnpm exec wrangler d1 migrations apply auth-cqu-moe-db --remote && pnpm run deploy`。前后端源码映射继续上传到 Auth 的 PostHog 项目。

GitHub Actions 保留 `.github/workflows/test.yml` 的测试、构建产物和版本归档；生产发布工作流保持停用，避免重复部署。Cloudflare 的生产分支为 `main`，自动构建开启；现有非生产分支触发器只执行 `wrangler versions upload`，不切换生产流量。`previews_enabled=false` 表示未切换到新版隔离预览，不能据此判断旧版分支触发器是否关闭。

构建凭据和变量使用 Cloudflare 已有配置：Build Token、`POSTHOG_CLI_API_KEY`、`POSTHOG_CLI_PROJECT_ID=662666`、`VITE_POSTHOG_PROJECT_TOKEN` 与 `VITE_POSTHOG_HOST`。运行时 secrets（包括 `TURNSTILE_SECRET`）仍由 Cloudflare Worker 管理。不要因构建机 Docker 故障跳过容器测试或源码映射上传。

### Auth 邮件发件人

可选 Worker 变量 `AUTH_EMAIL_FROM` 统一配置邮箱验证/更换邮箱 OTP 与密码重置邮件的发件人。值会去掉首尾空白；未设置、空字符串或全空白时，使用 Auth 自身身份 `CQU Auth <noreply@auth.cqu.moe>`。覆盖仅用于已受信任且已验证发件域的 Auth 部署。Resend 客户端保持延迟初始化。

Auth 邮件使用专用 secret `AUTH_RESEND_API_KEY`，不回退到旧 `RESEND_API_KEY`。T17 隔离 Auth 的专用 Wrangler 配置可在 `vars` 中加入以下字段（本地可写入该环境的 `.dev.vars`）；对应账号须已验证发件域：

```json
"AUTH_EMAIL_FROM": "受信任部署 <noreply@auth.cqu.moe>"
```

仅隔离环境设置此覆盖值，生产配置不增加该字段。`schedule-notifications` 队列固定使用 `CQU Schedule <noreply@schedule.cqu.moe>`，并使用独立 `SCHEDULE_RESEND_API_KEY`，不回退到 Auth key。cutover 期间旧生产 `RESEND_API_KEY` binding 保留给已部署旧版本使用；新版本发布确认后再移除。此变量不改变 [Auth 二次验证策略](../adr/0006-sensitive-operation-reauthentication.md)：中央账号邮件 2FA 路由禁用，继续使用 TOTP、恢复码或 Passkey。本配置不涉及学校 CQU 邮件验证码接收。

### 账号安全模型切换

发布本版 Worker 前，按序应用 D1 迁移至 0026。0025 在登录邮箱变更时撤销旧重置链接及浏览器授权，0026 记录旧恢复码迁移的重试顺序。0024 记录邮件重置密码成功时的账号版本，供 QuickLogin 撤销旧设备授权。0023 在同一个事务中清理旧中央会话和 OAuth 凭据，并禁止旧版 Worker 继续写入认证数据。即使环境已执行过 0019，两个版本交接期间签发的凭据也会在这次切换时撤销。切换到新版之前，旧实例上的登录和续期可能暂时失败。切换后如需回滚应用，应使用支持新写入协议的修复版本。重跑 0023 会保留新版签发的会话。
