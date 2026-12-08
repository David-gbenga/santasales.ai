import "server-only";
import { createHmac } from "node:crypto";
import { requireEnv } from "@/lib/env";
import { PREVIEW_LIMITS, PREVIEW_NETWORK_LIMIT } from "@/lib/pricing";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Keyed hash of the visitor's IP that changes daily: enough to rate-limit,
 * useless to identify anyone. No raw IPs are stored.
 */
export function visitorKey(request: Request, purpose: string): string {
  return visitorKeyFromHeaders(request.headers, purpose);
}

/** visitorKey for Server Actions, which get headers() rather than a Request. */
export function visitorKeyFromHeaders(headers: Headers, purpose: string): string {
  const ip =
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    headers.get("x-real-ip") ||
    "unknown";
  const day = new Date().toISOString().slice(0, 10);
  return createHmac("sha256", requireEnv("SUPABASE_SERVICE_ROLE_KEY"))
    .update(`${purpose}:${day}:${ip}`)
    .digest("hex");
}

/** The visitor's IP, as Vercel reports it. */
function clientIp(headers: Headers): string {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || headers.get("x-real-ip") || "unknown";
}

/** The visitor's network: IPv4 /24 or IPv6 /48 (first three groups). */
export function networkOf(ip: string): string {
  if (ip.includes(":")) return ip.toLowerCase().split(":").slice(0, 3).join(":");
  const parts = ip.split(".");
  return parts.length === 4 ? parts.slice(0, 3).join(".") : ip;
}

/** Counts one free preview against the visitor's network; false once it's over today's limit. */
export async function takeNetworkPreview(request: Request): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const key = createHmac("sha256", requireEnv("SUPABASE_SERVICE_ROLE_KEY"))
    .update(`preview-net:${day}:${networkOf(clientIp(request.headers))}`)
    .digest("hex");
  const { data, error } = await createAdminClient().rpc("order_email_take", {
    p_key: `pn:${key}`,
    p_limit: PREVIEW_NETWORK_LIMIT,
  });
  if (error) throw new Error(`Network limit check failed: ${error.message}`);
  return data === true;
}

/** Total free previews started today across the site (for the cap alert). */
export async function previewsToday(): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await createAdminClient().from("preview_usage").select("count").eq("day", today);
  if (error) return 0;
  return (data ?? []).reduce((sum, row) => sum + (row.count as number), 0);
}

/** Counts one free preview; false once the visitor or the whole site is over today's limit. */
export async function takePreview(request: Request): Promise<boolean> {
  const { data, error } = await createAdminClient().rpc("preview_take", {
    p_key: visitorKey(request, "preview"),
    p_visitor_limit: PREVIEW_LIMITS.visitorPerDay,
    p_global_limit: PREVIEW_LIMITS.globalPerDay,
  });
  if (error) throw new Error(`Preview limit check failed: ${error.message}`);
  return data === true;
}
