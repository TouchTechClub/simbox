import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { installCloudflared } from "../packages/agent/src/provision.js";

/** Install with a fake network, and a fake `tar` first on PATH. */
async function install(platform: "linux" | "darwin", replies: Array<() => Response>) {
  const dir = await mkdtemp(join(tmpdir(), "simbox-cloudflared-test-"));
  const original = {
    fetch: globalThis.fetch,
    platform: process.platform,
    PATH: Bun.env.PATH,
    RUNNER_TEMP: Bun.env.RUNNER_TEMP,
  };
  const urls: string[] = [];
  try {
    const bin = join(dir, "bin");
    await mkdir(bin);
    // Called as: tar xzf <archive> -C <dir>
    await Bun.write(join(bin, "tar"), '#!/bin/sh\ncp "$2" "$4/cloudflared"\n');
    await chmod(join(bin, "tar"), 0o755);
    Bun.env.PATH = `${bin}:${original.PATH}`;
    Bun.env.RUNNER_TEMP = dir;
    Object.defineProperty(process, "platform", { value: platform });
    globalThis.fetch = (async (url: string) => {
      urls.push(url.split("/").at(-1)!);
      return replies[urls.length - 1]!();
    }) as unknown as typeof fetch;
    const result = await installCloudflared().then(
      async (path) => ({
        content: await Bun.file(path).text(),
        executable: ((await stat(path)).mode & 0o111) !== 0,
      }),
      (error: Error) => ({ error: error.message }),
    );
    return { urls, result };
  } finally {
    globalThis.fetch = original.fetch;
    Object.defineProperty(process, "platform", { value: original.platform });
    for (const key of ["PATH", "RUNNER_TEMP"] as const) {
      if (original[key] === undefined) delete Bun.env[key];
      else Bun.env[key] = original[key];
    }
    await rm(dir, { recursive: true, force: true });
  }
}

const ok = () => new Response("binary");
const unavailable = () => new Response("", { status: 503 });
const dropped = () => {
  throw new Error("connection reset");
};
const installed = { content: "binary", executable: true };

test("cloudflared downloads one file per platform", async () => {
  expect(await install("linux", [ok])).toEqual({
    urls: ["cloudflared-linux-amd64"],
    result: installed,
  });
  expect(await install("darwin", [ok])).toEqual({
    urls: ["cloudflared-darwin-arm64.tgz"],
    result: installed,
  });
});

test("a failed cloudflared download is retried once with the same file", async () => {
  for (const failure of [unavailable, dropped]) {
    expect(await install("darwin", [failure, ok])).toEqual({
      urls: ["cloudflared-darwin-arm64.tgz", "cloudflared-darwin-arm64.tgz"],
      result: installed,
    });
    const { urls, result } = await install("linux", [failure, failure]);
    expect(urls).toHaveLength(2);
    expect(result).toMatchObject({ error: expect.stringContaining("cloudflared") });
  }
});
