"use client";

/**
 * Gets a Cloudflare Turnstile token in the browser, just before a free
 * preview starts. Returns undefined when the check isn't switched on
 * (no NEXT_PUBLIC_TURNSTILE_SITE_KEY), or if it can't load: the server then
 * decides (it refuses only when the check is on and the token is missing).
 */
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type Turnstile = {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  execute: (widgetId: string) => void;
  remove: (widgetId: string) => void;
};

let scriptPromise: Promise<Turnstile | null> | null = null;

function loadTurnstile(): Promise<Turnstile | null> {
  scriptPromise ??= new Promise((resolve) => {
    const existing = (window as unknown as { turnstile?: Turnstile }).turnstile;
    if (existing) return resolve(existing);
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => resolve((window as unknown as { turnstile?: Turnstile }).turnstile ?? null);
    script.onerror = () => {
      scriptPromise = null;
      resolve(null);
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export async function getBotCheckToken(): Promise<string | undefined> {
  if (!SITE_KEY) return undefined;
  const turnstile = await loadTurnstile();
  if (!turnstile) return undefined;

  return new Promise((resolve) => {
    // Invisible in most cases; Cloudflare only shows a box if it needs to.
    const holder = document.createElement("div");
    holder.style.cssText = "position:fixed;bottom:88px;right:16px;z-index:60";
    document.body.appendChild(holder);
    let widgetId = "";
    const finish = (token?: string) => {
      window.clearTimeout(timer);
      try {
        if (widgetId) turnstile.remove(widgetId);
      } catch {
        // already gone
      }
      holder.remove();
      resolve(token);
    };
    const timer = window.setTimeout(() => finish(undefined), 20_000);
    widgetId = turnstile.render(holder, {
      sitekey: SITE_KEY,
      action: "preview",
      appearance: "interaction-only",
      execution: "execute",
      callback: (token: string) => finish(token),
      "error-callback": () => finish(undefined),
      "timeout-callback": () => finish(undefined),
    });
    turnstile.execute(widgetId);
  });
}
