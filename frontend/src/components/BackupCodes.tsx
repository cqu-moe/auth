import { useState } from "react";
import { Button, Checkbox } from "@cqu-moe/ui";
import { Download } from "lucide-react";
import { createBackupCodesDownload } from "../lib/two-factor";

export function BackupCodes({ codes, onComplete }: { codes: string[]; onComplete: () => void }) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [copied, setCopied] = useState(false);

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
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section aria-labelledby="backup-codes-heading">
      <h2 id="backup-codes-heading" className="text-base font-semibold text-foreground">保存备用恢复码</h2>
      <p className="mt-1 text-sm text-muted-foreground">每个恢复码只能使用一次。请将它们保存在安全的位置。</p>
      <div className="mt-4 grid grid-cols-1 gap-2 rounded-lg border border-border bg-muted p-3 font-mono text-sm text-foreground sm:grid-cols-2">
        {codes.map((code) => <code key={code} className="break-all">{code}</code>)}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" onClick={downloadAll}>
          <Download aria-hidden="true" />
          下载恢复码
        </Button>
        <Button type="button" variant="outline" onClick={() => void copyAll()}>
          {copied ? "已复制" : "复制全部"}
        </Button>
      </div>
      <label className="mt-4 flex items-start gap-2 text-sm text-foreground">
        <Checkbox
          checked={acknowledged}
          onCheckedChange={(checked) => setAcknowledged(checked === true)}
        />
        <span>我已保存这些恢复码，知道关闭此页面后将无法再次查看。</span>
      </label>
      <Button type="button" disabled={!acknowledged} onClick={onComplete} className="mt-4">
        完成设置
      </Button>
    </section>
  );
}

