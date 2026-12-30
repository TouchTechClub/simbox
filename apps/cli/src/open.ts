/** Best-effort browser open; never throws. Returns false so caller can print the URL. */
export async function openInBrowser(url: string): Promise<boolean> {
  try {
    // Loaded here because only sign-in and setup need it, and it slows every command's start.
    const { default: open } = await import("open");
    await open(url);
    return true;
  } catch {
    return false;
  }
}
