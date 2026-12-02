import { useEffect, useEffectEvent, useState } from "react";
import { securityRequest, SecurityRequestError } from "./security-request";

type ReadProblem = { id: string; message: string; terminal: boolean; code?: string };

export function useAccountFlowStatus<T extends { stage: string }>(
  id: string | null,
  onStatus: (flow: T, signal: AbortSignal) => void,
) {
  const [problem, setProblem] = useState<ReadProblem | null>(null);
  const receive = useEffectEvent(onStatus);
  useEffect(() => {
    setProblem(null);
    if (!id) return;
    const flowId = id;
    const path = "flows/" + encodeURIComponent(flowId);
    const lifecycle = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let delay = 3000;
    async function refresh() {
      let flow: T;
      try {
        flow = (await securityRequest<{ data: T }>(path)).data;
      } catch (error) {
        if (lifecycle.signal.aborted) return;
        const status = error instanceof SecurityRequestError ? error.status : undefined;
        const retry = error instanceof TypeError || status === 408 || status === 429 || (status !== undefined && status >= 500);
        setProblem({
          id: flowId,
          code: error instanceof SecurityRequestError ? error.code : undefined,
          message: retry ? "暂时无法读取申请，正在自动重试…" : error instanceof Error ? error.message : "无法读取申请",
          terminal: !retry,
        });
        if (retry) {
          timer = setTimeout(refresh, delay);
          delay = Math.min(delay * 2, 30000);
        }
        return;
      }
      if (lifecycle.signal.aborted) return;
      setProblem(null);
      receive(flow, lifecycle.signal);
      delay = 3000;
      if (flow.stage.startsWith("awaiting_")) timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => {
      lifecycle.abort();
      clearTimeout(timer);
    };
  }, [id]);
  return problem?.id === id ? problem : null;
}
