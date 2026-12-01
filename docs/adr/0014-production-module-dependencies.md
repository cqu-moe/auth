---
status: accepted
date: 2026-12-01
---

# 生产模块按调用方向依赖

Worker 入口组装 Better Auth 插件、HTTP、RPC 和后台消费者。可复用的数据操作由领域模块提供。恢复码端点依赖恢复码存储与旧账号挑战，定时迁移只依赖存储。QuickLogin 的 provider 钩子属于签发路径；Account DO 的 outbox 在独立调用中创建 Auth 上下文，按 grant 范围清理 provider 记录。两个入口共用相同的令牌存储操作。

通过回调把整个 Auth 工厂传入钩子，可以消除一条 import，却要求每个调用方知道在哪里构造上下文。保留动态 import 可以延迟加载，却仍要求两端一起修改。按真实调用方向拆开后，模块各自保有原来的请求、事务与重试边界。

Worker 与 SPA 经公开协议交互，跨运行时的纯定义放在 `shared/`。同一进程内的本地源码依赖保持无环，类型引用、再导出与字面量动态 import 都计入。DO 间的消息往返由运行时的所有权和时序契约约束。静态检查与图的读取方式见[架构地图](../architecture.md)。

## 门禁覆盖范围

检查器按两个 tsconfig 解析 Worker、SPA 和 shared 的 TypeScript 源文件，收录 `.ts`、`.tsx`、`.mts`、`.cts` 与 `.d.ts` 声明。静态导入与再导出、类型位置的导入、CommonJS require 和动态 import 都计入依赖图，支持无插值模板和带属性的动态导入。计算模块路径会使检查失败。两端的生产文件都不能依赖测试代码，Worker 与 SPA 的实现也不能互相导入。

Worker 与 SPA 有独立的包清单和锁文件。当前 shared 代码仅依赖同目录树中的本地定义。未来若两个运行时都需要某个第三方包，应先核对两边的解析结果、版本与运行时能力，再更新这条约束。

根目录 `test/` 内的 Workers 辅助代码、根目录 `e2e/` 内的浏览器测试代码、源码中的 `*.fixtures.*` 样本与 `*.testbots.*` 交互辅助代码均归测试使用。检查器拒绝生产模块导入这些文件，并从生产依赖图中排除它们。

图中记录三个源码目录内的直接模块依赖。三斜线 `path` 引用按当前文件所在目录解析。Vite 客户端等环境类型由 `types` 指令引入。Vite 在构建期展开的 `import.meta.glob(...)` 与 `import.meta.globEager(...)` 直接调用会使检查失败。读取 `import.meta.env` 或解析资源 URL 本身不会加载模块。
