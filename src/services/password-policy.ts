import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { passwordIsCompromised } from "./pwned-passwords";

export async function checkNewPassword(ctx: Pick<GenericEndpointContext, "context">, password: string) {
  if (Array.from(password).length < 15)
    throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_SHORT", message: "新密码至少需要 15 个字符" });
  if (password.length > ctx.context.password.config.maxPasswordLength)
    throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_LONG", message: "新密码过长" });
  if (await passwordIsCompromised(password))
    throw new APIError("BAD_REQUEST", {
      code: "PASSWORD_COMPROMISED",
      message: "该密码已出现在泄露库中，请更换密码",
    });
}
