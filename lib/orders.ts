import "server-only";
import type Stripe from "stripe";
import { getStripe } from "@/lib/stripe";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkoutMetadataSchema } from "@/lib/validation";

/** Buyers can fetch a fresh download link for this long after paying (PRD A6). */
export const DOWNLOAD_WINDOW_DAYS = 30;
/** Each signed download link lasts this long (PRD A6). */
export const DOWNLOAD_LINK_TTL_SECONDS = 24 * 60 * 60;

export type OrderStatus = "pending" | "paid" | "refunded";

export type OrderSummary = {
  id: string;
  status: OrderStatus;
  kind: "product" | "card" | "lyrics" | "song_audio" | "voice_greeting";
  paid_at: string | null;
  product: { name: string; slug: string } | null;
};

type OrderTarget =
  | { kind: "product"; productId: string }
  | { kind: "card" | "lyrics" | "song_audio" | "voice_greeting"; generationId: string };

/** Records the order as pending right after the Checkout Session is created. */
export async function createPendingOrder(
  input: OrderTarget & { sessionId: string; amountPence: number; currency: string },
) {
  const { error } = await createAdminClient()
    .from("orders")
    .insert({
      stripe_session_id: input.sessionId,
      kind: input.kind,
      product_id: input.kind === "product" ? input.productId : null,
      generation_id: input.kind === "product" ? null : input.generationId,
      amount_pence: input.amountPence,
      currency: input.currency,
      status: "pending",
    });
  if (error) throw new Error(`Creating pending order failed: ${error.message}`);
}

/**
 * Marks an order paid from a verified Stripe Checkout Session.
 * Idempotent: upserts on stripe_session_id, so webhook retries are harmless.
 * Never downgrades a refunded order back to paid.
 */
export async function markOrderPaid(session: Stripe.Checkout.Session, paidAt: Date) {
  const metadata = checkoutMetadataSchema.parse(session.metadata ?? {});
  const db = createAdminClient();

  const { data: existing, error: readError } = await db
    .from("orders")
    .select("status")
    .eq("stripe_session_id", session.id)
    .maybeSingle();
  if (readError) throw new Error(`Reading order failed: ${readError.message}`);
  if (existing?.status === "refunded") return;

  const row = {
    stripe_session_id: session.id,
    email: session.customer_details?.email ?? null,
    kind: metadata.kind,
    product_id: metadata.kind === "product" ? metadata.product_id : null,
    generation_id: metadata.kind === "product" ? null : metadata.generation_id,
    amount_pence: session.amount_total ?? 0,
    tax_pence: session.total_details?.amount_tax ?? 0,
    currency: session.currency ?? "gbp",
    status: "paid" as const,
    paid_at: paidAt.toISOString(),
  };
  let { error } = await db.from("orders").upsert(row, { onConflict: "stripe_session_id" });

  // A card or song can only have one order. A clash means this payment came
  // from an older checkout for the same item (e.g. a second browser tab).
  if (error?.code === "23505" && row.generation_id) {
    if ((await resolveDuplicateCheckout(session, row.generation_id)) === "refunded") return;
    ({ error } = await db.from("orders").upsert(row, { onConflict: "stripe_session_id" }));
  }
  if (error) throw new Error(`Marking order paid failed: ${error.message}`);
}

/**
 * Another order already exists for the item this session paid for.
 * - Only pending (a newer, unpaid checkout): the payment we received wins.
 *   The pending order is removed and its checkout page closed.
 * - Already paid: this is a second payment for the same item, so it is
 *   refunded in full automatically; the customer keeps the first.
 */
async function resolveDuplicateCheckout(
  session: Stripe.Checkout.Session,
  generationId: string,
): Promise<"replaced" | "refunded"> {
  const db = createAdminClient();
  const { data: other, error } = await db
    .from("orders")
    .select("id, status, stripe_session_id")
    .eq("generation_id", generationId)
    .neq("stripe_session_id", session.id)
    .maybeSingle<{ id: string; status: OrderStatus; stripe_session_id: string }>();
  if (error) throw new Error(`Reading clashing order failed: ${error.message}`);

  if (!other || other.status === "pending") {
    if (other) {
      await expireCheckout(other.stripe_session_id);
      const { error: deleteError } = await db.from("orders").delete().eq("id", other.id).eq("status", "pending");
      if (deleteError) throw new Error(`Replacing pending order failed: ${deleteError.message}`);
    }
    return "replaced";
  }

  const paymentIntent =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  if (paymentIntent) {
    await getStripe().refunds.create(
      { payment_intent: paymentIntent, reason: "duplicate", metadata: { generation_id: generationId } },
      { idempotencyKey: `duplicate-${session.id}` },
    );
  }
  console.error("[orders] second payment for one item refunded automatically", session.id);
  return "refunded";
}

/** Closes a Stripe Checkout page if it's still open. Never throws. */
async function expireCheckout(sessionId: string): Promise<void> {
  if (sessionId.startsWith("premium:")) return;
  try {
    const s = await getStripe().checkout.sessions.retrieve(sessionId);
    if (s.status === "open") await getStripe().checkout.sessions.expire(sessionId);
  } catch (err) {
    console.warn("[orders] couldn't close checkout", sessionId, err instanceof Error ? err.message : err);
  }
}

/**
 * Before a new checkout for an item, closes earlier unfinished checkouts and
 * removes their pending orders, so nobody can pay twice or pay on a page whose
 * order no longer exists. Returns "completing" when an earlier checkout has
 * already been paid and its webhook is on the way.
 */
export async function closePendingCheckouts(generationIds: string[]): Promise<"ok" | "completing"> {
  if (!generationIds.length) return "ok";
  const db = createAdminClient();
  const { data: pending, error } = await db
    .from("orders")
    .select("id, stripe_session_id")
    .in("generation_id", generationIds)
    .eq("status", "pending");
  if (error) throw new Error(`Reading pending orders failed: ${error.message}`);

  const stripe = getStripe();
  for (const order of pending ?? []) {
    let status: Stripe.Checkout.Session.Status | null = null;
    try {
      status = (await stripe.checkout.sessions.retrieve(order.stripe_session_id)).status;
    } catch {
      status = null; // unknown to Stripe in this mode: just remove the row
    }
    if (status === "complete") return "completing";
    if (status === "open") {
      try {
        await stripe.checkout.sessions.expire(order.stripe_session_id);
      } catch {
        // It may have completed this very moment: check once more.
        const again = await stripe.checkout.sessions.retrieve(order.stripe_session_id);
        if (again.status === "complete") return "completing";
      }
    }
  }

  const { error: deleteError } = await db
    .from("orders")
    .delete()
    .in("generation_id", generationIds)
    .eq("status", "pending");
  if (deleteError) throw new Error(`Replacing old checkout failed: ${deleteError.message}`);
  return "ok";
}

/**
 * Marks the order behind a fully refunded charge as refunded: downloads,
 * gift links and add-on recordings stop, and it leaves the revenue figures.
 * Orders are keyed by Checkout Session, so the session is found from the
 * charge's payment intent. Returns false when no order matches (e.g. a
 * payment taken outside Giftpost). Idempotent.
 */
export async function markOrderRefunded(paymentIntentId: string): Promise<boolean> {
  const sessions = await getStripe().checkout.sessions.list({
    payment_intent: paymentIntentId,
    limit: 1,
  });
  const session = sessions.data[0];
  if (!session) return false;

  const { data, error } = await createAdminClient()
    .from("orders")
    .update({ status: "refunded" })
    .eq("stripe_session_id", session.id)
    .select("id");
  if (error) throw new Error(`Marking order refunded failed: ${error.message}`);
  return data.length > 0;
}

export async function getOrderBySessionId(sessionId: string): Promise<OrderSummary | null> {
  const { data, error } = await createAdminClient()
    .from("orders")
    .select("id, status, kind, paid_at, product:products(name, slug)")
    .eq("stripe_session_id", sessionId)
    .maybeSingle<OrderSummary>();
  if (error) throw new Error(`Reading order failed: ${error.message}`);
  return data;
}

export function isWithinDownloadWindow(paidAt: string | null, now = new Date()): boolean {
  if (!paidAt) return false;
  const ageMs = now.getTime() - new Date(paidAt).getTime();
  return ageMs <= DOWNLOAD_WINDOW_DAYS * 24 * 60 * 60 * 1000;
}
