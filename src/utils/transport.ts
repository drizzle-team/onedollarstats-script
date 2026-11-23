// How one event reaches the collector. The order is chosen so the host page never waits on us:
//
//   payload fits a URL (≤ SAFE_GET_THRESHOLD base64 chars)
//     fetch GET ?data=…, keepalive, no-cors → sent (opaque response: resolves when the request went out)
//       └ rejected or no fetch → image beacon, same URL → onload ok / onerror failed
//   larger payload
//     navigator.sendBeacon(POST)        → queued (true means accepted by the browser, delivery is unverifiable)
//       └ false, missing or throwing → fetch POST, text/plain body, keepalive → ok / failed
//
// fetch GET and the image are the same request on the wire. The difference is that an <img> is a
// document subresource, so the page's `load` event waits for the collector's answer; fetch does not.
// keepalive lets the request outlive a navigation started by the same click.
// The GET is no-cors on purpose: with CORS mode a proxied collector that drops the ACAO header would make
// fetch reject *after* delivery, and the image fallback would then send the same event twice.
// A string body is sent as text/plain, a CORS simple request with no preflight.
export const SAFE_GET_THRESHOLD = 1500; // limit for query-string-containing URLs

export function sendPayload(collectorUrl: string, stringifiedBody: string, payloadBase64: string, onComplete: (success: boolean) => void): void {
  const hasFetch = typeof fetch === "function";

  if (payloadBase64.length <= SAFE_GET_THRESHOLD) {
    const url = `${collectorUrl}?data=${payloadBase64}`;
    const viaImage = () => {
      const img = new Image(1, 1);
      img.onload = () => onComplete(true);
      img.onerror = () => onComplete(false);
      img.src = url;
    };
    if (!hasFetch) return viaImage();
    fetch(url, { method: "GET", keepalive: true, credentials: "omit", mode: "no-cors" })
      .then(() => onComplete(true))
      .catch(viaImage); // network error, CSP connect-src, patched fetch: the image path may still be open
    return;
  }

  try {
    if (navigator.sendBeacon?.(collectorUrl, stringifiedBody)) return onComplete(true);
  } catch {} // some pages patch sendBeacon so it throws ("Illegal invocation")
  if (!hasFetch) return onComplete(false);
  fetch(collectorUrl, { method: "POST", body: stringifiedBody, keepalive: true, credentials: "omit" })
    .then((res) => onComplete(res.ok))
    .catch(() => onComplete(false));
}
