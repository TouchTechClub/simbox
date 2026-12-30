import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { needsUploadRelay, startUploadRelay } from "../apps/cli/src/upload-relay.js";

const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

/**
 * A run's tunnel that refuses big bodies, in front of a daemon that takes an
 * upload in ranges, as agent-device 0.21 does.
 */
async function tunnel(limit: number, failures: number[] = []) {
  let stored = Buffer.alloc(0);
  let size = 0;
  let puts = 0;
  const bodies: number[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (body.length > limit) return res.writeHead(413).end("<html>too large</html>");
      if (req.url === "/v1/agent-device/upload/preflight") {
        size = (JSON.parse(body.toString()) as { sizeBytes: number }).sizeBytes;
        const url = `http://${req.headers.host}/v1/agent-device/upload/direct/u1`;
        const ticket = JSON.stringify({ ok: true, uploadId: "u1", upload: { url, headers: {} } });
        // Cloudflare compresses for a client that allows it.
        if (!/gzip/.test(String(req.headers["accept-encoding"]))) return res.end(ticket);
        return res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(ticket));
      }
      if (req.url === "/v1/agent-device/upload/direct/u1") {
        bodies.push(body.length);
        const range = /^bytes (\d+)-/.exec(String(req.headers["content-range"]));
        if (Number(range?.[1]) === stored.length) stored = Buffer.concat([stored, body]);
        // The piece arrived but its answer was lost, so it will be sent again.
        if (failures.includes(++puts)) return res.writeHead(502).end();
        if (stored.length === size) return res.end("ok");
        return res.writeHead(308, { "x-upload-offset": String(stored.length) }).end();
      }
      res.end(JSON.stringify({ path: req.url, token: req.headers.authorization, body: `${body}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/agent-device`;
  return { url, bodies, stored: () => stored };
}

async function relayTo(url: string, pieceBytes: number) {
  const relay = await startUploadRelay(url, pieceBytes);
  closers.push(relay.close);
  return relay.baseUrl;
}

/** What agent-device does: send the rest of the file, and on 308 resume from the offset. */
async function upload(baseUrl: string, file: Buffer): Promise<number> {
  const asked = await fetch(`${baseUrl}/upload/preflight`, {
    method: "POST",
    body: JSON.stringify({ sizeBytes: file.length }),
  });
  const ticket = (await asked.json()) as { upload: { url: string } };
  expect(ticket.upload.url.startsWith(baseUrl)).toBe(true);
  for (let offset = 0; ;) {
    const answer = await put(ticket.upload.url, file, offset);
    if (answer.statusCode !== 308) return answer.statusCode!;
    const next = Number(answer.headers["x-upload-offset"]);
    expect(next).toBeGreaterThan(offset);
    offset = next;
  }
}

function put(url: string, file: Buffer, offset: number): Promise<IncomingMessage> {
  const range = `bytes ${offset}-${file.length - 1}/${file.length}`;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: "PUT",
      headers: offset ? { "content-range": range, "content-length": file.length - offset } : {},
    });
    req.on("response", (res) => resolve(res.resume())).on("error", reject);
    req.end(file.subarray(offset));
  });
}

const file = Buffer.from(Array.from({ length: 250_000 }, (_, i) => i % 251));

test("an app over the tunnel's limit arrives whole, in pieces", async () => {
  const run = await tunnel(100_000);
  expect(await upload(await relayTo(run.url, 80_000), file)).toBe(200);
  expect(run.bodies).toEqual([80_000, 80_000, 80_000, 10_000]);
  expect(run.stored().equals(file)).toBe(true);
});

test("a piece whose answer was lost is sent again without doubling it", async () => {
  const run = await tunnel(100_000, [2]);
  expect(await upload(await relayTo(run.url, 80_000), file)).toBe(200);
  expect(run.bodies).toHaveLength(5);
  expect(run.stored().equals(file)).toBe(true);
});

test("other requests pass through, and a refused one says why", async () => {
  const run = await tunnel(100);
  const baseUrl = await relayTo(run.url, 50);
  const rpc = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: { authorization: "Bearer t" },
    body: "hello",
  });
  expect(await rpc.json()).toEqual({
    path: "/v1/agent-device/rpc",
    token: "Bearer t",
    body: "hello",
  });
  const refused = await fetch(`${baseUrl}/upload`, { method: "POST", body: "x".repeat(200) });
  expect(refused.status).toBe(413);
  expect(await refused.text()).toContain("100 MB limit");
});

test("only an install of a big app goes through the relay", () => {
  const dir = mkdtempSync(join(tmpdir(), "simbox-upload-"));
  const apk = join(dir, "app.apk");
  const bundle = join(dir, "App.app");
  writeFileSync(apk, "x".repeat(20));
  mkdirSync(join(bundle, "Frameworks"), { recursive: true });
  writeFileSync(join(bundle, "App"), "x".repeat(8));
  writeFileSync(join(bundle, "Frameworks", "lib"), "x".repeat(8));
  expect(needsUploadRelay(["install", "com.example", apk, "--platform", "android"], 10)).toBe(true);
  expect(needsUploadRelay(["install", bundle], 10)).toBe(true);
  expect(needsUploadRelay(["install", apk], 100)).toBe(false);
  expect(needsUploadRelay(["open", apk], 10)).toBe(false);
  expect(needsUploadRelay(["install", join(dir, "missing.apk")], 10)).toBe(false);
});
