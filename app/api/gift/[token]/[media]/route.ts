import { NextResponse } from "next/server";
import { z } from "zod";
import { giftMediaPath, type GiftMedia } from "@/lib/gifts";
import { createAdminClient } from "@/lib/supabase/admin";
import { giftTokenSchema } from "@/lib/validation";

const mediaSchema = z.enum(["card", "song", "greeting"]);

const CONTENT_TYPE: Record<GiftMedia, string> = {
  card: "image/png",
  song: "audio/mpeg",
  greeting: "audio/mpeg",
};

/** Headers passed through from storage, so audio can seek (Range requests). */
const PASS_THROUGH = ["content-length", "content-range", "accept-ranges", "etag", "last-modified"];

function errorResponse(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Serves a gift's card image or audio to whoever holds the gift link. The
 * file is streamed through this route rather than redirected to storage:
 * storage paths contain the item's private id, which must never reach the
 * recipient (it would open the buyer's own page, and for anonymous gifts
 * reveal who sent it).
 */
export async function GET(request: Request, { params }: RouteContext<"/api/gift/[token]/[media]">) {
  const { token, media } = await params;
  const parsedToken = giftTokenSchema.safeParse(token);
  const parsedMedia = mediaSchema.safeParse(media);
  if (!parsedToken.success || !parsedMedia.success) return errorResponse("Not found.", 404);

  try {
    const path = await giftMediaPath(parsedToken.data, parsedMedia.data);
    if (!path) return errorResponse("This gift isn't available.", 404);

    const { data: signed, error } = await createAdminClient()
      .storage.from("generated")
      .createSignedUrl(path, 60);
    if (error || !signed) throw new Error(error?.message ?? "No signed URL returned");

    const range = request.headers.get("range");
    const upstream = await fetch(signed.signedUrl, {
      headers: range ? { Range: range } : undefined,
      cache: "no-store",
    });
    if (!upstream.ok || !upstream.body) throw new Error(`Storage returned ${upstream.status}`);

    const headers = new Headers({
      "Content-Type": CONTENT_TYPE[parsedMedia.data],
      // Private: the gift link is the key, so shared caches mustn't keep it.
      "Cache-Control": "private, max-age=300",
      "X-Robots-Tag": "noindex",
    });
    for (const name of PASS_THROUGH) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (err) {
    console.error("[gift-media] failed", parsedMedia.data, err);
    return errorResponse("This couldn't load just now. Refresh the page in a minute.", 500);
  }
}
