---
status: accepted
date: 2026-11-30
---

# QuickLogin 设备使用原生 offline 授权独立续期

网页 session 负责首次授权；QuickLogin 持续使用不应要求定期打开 Auth 网站。
仅官方 client、device 与 offline scopes、正确 user/referenceId 和有效 Account DO grant
同时满足时，刷新不再依赖原网页 session。普通 OAuth client 保留 session 约束。

采用 Better Auth 1.7.29 原生授权码、PKCE、refresh rotation 和 offline token：网页 session
结束后，新 token 不再含失效 sid；旧的带 sid token 仍需刷新。保留一小时 access、滚动
30 天 refresh、QuickLogin 专用 60 秒刷新响应重放、DPoP 绑定。缓存响应可能含旧 sid，
扩展最多两次强制刷新以取得无 sid token，失效 grant 与明确设备撤销仍结束授权。

无 sid access token 必须经过当前用户、client 和 grant 权限检查，包括设备接口、userinfo
与 introspection。首次 token 激活 grant 早于注册设备，不能要求 grant 已有 deviceId。
不新增授权表、永久 token、自定义签名器、refresh 协议或网页保活。

退出网页、网页自然到期、撤销单个网页会话保留设备授权。单设备撤销只影响对应 grant。
退出全部/其他会话、Auth 改密/重置、管理员恢复/替换密码/撤销全部会话及封禁，显式撤销
全部 pending/active grants 并推进设备 generation；解封不能恢复它们。暂停设备或总开关
保留授权；学校凭据与会话恢复仍属于学校层。后台 Worker RPC 身份和业务数据保留。

现有 Account DO 同一事务提交 grant、设备状态和 outbox。敏感请求下一次读取就拒绝已撤销
grant，不等待异步清理 token family 或通知。正在签发的旧 grant 不能重新激活；已完成的请求
和浏览器里已有学校 Cookie 不承诺追溯撤回。扩展继续既有外来 Cookie 所有权及过期任务边界。

安全操作复用 Better Auth 原生校验与数据库 before hooks，先撤销设备再写入密码、封禁或会话删除；
账号恢复先撤销，再执行既有 D1 原子批次。DO 失败时阻止安全写入；DO 已提交但响应丢失或后续
D1 失败时不恢复设备授权，允许新请求重试。两种存储不承诺共同回滚，不新增补偿表或协议。

本决定修订 [设备生命周期](../device-session-lifecycle.md) 的全量 sid 约束，细化
[后台同步保留策略](./0005-device-logout-and-background-sync.md)，不改变业务同步身份。
验收覆盖网页过期/退出、跨多个 30 天窗口、闲置过期、刷新重放、单设备/全部撤销、改密/恢复、
封禁与解封、在途刷新、普通 client 拒绝和扩展取消/重试上限。部署状态以发布证据为准。
