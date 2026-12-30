import type { authClient } from "./auth-client";

export type ClaimResult =
  | { phase: "signin" }
  | { phase: "confirm" }
  | { phase: "error"; message: string };

/**
 * Bind a pending device code to this browser's session so it can be approved.
 *
 * GET /device answers 200 for signed-out visitors too, but claims nothing, and
 * approving then fails with "Authentication required". Check the session first.
 */
export async function claimDeviceCode(
  client: Pick<typeof authClient, "getSession" | "device">,
  code: string,
): Promise<ClaimResult> {
  const session = await client.getSession();
  if (session.error)
    return { phase: "error", message: session.error.message ?? "Could not check your session." };
  if (!session.data) return { phase: "signin" };
  const claim = await client.device({ query: { user_code: code } });
  if (claim.error)
    return { phase: "error", message: claim.error.error_description ?? claim.error.error };
  return { phase: "confirm" };
}
