import { PROD_API_URL } from "@simbox/shared/constants";
import type {
  ActiveRunsResponse,
  RepoStatusResponse,
  RunSummary,
  User,
} from "@simbox/shared/types";
import type { RunnerSettings, RunnerPreferences } from "@simbox/shared/runners";
import type { PreviewInventory, PreviewAccess } from "@simbox/shared/preview";

/**
 * API base URL. Same-origin is NOT assumed in prod: the API lives on
 * api.simbox.touchtech.club and the session cookie rides along via
 * credentials: "include". In dev, VITE_API_URL is empty (see .env.development)
 * so requests are relative and vite proxies them to `wrangler dev`.
 */
export const API_URL = import.meta.env.VITE_API_URL ?? PROD_API_URL;

export const GITHUB_APP_INSTALL_URL =
  import.meta.env.VITE_GITHUB_APP_INSTALL_URL ??
  "https://github.com/apps/simbox-touchtechclub/installations/new";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * On any 401 the session is gone (or never existed) — stash the current
 * location so the landing page can send the user back after re-auth, then
 * bounce to `/` (which shows the GitHub sign-in button).
 */
function handleUnauthorized(): void {
  const here = window.location.pathname + window.location.search;
  if (here !== "/" && !here.startsWith("/auth")) {
    try {
      sessionStorage.setItem("simbox_return_to", here);
    } catch {
      /* storage unavailable — fine */
    }
    window.location.href = "/";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    credentials: "include",
    ...init,
    // On a GET this header would cost a CORS preflight before every poll. Other methods
    // keep it even without a body: the preflight is what stops other sites sending them.
    headers: init?.method ? { "content-type": "application/json" } : undefined,
  });

  if (res.status === 401) {
    handleUnauthorized();
    throw new ApiError(401, "unauthorized");
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      message = body.message ?? body.error ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });

export interface InstallableRepo {
  repoId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  installationId: number;
}

interface InstallationsResponse {
  installations: Array<{
    repo_id: number;
    full_name: string;
    private: boolean;
    default_branch: string;
    installation_id: number;
  }>;
}

export const api = {
  previewDevices: (runId: string, signal?: AbortSignal) =>
    request<PreviewInventory>(`/v1/runs/${encodeURIComponent(runId)}/preview/devices`, { signal }),
  previewAccess: (runId: string, device: string, control: boolean, signal?: AbortSignal) =>
    request<PreviewAccess>(`/v1/runs/${encodeURIComponent(runId)}/preview/access`, {
      method: "POST",
      body: JSON.stringify({ device, control }),
      signal,
    }),
  me: async () => (await get<{ user: User }>("/v1/me")).user,

  installations: async (): Promise<InstallableRepo[]> =>
    (await get<InstallationsResponse>("/v1/installations")).installations.map((r) => ({
      repoId: r.repo_id,
      fullName: r.full_name,
      private: r.private,
      defaultBranch: r.default_branch,
      installationId: r.installation_id,
    })),

  connectRepo: (body: { repo_id: number; full_name: string; installation_id: number }) =>
    post<RepoStatusResponse>("/v1/repo/connect", body),
  repoStatus: () => get<RepoStatusResponse>("/v1/repo/status"),
  repairRepo: () => post<{ ok: boolean }>("/v1/repo/repair"),
  disconnectRepo: () => post<{ ok: boolean }>("/v1/repo/disconnect"),
  runnerSettings: () => get<RunnerSettings>("/v1/runners"),
  updateRunners: (scope: "account" | "repo", patch: Partial<RunnerPreferences>) =>
    post<RunnerSettings>(`/v1/runners/${scope}`, patch),

  /** Every starting, live or closing run; a platform may have several. */
  activeRuns: () => get<ActiveRunsResponse>("/v1/runs/active"),
  runs: () => get<{ runs: RunSummary[] }>("/v1/runs"),
  stopRun: (runId: string) => post<{ ok: boolean }>(`/v1/runs/${runId}/stop`),
};
