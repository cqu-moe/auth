import { canAccessAdmin } from "../../shared/user-roles";

export function hasManagementRole(role: string | undefined) {
  return role?.split(",").some(part => canAccessAdmin(part.trim())) ?? false;
}

export function passwordRemovalReason(hasPassword: boolean, hasKey: boolean, role?: string) {
  if (!hasPassword) return "尚未设置密码";
  if (hasManagementRole(role)) return "管理账号须保留密码";
  return hasKey ? null : "请先添加可独立登录的 Passkey";
}

export function securityOptions(hasPassword: boolean, keys: number, totp: boolean, role?: string) {
  const reasons = {
    change_password: hasPassword ? null : "尚未设置密码",
    delete_password: passwordRemovalReason(hasPassword, keys > 0, role),
    set_password: hasPassword ? "已有密码" : keys ? null : "请先绑定 Passkey",
    manage_recovery_codes: keys || totp ? null : "请先绑定 Passkey 或身份验证器",
  };
  const allowedActions = ["change_email", "manage_factors", "manage_devices", "view_activity"];
  const disabledReasons: Record<string, string> = {};
  for (const [action, reason] of Object.entries(reasons)) {
    if (reason) disabledReasons[action] = reason;
    else allowedActions.push(action);
  }
  return { allowedActions, disabledReasons };
}
