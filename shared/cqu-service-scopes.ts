// 学校服务的公开标识与展示顺序。CAS 地址由 CquSession DO 管理。
const services = [
  { id: "jwxt", label: "教务系统" },
  { id: "jxpj", label: "教学评价" },
  { id: "library", label: "图书馆" },
  { id: "card", label: "校园卡" },
  { id: "friends", label: "第二课堂" },
] as const;

export type CquServiceId = (typeof services)[number]["id"];

export function cquTicketScope(service: string) {
  return `cqu:ticket:${service}`;
}

export const CQU_SERVICES = services.map((service) => ({
  ...service,
  scope: cquTicketScope(service.id),
}));
