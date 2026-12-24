import type { ReactNode } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@cqu-moe/ui";
import "./InvitationTable.css";

export function InvitationTable({ children }: { children: ReactNode }) {
  return (
    <div className="admin-invitations">
      <Table className="invite-table" aria-label="注册邀请">
        <TableHeader className="invite-header">
          <TableRow>
            <TableHead scope="col" className="text-left">邀请码</TableHead>
            <TableHead scope="col" className="text-left">状态</TableHead>
            <TableHead scope="col" className="text-left">权益</TableHead>
            <TableHead scope="col" className="text-left">过期时间</TableHead>
            <TableHead scope="col" className="text-left">使用情况</TableHead>
            <TableHead scope="col" className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="invite-body">{children}</TableBody>
      </Table>
    </div>
  );
}

export function InvitationRow({ code, status, preset, expires, user, userLabel = "使用人", actions }: {
  code: ReactNode;
  status: ReactNode;
  preset: ReactNode;
  expires: ReactNode;
  user?: ReactNode;
  userLabel?: string;
  actions?: ReactNode;
}) {
  return (
    <TableRow className="invite-row">
      <TableCell className="invite-code">{code}</TableCell>
      <TableCell className="invite-status">{status}</TableCell>
      <TableCell className="invite-detail text-xs text-muted-foreground">
        <span className="invite-label" aria-hidden="true">权益</span>{preset}
      </TableCell>
      <TableCell className="invite-detail text-xs text-muted-foreground">
        <span className="invite-label" aria-hidden="true">到期</span>{expires}
      </TableCell>
      <TableCell className={`invite-detail text-xs text-muted-foreground ${user ? "" : "invite-empty"}`}>
        <span className="invite-label" aria-hidden="true">{userLabel}</span>{user ?? "—"}
      </TableCell>
      <TableCell className={actions ? "invite-actions" : "invite-empty"}>
        {actions && <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>}
      </TableCell>
    </TableRow>
  );
}
