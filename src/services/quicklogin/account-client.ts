import type { RegistrationRequest } from "../../../shared/quicklogin-protocol-v3";
import type { Env } from "../../types";
import type {
  DeviceAuthority,
  DeviceAccountView,
  DeviceGrantView,
  DeviceList,
  DeviceMetadata,
  DeviceRecord,
  ErrorCode,
  GrantRecord,
  HeartbeatInput,
  QuotaApply,
  QuotaPreview,
} from "./contracts";

type AccountOperation =
  | "v3_registration" | "v3_resume_ticket" | "v3_device"
  | "watch_password_reset" | "sync_password_reset"
  | "create_pending_grant"
  | "activate_grant"
  | "register_device"
  | "set_device_enabled"
  | "set_master_enabled"
  | "revoke_device"
  | "revoke_all_grants"
  | "get_device_authority"
  | "assert_grant"
  | "list_devices"
  | "heartbeat"
  | "notify_binding_changed"
  | "initialize_policy"
  | "preview_quota"
  | "apply_quota";

export class QuickloginAccountClientError extends Error {
  readonly preview?: QuotaPreview;

  constructor(
    public readonly code: ErrorCode,
    message: string = code,
    preview?: QuotaPreview
  ) {
    super(message);
    this.name = "QuickloginAccountClientError";
    this.preview = preview;
  }
}

export class QuickloginAccountClient {
  constructor(private readonly env: Env) {}

  private async call<T>(
    userId: string,
    operation: AccountOperation,
    payload: Record<string, unknown>
  ): Promise<T> {
    const id = this.env.CQU_QUICKLOGIN_ACCOUNT.idFromName(userId);
    const response = await this.env.CQU_QUICKLOGIN_ACCOUNT.get(id).fetch(
      "http://quicklogin.internal/account",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operation, ownerUserId: userId, payload }),
      }
    );
    const body = await response.json<{
      result?: T;
      error?: { code: ErrorCode; message: string };
      preview?: QuotaPreview;
    }>();
    if (!response.ok || body.error) {
      const error = body.error ?? {
        code: "TEMPORARY_UNAVAILABLE" as const,
        message: "TEMPORARY_UNAVAILABLE",
      };
      throw new QuickloginAccountClientError(
        error.code,
        error.message,
        body.preview
      );
    }
    return body.result as T;
  }

  registerV3(userId: string, grantId: string, input: RegistrationRequest): Promise<DeviceRecord> { return this.call(userId, "v3_registration", { grantId, input }); }
  resumeTicket(userId: string, deviceId: string): Promise<{ resumeTicket: string; deviceId: string; expiresAt: number }> { return this.call(userId, "v3_resume_ticket", { deviceId }); }
  deviceV3(userId: string, deviceId: string, advanceRevision = false): Promise<DeviceAccountView> {
    return this.call(userId, "v3_device", { deviceId, advanceRevision });
  }

  heartbeatV3(userId: string, deviceId: string, grantId: string, input: HeartbeatInput, ip: string | null): Promise<DeviceAccountView> {
    return this.call(userId, "heartbeat", { deviceId, grantId, input, ip, now: Date.now() });
  }

  createPendingGrant(
    userId: string,
    clientId: string,
    now: number
  ): Promise<GrantRecord> {
    return this.call(userId, "create_pending_grant", { clientId, now });
  }

  activateGrant(
    userId: string,
    grantId: string,
    now: number
  ): Promise<GrantRecord> {
    return this.call(userId, "activate_grant", { grantId, now });
  }

  registerDevice(
    userId: string,
    grantId: string,
    metadata: DeviceMetadata
  ): Promise<DeviceRecord> {
    return this.call(userId, "register_device", { grantId, metadata });
  }

  setDeviceEnabled(
    userId: string,
    deviceId: string,
    enabled: boolean,
    expectedGeneration?: number
  ): Promise<DeviceAuthority> {
    return this.call(userId, "set_device_enabled", { deviceId, enabled, expectedGeneration });
  }

  setMasterEnabled(
    userId: string,
    enabled: boolean
  ): Promise<DeviceList> {
    return this.call(userId, "set_master_enabled", { enabled });
  }

  async revokeDevice(
    userId: string,
    deviceId: string,
    now: number
  ): Promise<void> {
    await this.call(userId, "revoke_device", { deviceId, now });
  }

  getDeviceAuthority(
    userId: string,
    deviceId: string
  ): Promise<DeviceAuthority> {
    return this.call(userId, "get_device_authority", { deviceId });
  }

  async watchPasswordReset(userId: string, expiresAt: number): Promise<void> {
    await this.call(userId, "watch_password_reset", { expiresAt });
  }

  async syncPasswordReset(userId: string): Promise<void> {
    await this.call(userId, "sync_password_reset", {});
  }

  async revokeAllGrants(userId: string): Promise<void> {
    await this.call(userId, "revoke_all_grants", { now: Date.now() });
  }

  assertGrant(
    userId: string,
    grantId: string,
    clientId: string
  ): Promise<GrantRecord & { device?: DeviceGrantView }> {
    return this.call(userId, "assert_grant", { grantId, clientId });
  }

  listDevices(userId: string, now: number): Promise<DeviceList> {
    return this.call(userId, "list_devices", { now });
  }

  async heartbeat(
    userId: string,
    deviceId: string,
    input: HeartbeatInput,
    ip: string | null,
    now: number
  ): Promise<void> {
    await this.call(userId, "heartbeat", { deviceId, input, ip, now });
  }

  async notifyBindingChanged(userId: string, bindingRevision?: number): Promise<void> {
    await this.call(userId, "notify_binding_changed", { bindingRevision });
  }

  async getQuickloginTicketEligibility(userId: string): Promise<{
    masterEnabled: boolean;
    deviceLimit: number;
  }> {
    const list = await this.listDevices(userId, Date.now());
    return {
      masterEnabled: list.masterEnabled,
      deviceLimit: list.deviceLimit,
    };
  }

  async initializeQuickloginPolicy(
    userId: string,
    input: { migrationId: string; deviceLimit: number; masterEnabled: boolean }
  ): Promise<void> {
    await this.call(userId, "initialize_policy", { input });
  }

  previewQuota(
    userId: string,
    limit: number,
    now: number
  ): Promise<QuotaPreview> {
    return this.call(userId, "preview_quota", { limit, now });
  }

  applyQuota(
    userId: string,
    input: QuotaApply,
    now: number
  ): Promise<DeviceList> {
    return this.call(userId, "apply_quota", { input, now });
  }
}
