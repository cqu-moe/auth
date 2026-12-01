export const securityTasks = {
  email: "登录邮箱", password: "登录密码", "two-factor": "二次验证",
  "recovery-codes": "恢复码", devices: "登录设备", activity: "最近安全记录",
} as const;

export const securityPageTitles: Record<string, string> = {
  "/settings/security": "账号安全",
  ...Object.fromEntries(Object.entries(securityTasks).map(([slug, title]) => [`/settings/security/${slug}`, title])),
};
