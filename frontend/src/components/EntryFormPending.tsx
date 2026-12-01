import { Skeleton } from "@cqu-moe/ui";

export default function EntryFormPending({ message = "正在加载表单…" }: { message?: string }) {
  return (
    <div role="status">
      <span className="sr-only">{message}</span>
      <div aria-hidden="true" className="space-y-5">
        <Skeleton className="h-8 w-32" />
        <Skeleton className="h-4 w-16" />
        <Skeleton className="h-11 w-full" />
        <Skeleton className="h-11 w-full" />
      </div>
    </div>
  );
}
