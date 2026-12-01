import { CQU_SERVICES } from "../../shared/cqu-service-scopes";

/** OAuth provider 接受的普通 scope 名单。设备 scope 由 quicklogin 自行追加。 */
export const OAUTH_CLIENT_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  ...CQU_SERVICES.map((service) => service.scope),
  "cqu:ticket:any",
];

export function scopeSatisfies(scopes: string[], required: string): boolean {
  return scopes.includes(required) || scopes.includes("cqu:ticket:*");
}
