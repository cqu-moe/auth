import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { paths } from "../../../shared/api-types.generated";
import { securityRequest, SecurityRequestError } from "./security-request";

type ReadProblem = { id: string; message: string; terminal: boolean; code?: string };
type FlowIdentity = { flowId: string; stage: string };
export type ResendResponse = paths["/api/v1/auth/flows/{flowId}/resend"]["post"]["responses"][200]["content"]["application/json"];

export function useAccountFlowState<T extends FlowIdentity>(initial: T | null = null) {
  const [flow, setSnapshot] = useState(initial);
  const pending = useRef<{ id: string } | null>(null);

  const readFlow = useCallback(async (id: string) => {
    const read = { id };
    pending.current = read;
    try {
      const { data } = await securityRequest<{ data: T }>("flows/" + encodeURIComponent(id));
      if (pending.current === read) return data;
    } catch (error) {
      if (pending.current === read) throw error;
    } finally {
      if (pending.current === read) pending.current = null;
    }
  }, []);

  const updateFlow = useCallback((id: string, update: T | ((current: T | null) => T | null)) => {
    // A read started before a successful write may still return the previous stage.
    if (pending.current?.id === id) pending.current = null;
    setSnapshot(update);
  }, []);
  const setFlow = useCallback((snapshot: T) => updateFlow(snapshot.flowId, snapshot), [updateFlow]);

  function onResent(receipt: ResendResponse["data"]) {
    updateFlow(receipt.flowId, current => current?.flowId === receipt.flowId && current.stage === receipt.stage
      ? { ...current, emailSent: receipt.emailSent, resendAt: receipt.resendAt, expiresAt: receipt.expiresAt }
      : current);
  }
  return { flow, setFlow, readFlow, onResent };
}

export function useAccountFlowStatus<T extends FlowIdentity>(
  id: string | null,
  onStatus?: (flow: T, signal: AbortSignal) => void,
  initial?: T,
) {
  const { flow, setFlow, readFlow, onResent } = useAccountFlowState(initial);
  const [problem, setProblem] = useState<ReadProblem | null>(null);
  const receive = useEffectEvent((data: T, signal: AbortSignal) => onStatus?.(data, signal));
  useEffect(() => {
    setProblem(null);
    if (!id) return;
    const flowId = id;
    const lifecycle = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let delay = 3000;
    async function refresh() {
      let snapshot: T | undefined;
      try {
        snapshot = await readFlow(flowId);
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
      if (!snapshot) {
        timer = setTimeout(refresh, delay);
        return;
      }
      setProblem(null);
      setFlow(snapshot);
      receive(snapshot, lifecycle.signal);
      delay = 3000;
      if (snapshot.stage.startsWith("awaiting_")) timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => {
      lifecycle.abort();
      clearTimeout(timer);
    };
  }, [id, readFlow, setFlow]);
  return { flow: flow?.flowId === id ? flow : null, setFlow, onResent, readProblem: problem?.id === id ? problem : null };
}
