import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROD_API_URL } from "@simbox/shared";

const DEFAULT_WEB_URL = "https://simbox.touchtech.club";

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function apiBaseUrl(): string {
  return stripTrailingSlash(process.env.SIMBOX_API_URL ?? PROD_API_URL);
}

export function webBaseUrl(): string {
  return stripTrailingSlash(process.env.SIMBOX_WEB_URL ?? DEFAULT_WEB_URL);
}

export function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.length > 0) return join(xdg, "simbox");
  return join(homedir(), ".config", "simbox");
}

export function authPath(): string {
  return join(configDir(), "auth.json");
}

export function loadToken(): string | null {
  try {
    const raw = readFileSync(authPath(), "utf8");
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (typeof parsed.token === "string" && parsed.token.length > 0) {
      return parsed.token;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveToken(token: string): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(authPath(), JSON.stringify({ token }, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  // mode on writeFileSync only applies to new files; enforce on existing too.
  try {
    chmodSync(authPath(), 0o600);
  } catch {
    // Windows has no file modes.
  }
}

export function requireToken(): void {
  if (!loadToken()) {
    process.stderr.write("Not logged in. Run `simbox login` first.\n");
    process.exit(1);
  }
}
