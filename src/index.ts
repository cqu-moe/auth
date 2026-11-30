import { createAuth } from "./auth";
import { migrateRecoveryCodes } from "./services/recovery-codes";
import { maintainSecurityEvents } from "./services/security-events";
import { maintainBrowserNoticeMarkers } from "./services/browser-notices";
import { handleEmail } from "./email-handler";
import type { Env } from "./types";
import { processScheduleNotificationBatch } from "./queue/schedule-notifications";
import { createApp } from "./app";
import { postHogCookieResetResponse } from "./lib/posthog-cookie";

const app = createApp();
const fetch: typeof app.fetch = async (request, env, ctx) => {
  if (new URL(request.url).pathname === "/api/v1/telemetry/reset") {
    const projectToken = env && "POSTHOG_PROJECT_TOKEN" in env
      ? env.POSTHOG_PROJECT_TOKEN
      : undefined;
    return postHogCookieResetResponse(projectToken);
  }
  return app.fetch(request, env, ctx);
};

// 显式默认导出：HTTP 走 Hono（含末尾 app.all("*") catch-all），
// 入站邮件走 Cloudflare Email Routing 的 email() handler。
export default {
  fetch,
  async email(message, env, _ctx) {
    await handleEmail(message, env);
  },
  async scheduled(controller, env) {
    await maintainSecurityEvents(env, controller.scheduledTime);
    await maintainBrowserNoticeMarkers(env, controller.scheduledTime);
    await env.DATABASE.prepare("DELETE FROM account_flow WHERE expiresAt<=?").bind(controller.scheduledTime).run();
    await env.DATABASE.prepare("DELETE FROM account_email_cooldown WHERE resendAt<=?").bind(controller.scheduledTime).run();
    const legacy = await env.DATABASE.prepare("SELECT userId FROM twoFactor WHERE backupCodes<>'' AND backupCodes<>'[]' LIMIT 20").all<{userId:string}>();
    if (legacy.results.length) {
      const context = await createAuth(env,new Request(env.BETTER_AUTH_URL)).$context;
      for (const row of legacy.results) await migrateRecoveryCodes(env,{context},row.userId);
    }
  },
  async queue(batch, env, _ctx) {
    if (batch.queue === "schedule-notifications") {
      await processScheduleNotificationBatch(batch, env);
      return;
    }
    console.warn(JSON.stringify({
      event: "queue.unknown",
      queue: batch.queue,
      message: "Unknown queue",
    }));
  },
} satisfies ExportedHandler<Env>;
export { CquSessionDO } from "./durable-objects/cqu-session";
export { CquLoginContainer } from "./durable-objects/cqu-login-container";
export { CquQuickloginAccountDO } from "./durable-objects/cqu-quicklogin-account";
export { CquQuickloginDeviceDO } from "./durable-objects/cqu-quicklogin-device";
export { CquSessionRecoveryWorkflow } from "./workflows/cqu-session-recovery";
// Service Binding RPC 入口:第一方子系统经 services binding(entrypoint:"AuthService")
// 调用 verifySession / getCquTicket。命名 entrypoint 随 Worker 自动暴露,auth 侧无需自绑定。
export { AuthService } from "./rpc";
