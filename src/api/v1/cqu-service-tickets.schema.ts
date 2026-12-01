import { z } from "@hono/zod-openapi";
import { CQU_SERVICES } from "../../../shared/cqu-service-scopes";

export const TicketTargetSchema = z.union([
  z.strictObject({ service: z.enum(CQU_SERVICES.map((service) => service.id)) }),
  z.strictObject({ serviceUrl: z.string().min(1) }),
]);
