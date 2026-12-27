import { gzipCompress } from "@posthog/core";

// Use the same header, CRC32 and length checks as the browser SDK.
self.onmessage = async ({ data: { id, input } }: MessageEvent<{ id: number; input: string }>) => {
  const blob = await gzipCompress(input, false);
  self.postMessage({ id, blob });
};
