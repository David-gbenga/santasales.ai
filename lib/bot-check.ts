import "server-only";

/**
 * Cloudflare Turnstile check for free previews (security review, Dec 2026).
 * Off until TURNSTILE_SECRET_KEY and NEXT_PUBLIC_TURNSTILE_SITE_KEY are set,
 * so the site works the same before the keys exist.
 */
export function botCheckEnabled(): boolean {
  return Boolean(process.env.TURNSTILE_SECRET_KEY && process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY);
}

/** True when the token from the browser passes Cloudflare's check (or the check is off). */
export async function verifyBotCheck(token: string | undefined, request: Request): Promise<boolean> {
  if (!botCheckEnabled()) return true;
  if (!token) return false;
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        secret: process.env.TURNSTILE_SECRET_KEY!,
        response: token,
        ...(ip ? { remoteip: ip } : {}),
      }),
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    const result: { success?: boolean; "error-codes"?: string[] } = await res.json();
    if (!result.success) console.warn("[bot-check] failed", result["error-codes"]?.join(",") ?? res.status);
    return result.success === true;
  } catch (err) {
    // Cloudflare unreachable: let the visitor through rather than block real
    // customers; the per-visitor, per-network and daily caps still apply.
    console.error("[bot-check] verification unavailable", err instanceof Error ? err.message : err);
    return true;
  }
}
