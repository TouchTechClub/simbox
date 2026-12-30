import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DevicePlatform, PublicRun, RunSummary } from "../packages/shared/src/index.js";
import { sessionName, writeRemoteProfile, type ConnectInfo } from "../apps/cli/src/connect.js";
import { remoteArgs, replayNotice, shouldReplay } from "../apps/cli/src/remote.js";
import {
  connect,
  connectForArgs,
  pickRun,
  platformFlag,
  targetPlatform,
  waitForRemote,
  waitForRun,
  type RunsDeps,
} from "../apps/cli/src/runs.js";
import {
  SIM_RUNTIME_TIMEOUT_MS,
  SIM_TIMEOUT_MS,
  simRequest,
  simTimeoutMessage,
} from "../apps/cli/src/commands.js";
import {
  api,
  ApiRequestError,
  friendlyError,
  steadyPoll,
  UnreachableError,
} from "../apps/cli/src/client.js";

const info = {
  runId: "run-1",
  tunnelUrl: "https://old.example",
  daemonToken: "secret",
  expiresAt: null,
};

function run(platform: DevicePlatform, patch: Partial<PublicRun> = {}): PublicRun {
  return {
    id: `${platform}-run`,
    ghRunId: 1,
    state: "live",
    platform,
    runner: null,
    device: null,
    bootedDevice: null,
    tunnelUrl: `https://${platform}.example`,
    daemonToken: `${platform}-token`,
    activeDevices: 0,
    maxDevices: 1,
    androidReady: platform === "android",
    devicesReady: true,
    createdAt: 1,
    expiresAt: null,
    endReason: null,
    ...patch,
  };
}

const endpoint = (r: PublicRun): ConnectInfo => ({
  runId: r.id,
  tunnelUrl: r.tunnelUrl!,
  daemonToken: r.daemonToken!,
  expiresAt: r.expiresAt,
});

/** In-memory API, cache and runner health for routing tests. */
function fakes(
  options: {
    active?: PublicRun[] | (() => PublicRun[]);
    history?: RunSummary[];
    cache?: Partial<Record<DevicePlatform, ConnectInfo>>;
    healthy?: (info: ConnectInfo) => boolean;
    pinned?: string;
  } = {},
) {
  const cache = { ...options.cache };
  const calls = {
    active: 0,
    probes: [] as string[],
    writes: [] as string[],
    clears: [] as string[],
  };
  const deps: RunsDeps = {
    activeRuns: async () => {
      calls.active++;
      return typeof options.active === "function" ? options.active() : (options.active ?? []);
    },
    history: async () => options.history ?? [],
    probe: async (target) => {
      calls.probes.push(target.tunnelUrl);
      return options.healthy?.(target) ?? true;
    },
    readCache: (platform) => cache[platform] ?? null,
    writeCache: (platform, target) => {
      calls.writes.push(platform);
      cache[platform] = target;
    },
    clearCache: (platform) => {
      calls.clears.push(platform);
      delete cache[platform];
    },
    pause: async () => {},
    pinned: () => options.pinned,
  };
  return { deps, calls, cache };
}

describe("platform routing", () => {
  test("--platform is read in both forms, only before a positional separator", () => {
    expect(platformFlag(["open", "app", "--platform", "android"])).toBe("android");
    expect(platformFlag(["snapshot", "--platform=ios"])).toBe("ios");
    expect(platformFlag(["open", "--", "--platform", "android"])).toBeUndefined();
    expect(platformFlag(["devices"])).toBeUndefined();
    expect(() => platformFlag(["devices", "--platform", "macos"])).toThrow("ios or android");
    expect(() => platformFlag(["devices", "--platform=ios", "--platform", "android"])).toThrow(
      "once",
    );
  });

  test("explicit platform wins, else the only active run; two active runs name both", () => {
    const both = [run("ios"), run("android", { state: "booting" })];
    expect(targetPlatform("android", both)).toBe("android");
    expect(targetPlatform(undefined, [run("android")])).toBe("android");
    expect(() => targetPlatform(undefined, [])).toThrow("No active run");
    let message = "";
    try {
      targetPlatform(undefined, both);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("iOS (run ios-run, live)");
    expect(message).toContain("Android (run android-run, booting)");
    expect(message).toContain("--platform");
  });

  test("an iOS cache never serves an Android command", async () => {
    const ios = run("ios");
    const { deps, calls } = fakes({ active: [ios], cache: { ios: endpoint(ios) } });
    await expect(connectForArgs(["open", "app", "--platform", "android"], deps)).rejects.toThrow(
      "No active Android run",
    );
    expect(calls.probes).toEqual([]);
    expect(calls.clears).toEqual(["android"]);
  });

  test("one reachable cached platform skips the API; two caches ask the API", async () => {
    const ios = run("ios");
    const android = run("android");
    const one = fakes({ active: [ios, android], cache: { ios: endpoint(ios) } });
    expect(await connectForArgs(["snapshot"], one.deps)).toEqual({
      platform: "ios",
      info: endpoint(ios),
    });
    expect(one.calls.active).toBe(0);

    const two = fakes({
      active: [ios, android],
      cache: { ios: endpoint(ios), android: endpoint(android) },
    });
    await expect(connectForArgs(["snapshot"], two.deps)).rejects.toThrow(
      "iOS and Android runs are active",
    );
    expect(
      (await connectForArgs(["snapshot", "--platform=android"], two.deps)).info.tunnelUrl,
    ).toBe("https://android.example");
  });

  test("several runs of a platform: this agent's held run, never another agent's", async () => {
    const mine = run("ios", { id: "mine", held: true, tunnelUrl: "https://mine.example" });
    const other = run("ios", { id: "other", tunnelUrl: "https://other.example" });
    expect(pickRun("ios", [other, mine])?.id).toBe("mine");
    expect(pickRun("ios", [other])?.id).toBe("other");
    expect(pickRun("ios", [run("android")])).toBeNull();
    // A closing run is not a candidate.
    expect(pickRun("ios", [other, run("ios", { id: "old", state: "closing" })])?.id).toBe("other");
    expect(() => pickRun("ios", [other, run("ios", { id: "third" })])).toThrow(
      "2 iOS runs are active (other, third) and none is this agent's",
    );
    // SIMBOX_RUN pins a run, and must name one of this platform.
    expect(pickRun("ios", [mine, other], "other")?.id).toBe("other");
    expect(() => pickRun("ios", [mine, other], "missing")).toThrow("SIMBOX_RUN=missing");
    expect(() => pickRun("android", [mine, run("android")], "mine")).toThrow(
      "not an active Android",
    );
    // The agent's runs decide the platform when both are active.
    expect(targetPlatform(undefined, [mine, run("android")])).toBe("ios");

    const { deps } = fakes({ active: [other, mine] });
    expect((await connectForArgs(["snapshot"], deps)).info.tunnelUrl).toBe("https://mine.example");
    const pinned = fakes({
      active: [other, mine],
      pinned: "other",
      cache: { ios: endpoint(mine) },
    });
    // A cache for another run never serves a pinned shell.
    expect((await connectForArgs(["snapshot"], pinned.deps)).info.tunnelUrl).toBe(
      "https://other.example",
    );
  });

  test("an unreachable cache falls back to the API and is replaced", async () => {
    const android = run("android", { tunnelUrl: "https://new.example" });
    const { deps, calls, cache } = fakes({
      active: [android],
      cache: { android: { ...endpoint(android), tunnelUrl: "https://stale.example" } },
      healthy: (target) => target.tunnelUrl !== "https://stale.example",
    });
    const result = await connect("android", { deps });
    expect(result.tunnelUrl).toBe("https://new.example");
    expect(calls.writes).toEqual(["android"]);
    expect(cache.android?.tunnelUrl).toBe("https://new.example");
  });

  test("connect waits for devicesReady without sending device commands", async () => {
    let polls = 0;
    const { deps } = fakes({
      active: () => [run("android", { devicesReady: ++polls >= 3, androidReady: false })],
    });
    await connect("android", { deps });
    expect(polls).toBe(3);
  });
});

describe("waiting for a run", () => {
  const wait = (deps: RunsDeps, timeoutMs = 60_000) =>
    waitForRun("android-run", { timeoutMs, timeoutMessage: "never came online", deps });

  test("follows the run by id, not whichever run is current on another platform", async () => {
    const states: string[] = [];
    let polls = 0;
    const { deps } = fakes({
      active: () => [
        run("ios"),
        run("android", polls++ < 2 ? { state: "booting", tunnelUrl: null } : {}),
      ],
    });
    const result = await waitForRun("android-run", {
      timeoutMs: 60_000,
      timeoutMessage: "never",
      onUpdate: (current) => states.push(current.state),
      deps,
    });
    expect(result.run.platform).toBe("android");
    expect(result.info.tunnelUrl).toBe("https://android.example");
    expect(states).toEqual(["booting", "booting", "live"]);
  });

  test("rides out a brief API outage, but not a long one or a real refusal", async () => {
    let polls = 0;
    const flaky = fakes({
      active: () => {
        if (++polls === 2) throw new UnreachableError("no answer");
        if (polls === 3) throw new ApiRequestError(502, "http_502", "Bad gateway");
        return [run("android", polls < 4 ? { state: "booting", tunnelUrl: null } : {})];
      },
    });
    expect((await wait(flaky.deps)).run.state).toBe("live");

    let clock = 0;
    const down = steadyPoll(
      async () => {
        throw new UnreachableError("still down");
      },
      () => clock,
    );
    expect(await down()).toBeNull();
    clock = 119_000;
    expect(await down()).toBeNull();
    clock = 120_000;
    await expect(down()).rejects.toThrow("still down");

    const refused = steadyPoll(async () => {
      throw new ApiRequestError(401, "unauthorized", "Run `simbox login`.");
    });
    await expect(refused()).rejects.toThrow("simbox login");
  });

  test("fails fast with the run's endReason when it ends during startup", async () => {
    const ended = fakes({
      active: [run("ios")],
      history: [
        {
          ...run("android", { state: "failed" }),
          endedAt: 2,
          endReason: "KVM unavailable",
        } as RunSummary,
      ],
    });
    await expect(wait(ended.deps)).rejects.toThrow(/failed .*KVM unavailable/);
    const closing = fakes({
      active: [run("android", { state: "closing", endReason: "user stop" })],
    });
    await expect(wait(closing.deps)).rejects.toThrow("user stop");
    const missing = fakes({ active: [] });
    await expect(wait(missing.deps)).rejects.toThrow("no longer active");
  });

  test("bounded: a live run whose devices never boot says so; otherwise the caller's message", async () => {
    const live = fakes({ active: [run("android", { devicesReady: false, androidReady: false })] });
    await expect(wait(live.deps, 0)).rejects.toThrow("No device command was sent");
    const queued = fakes({ active: [run("android", { state: "queued", tunnelUrl: null })] });
    await expect(wait(queued.deps, 0)).rejects.toThrow("never came online");
  });

  test("older APIs without devicesReady fall back to androidReady (iOS: live)", async () => {
    const legacy = fakes({
      active: [run("android", { devicesReady: undefined as never, androidReady: true })],
    });
    expect((await wait(legacy.deps)).run.id).toBe("android-run");
    const notYet = fakes({
      active: [run("android", { devicesReady: undefined as never, androidReady: false })],
    });
    await expect(wait(notYet.deps, 0)).rejects.toThrow("did not finish booting");
  });
});

describe("sim flags", () => {
  test("device flags require --platform and are validated before any API call", () => {
    expect(() => simRequest({ device: "iPhone 16 Pro" })).toThrow("--platform");
    expect(() => simRequest({ os: "18.4" })).toThrow("--os");
    expect(() => simRequest({ platform: "android", os: "18.4b" })).toThrow("API level");
    expect(() => simRequest({ platform: "android", xcode: "27.1" })).toThrow("iOS");
    expect(() => simRequest({ platform: "ios", device: "iPhone 16", foldable: true })).toThrow(
      "either",
    );
    expect(simRequest({ platform: "ios", device: "iPhone 16 Pro", os: "latest" })).toMatchObject({
      platform: "ios",
      device: { model: "iPhone 16 Pro", os: "latest" },
      timeoutMs: SIM_TIMEOUT_MS,
    });
    expect(simRequest({}).device).toBeUndefined();
  });

  test("runtime downloads get a longer budget and the message states it", () => {
    expect(simRequest({ platform: "ios", foldable: true }).timeoutMs).toBe(SIM_RUNTIME_TIMEOUT_MS);
    expect(simRequest({ platform: "ios", xcode: "27.1" }).timeoutMs).toBe(SIM_RUNTIME_TIMEOUT_MS);
    expect(simRequest({ platform: "android", foldable: true }).timeoutMs).toBe(SIM_TIMEOUT_MS);
    expect(simTimeoutMessage(SIM_TIMEOUT_MS)).toContain("within 25 minutes");
    expect(simTimeoutMessage(SIM_RUNTIME_TIMEOUT_MS)).toContain("within 45 minutes");
  });
});

describe("API client", () => {
  test("requests time out instead of hanging", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = ((_url: unknown, init: RequestInit) =>
      new Promise((_resolve, reject) =>
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
      )) as typeof fetch;
    try {
      await expect(api("/v1/runs/active", { auth: false, timeoutMs: 20 })).rejects.toThrow(
        "did not answer within",
      );
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a 403 shows the API's reason; only a 401 asks to log in again", async () => {
    const original = globalThis.fetch;
    const answer = (status: number) => {
      globalThis.fetch = (async () =>
        Response.json(
          { error: "repo_forbidden", message: "You need push access to o/r." },
          { status },
        )) as unknown as typeof fetch;
      return api("/v1/workflow", { auth: false });
    };
    try {
      await expect(answer(403)).rejects.toThrow("You need push access to o/r.");
      await expect(answer(401)).rejects.toThrow("simbox login");
    } finally {
      globalThis.fetch = original;
    }
  });

  test("new error codes map to actionable hints", () => {
    expect(friendlyError(new ApiRequestError(409, "platform_busy", "Busy.")).message).toContain(
      "simbox stop --platform",
    );
    expect(
      friendlyError(new ApiRequestError(409, "workflow_needs_repair", "Old workflow.")).message,
    ).toContain("simbox repair");
    expect(friendlyError(new ApiRequestError(400, "invalid_device", "No.")).message).toContain(
      "simbox devices list",
    );
  });
});

describe("remote commands", () => {
  test("startup timeout, session and profile are stable across tunnel URLs", () => {
    const oldArgs = remoteArgs(
      ["open", "com.apple.Preferences", "--device", "iPhone"],
      info,
      "/state",
      "/profiles/run-1.json",
      undefined,
    );
    const nextArgs = remoteArgs(
      ["open", "com.apple.Preferences", "--device", "iPhone"],
      { ...info, tunnelUrl: "https://new.example" },
      "/state",
      "/profiles/run-1.json",
      undefined,
    );
    expect(oldArgs).toContain("300000");
    expect(oldArgs).toContain("simbox-run-1");
    expect(nextArgs).toEqual(oldArgs);
    expect(oldArgs.slice(-4)).toEqual([
      "--state-dir",
      "/state",
      "--remote-config",
      "/profiles/run-1.json",
    ]);
    expect(oldArgs.join(" ")).not.toContain("secret");
  });
  test("the run's profile is Simlock's tenant-scoped proxy profile, readable only by its owner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "simbox-profile-"));
    try {
      const path = writeRemoteProfile({ ...info, tunnelUrl: "https://r-1.example/" }, dir);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        clientId: "51b0c51b0c51b0c5",
        daemonAuthToken: info.daemonToken,
        daemonBaseUrl: "https://r-1.example/v1/agent-device",
        daemonTransport: "http",
        leaseProvider: "proxy",
        runId: "run-1",
        sessionIsolation: "tenant",
        tenant: "simbox",
      });
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("agents sharing a run get their own session, so their own Simlock lease", () => {
    const a = remoteArgs(["snapshot"], info, "/state", "/p.json", "aaaaaaaa1111");
    const b = remoteArgs(["snapshot"], info, "/state", "/p.json", "bbbbbbbb2222");
    expect(a).toContain("simbox-run-1-aaaaaaaa");
    expect(b).toContain("simbox-run-1-bbbbbbbb");
    expect(sessionName("run-1")).toBe("simbox-run-1");
  });
  test("routing flags are inserted before a positional separator", () => {
    const args = remoteArgs(["open", "--", "--some-app"], info, "/state", "/p.json");
    expect(args.indexOf("--remote-config")).toBeLessThan(args.indexOf("--"));
    expect(args.at(-1)).toBe("--some-app");
  });
  test("explicit timeout/session respected; taps are not assigned startup budgets", () => {
    const args = remoteArgs(
      ["open", "app", "--timeout", "420000", "--session=other"],
      info,
      "/state",
      "/p.json",
    );
    expect(args.filter((arg) => arg === "--timeout")).toHaveLength(1);
    expect(args).not.toContain("300000");
    expect(args).not.toContain("simbox-run-1");
    expect(remoteArgs(["press", "@e1"], info, "/state", "/p.json")).not.toContain("--timeout");
  });
  test("a snapshot gets the startup budget: a lease's first iOS snapshot starts XCTest", () => {
    const args = remoteArgs(["snapshot", "-i"], info, "/state", "/p.json");
    expect(args.slice(0, 4)).toEqual(["snapshot", "-i", "--timeout", "300000"]);
  });
  test("an orientation gets the startup budget: a lease's first iOS rotation outlasted 90s", () => {
    const args = remoteArgs(["orientation", "landscape-left"], info, "/state", "/p.json");
    expect(args.slice(0, 4)).toEqual(["orientation", "landscape-left", "--timeout", "300000"]);
  });
  test("a retry after the client's own timeout says so instead of blaming the tunnel", () => {
    expect(replayNotice("orientation", "Error: Daemon request timed out", 1)).toBe(
      "`orientation` timed out; retrying (1/2).\n",
    );
    expect(replayNotice("snapshot", "Remote daemon is unavailable", 2)).toBe(
      "Tunnel dropped during `snapshot`; retrying (2/2).\n",
    );
  });
  test("readiness waits for the newly registered tunnel without replaying commands", async () => {
    const probes: string[] = [];
    const result = await waitForRemote(info, {
      probe: async (current) => {
        probes.push(current.tunnelUrl);
        return current.tunnelUrl === "https://new.example";
      },
      refresh: async () => ({ ...info, tunnelUrl: "https://new.example" }),
      pause: async () => {},
    });
    expect(result.tunnelUrl).toBe("https://new.example");
    expect(probes).toEqual(["https://old.example", "https://new.example"]);
  });
  test("readiness does not silently switch to another run", async () => {
    await expect(
      waitForRemote(info, {
        probe: async () => false,
        refresh: async () => ({ ...info, runId: "replacement" }),
      }),
    ).rejects.toThrow("ended or was replaced");
  });
  test("readiness has a bounded failure with a useful error", async () => {
    await expect(
      waitForRemote(info, {
        timeoutMs: 0,
        probe: async () => false,
        refresh: async () => info,
        pause: async () => {},
      }),
    ).rejects.toThrow("No device command was sent");
  });
  test("exec replays only read-only or absolute commands, and only after a transport drop", () => {
    const dropped = "Error (COMMAND_FAILED): Remote daemon is unavailable";
    expect(shouldReplay(["devices", "--platform", "ios"], 1, dropped)).toBe(true);
    expect(shouldReplay(["fold", "closed"], 1, "Daemon request timed out")).toBe(true);
    expect(shouldReplay(["orientation", "landscape-left"], 1, "fetch failed")).toBe(true);
    expect(shouldReplay(["snapshot", "-i"], 1, "Failed to read daemon response")).toBe(true);
    // Actions may already have run on the device: never replay them.
    for (const command of ["click", "type", "fill", "install", "open", "press"])
      expect(shouldReplay([command, "@e1"], 1, dropped)).toBe(false);
    // Real command failures are reported, not retried.
    expect(shouldReplay(["fold", "closed"], 1, "UNSUPPORTED_OPERATION single-panel-device")).toBe(
      false,
    );
    expect(shouldReplay(["devices"], 0, dropped)).toBe(false);
  });
});
