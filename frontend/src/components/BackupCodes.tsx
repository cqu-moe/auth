import { useState } from "react";
import { Button, Checkbox } from "@cqu-moe/ui";
import { Download } from "lucide-react";
import { createBackupCodesDownload } from "../lib/two-factor";

export function BackupCodes({ codes, onComplete }: { codes: string[]; onComplete: () => void }) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");

  const downloadAll = () => {
    const { filename, content } = createBackupCodesDownload(codes);
    const objectUrl = URL.createObjectURL(
      new Blob([content], { type: "text/plain;charset=utf-8" })
    );
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;

    try {
      document.body.appendChild(anchor);
      anchor.click();
    } finally {
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    }
  };

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopyState("copied");
    } catch {
      setCopyState("error");
    }
  };

  return (
    <section className="grid max-w-lg gap-4" aria-labelledby="backup-codes-heading">
      <div>
        <h2 id="backup-codes-heading">保存备用恢复码</h2>
        <p className="field-hint">每个恢复码只能使用一次，请保存在安全的位置。</p>
      </div>
      <div className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 rounded-md border border-border bg-muted p-4 font-mono text-sm text-foreground max-sm:grid-cols-1">
        {codes.map((code) => <code key={code} className="break-all">{code}</code>)}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={downloadAll}>
          <Download aria-hidden="true" />
          下载恢复码
        </Button>
        <Button type="button" variant="outline" onClick={() => void copyAll()}>
          {copyState === "copied" ? "已复制" : "复制全部"}
        </Button>
      </div>
      {copyState === "error" && <p role="alert" className="field-error">复制失败，请下载恢复码或手动保存。</p>}
      <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2 text-sm leading-relaxed">
        <Checkbox
          checked={acknowledged}
          onCheckedChange={(checked) => setAcknowledged(checked === true)}
        />
        <span>我已保存这些恢复码，知道关闭此页面后将无法再次查看。</span>
      </label>
      <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
        <Button type="button" disabled={!acknowledged} onClick={onComplete}>
          完成设置
        </Button>
      </div>
    </section>
  );
}
