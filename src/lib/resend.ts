import { Resend } from "resend";

export function createResendClient(dedicatedKey: string) {
  // The SDK otherwise reads the legacy RESEND_API_KEY from the process.
  if (!dedicatedKey) throw new Error("Missing dedicated Resend API key");
  return new Resend(dedicatedKey);
}
