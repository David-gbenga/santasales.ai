// One-off: stops automatic renewal for Premium members who joined before
// Premium became non-renewing. Each live Premium subscription is set to end
// at the end of the period already paid for; nobody loses access early and
// nobody is charged again. New members are handled by the webhook
// (stopAutoRenew in lib/subscriptions.ts). Safe to run again.
//
//   node scripts/stripe-stop-auto-renew.mjs                 (dry run, reads .env)
//   node scripts/stripe-stop-auto-renew.mjs .env --apply    (makes the changes)
//   node scripts/stripe-stop-auto-renew.mjs .env.live --apply
import { readFileSync } from "node:fs";
import Stripe from "stripe";

const envFile = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? ".env";
const apply = process.argv.includes("--apply");
const env = Object.fromEntries(
  readFileSync(envFile, "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
);
const key = env.STRIPE_SECRET_KEY;
if (!key) throw new Error(`STRIPE_SECRET_KEY missing from ${envFile}`);
const stripe = new Stripe(key);
const mode = key.startsWith("sk_live_") ? "LIVE" : "test";

// Keep in step with PREMIUM_PLANS in lib/pricing.ts.
const PREMIUM_LOOKUP_KEYS = new Set(["giftpost_premium_30d", "giftpost_premium_yearly"]);

let found = 0;
let changed = 0;
for (const status of ["active", "trialing", "past_due"]) {
  for await (const sub of stripe.subscriptions.list({ status, limit: 100 })) {
    if (!sub.items.data.some((i) => PREMIUM_LOOKUP_KEYS.has(i.price.lookup_key ?? ""))) continue;
    if (sub.cancel_at_period_end || sub.cancel_at) continue;
    found++;
    const end = sub.items.data[0]?.current_period_end;
    const endText = end ? new Date(end * 1000).toISOString().slice(0, 10) : "?";
    if (apply) {
      await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
      changed++;
      console.log(`[${mode}] ${sub.id}: will end ${endText}, no more charges`);
    } else {
      console.log(`[${mode}] ${sub.id}: renews automatically on ${endText} (dry run, not changed)`);
    }
  }
}
console.log(
  apply
    ? `[${mode}] done: ${changed} subscription(s) set to end at period end.`
    : `[${mode}] dry run: ${found} subscription(s) still renew. Add --apply to stop them.`,
);
