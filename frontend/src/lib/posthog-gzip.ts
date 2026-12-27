import workerUrl from "./posthog-gzip.worker.ts?url";

// Share one worker for simultaneous chunks. Return null to run the original
// SDK path if the browser blocks workers or compression fails.
let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, (blob: Blob | null) => void>();

function failPending() {
  for (const finish of pending.values()) finish(null);
}

export function gzipInWorker(input: string): Promise<Blob | null> {
  return new Promise(resolve => {
    const id = nextId++;
    const timer = window.setTimeout(() => pending.get(id)?.(null), 5000);
    pending.set(id, blob => {
      window.clearTimeout(timer);
      pending.delete(id);
      if (!pending.size) {
        worker?.terminate();
        worker = undefined;
      }
      resolve(blob);
    });
    try {
      if (!worker) {
        worker = new Worker(workerUrl, { type: "module" });
        worker.onmessage = ({ data }: MessageEvent<{ id: number; blob: Blob | null }>) => {
          pending.get(data.id)?.(data.blob);
        };
        worker.onerror = failPending;
        worker.onmessageerror = failPending;
      }
      worker.postMessage({ id, input });
    } catch {
      failPending();
    }
  });
}
