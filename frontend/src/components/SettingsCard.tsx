import { ReactNode } from "react";

interface SettingsCardProps {
  title: string;
  headingId?: string;
  description?: string;
  /** 头部右侧操作（链接/按钮），垂直居顶对齐标题。 */
  action?: ReactNode;
  children: ReactNode;
}

export default function SettingsCard({ title, headingId, description, action, children }: SettingsCardProps) {
  return (
    <section className="settings-card" aria-labelledby={headingId}>
      <div className="settings-card-header flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id={headingId} tabIndex={headingId ? -1 : undefined} className="font-semibold text-foreground">{title}</h2>
          {description && <p className="field-hint mt-1">{description}</p>}
        </div>
        {action && <div className="shrink-0 pt-0.5">{action}</div>}
      </div>
      <div className="settings-card-body">{children}</div>
    </section>
  );
}
