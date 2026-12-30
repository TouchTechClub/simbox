import { afterAll, beforeAll, expect, test } from "bun:test";
import app from "../apps/api/src/index";
import type { Env } from "../apps/api/src/env";
import { api } from "../apps/web/src/lib/api";
import { createDb, schema } from "../packages/db/src/index";
import { WORKFLOW_SCHEMA_VERSION } from "../packages/shared/src/workflow";
import { testD1 } from "./helpers/d1";
import { fakeGithub } from "./helpers/fake-github";

// The dashboard's client against the real API routes, with only GitHub faked.
const originalFetch = globalThis.fetch;
const CREATED = 1_790_000_000;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  const { DB, KV } = await testD1();
  const env = {
    DB,
    KV,
    API_URL: "http://localhost:8787",
    APP_URL: "http://localhost:5173",
    BETTER_AUTH_SECRET: "test-only-secret-at-least-thirty-two-characters",
    GITHUB_CLIENT_ID: "test",
    GITHUB_CLIENT_SECRET: "test",
    GITHUB_APP_ID: "test",
    GITHUB_APP_PRIVATE_KEY: "unused",
    GITHUB_WEBHOOK_SECRET: "whsec-test",
  } satisfies Env;
  db = createDb(env);
  const createdAt = new Date(CREATED * 1000);
  await db.insert(schema.user).values({
    id: "user-1",
    name: "User",
    email: "user@example.com",
    login: "user",
    image: "https://example.com/avatar.png",
    createdAt,
    updatedAt: createdAt,
  });
  await db.insert(schema.session).values({
    id: "session-1",
    token: "browser-session",
    userId: "user-1",
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt,
    updatedAt: createdAt,
  });
  await db.insert(schema.account).values({
    id: "account-1",
    accountId: "11",
    providerId: "github",
    userId: "user-1",
    accessToken: "gho-user",
    createdAt,
    updatedAt: createdAt,
  });
  await KV.put(
    "gh_inst_token:7",
    JSON.stringify({ token: "installation-token", expiresAt: Date.now() / 1000 + 3600 }),
  );

  const github = fakeGithub({ fullName: "owner/test", repoId: 1 });
  github.state.pushAccess.set("gho-user", true);
  github.state.installations.set(7, ["owner/test", "owner/other"]).set(8, ["org/app"]);
  const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.github.com") return github.fetch(input, init);
    const request = new Request(input, init);
    request.headers.set("authorization", "Bearer browser-session");
    return app.fetch(request, env, context);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

test("the signed-in user", async () => {
  expect(await api.me()).toEqual({
    id: "user-1",
    githubUserId: 11,
    login: "user",
    avatarUrl: "https://example.com/avatar.png",
    createdAt: CREATED * 1000,
  });
});

test("the repository picker's list, then the connected repository", async () => {
  const repos = await api.installations();
  const common = { private: true, defaultBranch: "main" };
  expect(repos).toEqual([
    { ...common, repoId: 1, fullName: "owner/test", installationId: 7 },
    { ...common, repoId: 2, fullName: "owner/other", installationId: 7 },
    { ...common, repoId: 3, fullName: "org/app", installationId: 8 },
  ]);
  expect(await api.repoStatus()).toEqual({ connected: false, repo: null });

  await api.connectRepo({ repo_id: 1, full_name: "owner/test", installation_id: 7 });
  expect(await api.repoStatus()).toEqual({
    connected: true,
    repo: {
      ...repos[0]!,
      state: "ok",
      prUrl: null,
      createdAt: expect.any(Number),
      workflowVersion: WORKFLOW_SCHEMA_VERSION,
    },
  });
});

test("active runs and run history", async () => {
  const common = { user_id: "user-1", repo_full_name: "owner/test" };
  const now = Math.floor(Date.now() / 1000);
  const booted = { model: "pixel_8", os: "35", name: "Pixel 8", id: "emulator-5554" };
  await db.insert(schema.runs).values([
    {
      ...common,
      id: "live-run",
      gh_run_id: 42,
      state: "live",
      platform: "android",
      runner: { labels: ["ubuntu-latest"] },
      device: { model: "pixel_8" },
      booted_device: booted,
      tunnel_url: "https://run.example.com",
      daemon_token: "daemon-token",
      active_devices: 1,
      max_devices: 2,
      android_ready: 1,
      devices_ready: 1,
      created_at: now,
      live_at: now,
      expires_at: now + 3600,
    },
    {
      ...common,
      id: "ended-run",
      state: "ended",
      created_at: now - 100,
      ended_at: now - 50,
      end_reason: "idle",
    },
  ]);
  const live = {
    id: "live-run",
    ghRunId: 42,
    state: "live",
    platform: "android",
    runner: { labels: ["ubuntu-latest"] },
    device: { model: "pixel_8" },
    bootedDevice: booted,
    activeDevices: 1,
    maxDevices: 2,
    createdAt: now * 1000,
    endReason: null,
  };
  expect(await api.activeRuns()).toEqual({
    runs: [
      {
        ...live,
        tunnelUrl: "https://run.example.com",
        daemonToken: "daemon-token",
        androidReady: true,
        devicesReady: true,
        expiresAt: (now + 3600) * 1000,
      },
    ],
  });
  expect(await api.runs()).toEqual({
    runs: [
      { ...live, endedAt: null },
      {
        id: "ended-run",
        ghRunId: null,
        state: "ended",
        platform: "ios",
        runner: null,
        device: null,
        bootedDevice: null,
        activeDevices: 0,
        maxDevices: null,
        createdAt: (now - 100) * 1000,
        endedAt: (now - 50) * 1000,
        endReason: "idle",
      },
    ],
  });
});
