import { expect, test } from "bun:test";
import { Miniflare } from "miniflare";

/** Newest date this miniflare supports. From 2026-03-17 on, binary messages default to Blob. */
const COMPATIBILITY_DATE = "2026-08-06";

test("the Workers runtime relays a device's binary messages to the panel", async () => {
  const build = await Bun.build({
    entrypoints: [new URL("../apps/api/src/preview-ticket.ts", import.meta.url).pathname],
    format: "esm",
  });
  const mf = new Miniflare({
    compatibilityDate: COMPATIBILITY_DATE,
    modules: [
      {
        type: "ESModule",
        path: "worker.js",
        contents: `import { bridgePreviewSockets } from "./bridge.js";
export default { fetch() {
  const [client, server] = Object.values(new WebSocketPair());
  const [upstream, device] = Object.values(new WebSocketPair());
  server.accept(); upstream.accept(); device.accept();
  bridgePreviewSockets(server, upstream, true);
  device.send(new Uint8Array([0x83]));
  device.send(new Uint8Array([0x82, 7]));
  return new Response(null, { status: 101, webSocket: client });
} };`,
      },
      { type: "ESModule", path: "bridge.js", contents: await build.outputs[0]!.text() },
    ],
  });
  try {
    const response = await mf.dispatchFetch("http://localhost/", {
      headers: { upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const received: unknown[] = [];
    const both = new Promise<void>((resolve) => {
      socket.addEventListener("message", (event) => {
        received.push(
          typeof event.data === "string"
            ? JSON.parse(event.data)
            : [...new Uint8Array(event.data as ArrayBuffer)],
        );
        if (received.length === 2) resolve();
      });
    });
    socket.accept();
    await Promise.race([both, Bun.sleep(3_000)]);
    expect(received).toEqual([{ type: "ready", control: true }, [0x82, 7]]);
  } finally {
    await mf.dispose();
  }
}, 15_000);
