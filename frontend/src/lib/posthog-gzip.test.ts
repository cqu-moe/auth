import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { gzipInWorker } from "./posthog-gzip";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mockWorker() {
  vi.stubGlobal("window", globalThis);
  const instance = {
    postMessage: vi.fn<(message: { id: number; input: string }) => void>(),
    terminate: vi.fn(),
    onmessage: vi.fn<(event: { data: { id: number; blob: Blob } }) => void>(),
    onerror: () => {},
  };
  vi.stubGlobal("Worker", vi.fn(function () { return instance; }));
  return instance;
}

it("shares the worker across encoders and matches out-of-order results", async () => {
  const worker = mockWorker();
  const first = gzipInWorker("snapshot");
  const second = gzipInWorker("request");
  expect(Worker).toHaveBeenCalledOnce();
  const [[a], [b]] = worker.postMessage.mock.calls;
  const blob = new Blob(["request"]);
  worker.onmessage({ data: { id: b.id, blob } });
  expect(await second).toBe(blob);
  expect(worker.terminate).not.toHaveBeenCalled();
  worker.onmessage({ data: { id: a.id, blob: new Blob(["snapshot"]) } });
  expect(await (await first)?.text()).toBe("snapshot");
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("does not send newer jobs back to the main thread when one times out", async () => {
  vi.useFakeTimers();
  const worker = mockWorker();
  const slow = gzipInWorker("slow");
  vi.advanceTimersByTime(4000);
  const recent = gzipInWorker("recent");
  vi.advanceTimersByTime(1000);
  expect(await slow).toBeNull();
  expect(worker.terminate).not.toHaveBeenCalled();
  const [[a], [b]] = worker.postMessage.mock.calls;
  worker.onmessage({ data: { id: a.id, blob: new Blob(["late"]) } });
  const blob = new Blob(["recent"]);
  worker.onmessage({ data: { id: b.id, blob } });
  expect(await recent).toBe(blob);
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("returns control to the SDK if workers are blocked, fail to load or stall", async () => {
  vi.useFakeTimers();
  const worker = mockWorker();
  const pending = [gzipInWorker("one"), gzipInWorker("two")];
  worker.onerror();
  expect(await Promise.all(pending)).toEqual([null, null]);
  const stalled = gzipInWorker("three");
  vi.runAllTimers();
  expect(await stalled).toBeNull();
  expect(worker.terminate).toHaveBeenCalledTimes(2);
  vi.stubGlobal("Worker", undefined);
  expect(await gzipInWorker("four")).toBeNull();
});

it("round-trips UTF-8 and rejects a gzip stream with a corrupt CRC", async () => {
  const scope = {
    postMessage: vi.fn<(result: { id: number; blob: Blob | null }) => void>(),
    onmessage: vi.fn<(event: MessageEvent) => Promise<void>>(),
  };
  vi.stubGlobal("self", scope);
  await import("./posthog-gzip.worker");
  const input = "录制".repeat(65536);
  const event = new MessageEvent("message", { data: { id: 1, input } });
  await scope.onmessage(event);
  const [{ blob }] = scope.postMessage.mock.calls[0];
  expect(gunzipSync(new Uint8Array(await blob!.arrayBuffer())).toString()).toBe(input);

  const corrupt = gzipSync(input);
  corrupt[corrupt.length - 8] ^= 1;
  vi.stubGlobal("CompressionStream", class extends TransformStream {
    constructor() {
      super({ transform: (_, controller) => controller.enqueue(corrupt) });
    }
  });
  await scope.onmessage(event);
  expect(scope.postMessage).toHaveBeenLastCalledWith({ id: 1, blob: null });
});
