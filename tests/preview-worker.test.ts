import { expect, test } from "bun:test";

/** Newest date this miniflare supports. From 2026-03-17 on, binary messages default to Blob. */
const COMPATIBILITY_DATE = "2026-08-06";

const WORKER = `import { bridgePreviewSockets } from "./bridge.js";
export default { fetch() {
  const [client, server] = Object.values(new WebSocketPair());
  const [upstream, device] = Object.values(new WebSocketPair());
  server.accept(); upstream.accept(); device.accept();
  bridgePreviewSockets(server, upstream, true);
  device.send(new Uint8Array([0x83]));
  device.send(new Uint8Array([0x82, 7]));
  return new Response(null, { status: 101, webSocket: client });
} };`;

/** Miniflare's WebSockets hang under Bun 1.3, so Node drives it. Prints what the panel receives. */
const DRIVER = `
const { Miniflare } = require("miniflare");
const { bridge, worker, date } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
(async () => {
  const mf = new Miniflare({ compatibilityDate: date, modules: [
    { type: "ESModule", path: "worker.js", contents: worker },
    { type: "ESModule", path: "bridge.js", contents: bridge },
  ] });
  const { webSocket } = await mf.dispatchFetch("http://localhost/", { headers: { upgrade: "websocket" } });
  const received = [];
  await new Promise((resolve) => {
    setTimeout(resolve, 3000);
    webSocket.addEventListener("message", ({ data }) => {
      received.push(typeof data === "string" ? JSON.parse(data) : [...new Uint8Array(data)]);
      if (received.length === 2) resolve();
    });
    webSocket.accept();
  });
  await mf.dispose();
  process.stdout.write(JSON.stringify(received), () => process.exit(0));
})();`;

test("the Workers runtime relays a device's binary messages to the panel", async () => {
  // A separate process: Bun.build in here breaks module resolution for later tests on Bun 1.3.
  const root = new URL("..", import.meta.url).pathname;
  const build = Bun.spawn(
    [process.execPath, "build", "apps/api/src/preview-ticket.ts", "--format=esm"],
    { cwd: root, stderr: "inherit" },
  );
  const input = {
    bridge: await new Response(build.stdout).text(),
    worker: WORKER,
    date: COMPATIBILITY_DATE,
  };
  const node = Bun.spawn(["node", "-e", DRIVER], {
    cwd: root,
    stdin: new Blob([JSON.stringify(input)]),
    stderr: "inherit",
  });
  expect(JSON.parse(await new Response(node.stdout).text())).toEqual([
    { type: "ready", control: true },
    [0x82, 7],
  ]);
}, 15_000);
