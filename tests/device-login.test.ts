import { afterEach, expect, test } from "bun:test";
import app from "../apps/api/src/index";
import type { Env } from "../apps/api/src/env";
import { pollDeviceToken, startDeviceFlow } from "../apps/cli/src/client";
import { API_URL } from "../apps/web/src/lib/api";
import { claimDeviceCode } from "../apps/web/src/lib/device-claim";
import { createDb, schema } from "../packages/db/src/index";
import { testD1 } from "./helpers/d1";

const APP_URL = "http://localhost:5173";
const originalFetch = globalThis.fetch;
// The better-auth client captures fetch when it is created, so hand it one that
// follows whatever each test installs and can never reach the live API.
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  if (globalThis.fetch === originalFetch) throw new Error("test reached the real network");
  return globalThis.fetch(input, init);
}) as typeof fetch;
const { authClient } = await import("../apps/web/src/lib/auth-client");
globalThis.fetch = originalFetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** The real CLI and web clients against the real API; `browser.token` signs the browser in. */
async function setup() {
  const { DB, KV } = await testD1();
  const env = {
    DB,
    KV,
    API_URL,
    APP_URL,
    BETTER_AUTH_SECRET: "test-only-secret-at-least-thirty-two-characters",
    GITHUB_CLIENT_ID: "test",
    GITHUB_CLIENT_SECRET: "test",
    GITHUB_APP_ID: "test",
    GITHUB_APP_PRIVATE_KEY: "unused",
    GITHUB_WEBHOOK_SECRET: "whsec-test",
  } satisfies Env;
  const db = createDb(env);
  const now = new Date();
  await db.insert(schema.user).values({
    id: "user-1",
    name: "User",
    email: "user@example.com",
    login: "user",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.session).values({
    id: "session-1",
    token: "browser-session",
    userId: "user-1",
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: now,
    updatedAt: now,
  });
  const browser = { token: null as string | null };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.headers.get("user-agent") !== "simbox-cli") {
      request.headers.set("origin", APP_URL);
      if (browser.token) request.headers.set("authorization", `Bearer ${browser.token}`);
    }
    return app.fetch(request, env);
  }) as typeof fetch;
  return browser;
}

test("a signed-out browser is asked to sign in, then can approve the same CLI login", async () => {
  const browser = await setup();
  const flow = await startDeviceFlow();

  expect(await claimDeviceCode(authClient, flow.user_code)).toEqual({ phase: "signin" });

  browser.token = "browser-session";
  expect(await claimDeviceCode(authClient, flow.user_code)).toEqual({ phase: "confirm" });
  const approved = await authClient.device.approve({ userCode: flow.user_code });
  expect(approved.error).toBeNull();
  expect(await pollDeviceToken(flow.device_code)).toMatchObject({ ok: true });
});

// Issue #13: looking the code up works signed out, which used to show Approve.
test("the API lets a signed-out browser look a code up but not approve it", async () => {
  await setup();
  const flow = await startDeviceFlow();
  const lookup = await authClient.device({ query: { user_code: flow.user_code } });
  expect(lookup.error).toBeNull();
  const approved = await authClient.device.approve({ userCode: flow.user_code });
  expect(approved.error).toMatchObject({
    status: 401,
    error_description: "Authentication required",
  });
});

test("an unknown code is reported, not offered for approval", async () => {
  const browser = await setup();
  browser.token = "browser-session";
  expect(await claimDeviceCode(authClient, "NOPENOPE")).toMatchObject({ phase: "error" });
});
