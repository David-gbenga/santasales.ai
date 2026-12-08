import "server-only";
import { sendEmail } from "@/lib/email";
import { seller } from "@/lib/site";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Emails the shop owner about something that needs a look (e.g. the free
 * preview cap being hit). At most once per alert name per day. Never throws.
 */
export async function alertOwner(name: string, subject: string, text: string): Promise<void> {
  try {
    const { data: first } = await createAdminClient().rpc("order_email_take", {
      p_key: `alert:${name}`.slice(0, 128),
      p_limit: 1,
    });
    if (first !== true) return;
    console.warn(`[alert] ${name}: ${subject}`);
    await sendEmail({
      to: seller.email,
      subject: `Giftpost alert: ${subject}`,
      text,
      html: `<p>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>`,
    });
  } catch (err) {
    console.error("[alert] failed", name, err);
  }
}
