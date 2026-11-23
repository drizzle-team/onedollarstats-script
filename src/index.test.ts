// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// jsdom serves http://localhost:3000, so devmode + hostname are needed for events to go out
const sent: string[] = [];
const originalPushState = history.pushState;

beforeEach(() => {
  vi.resetModules(); // fresh tracker singleton per test
  sent.length = 0;
  history.replaceState(null, "", "/home");
  // isClient() treats the jsdom UA as a server
  Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh) Chrome/120.0 Safari/537.36", configurable: true });
  vi.stubGlobal("DEBUG_SCRIPT_URL", "about:blank"); // esbuild --define in real builds
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (cb(0), 0));
  // Primary transport is fetch GET ?data=<base64>; the Image stub covers the fallback path
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      sent.push(JSON.parse(atob(url.split("?data=")[1]!)).u);
      return Promise.resolve({ ok: true });
    })
  );
  vi.stubGlobal(
    "Image",
    class {
      set src(value: string) {
        sent.push(JSON.parse(atob(value.split("?data=")[1]!)).u);
      }
    }
  );
});

afterEach(() => {
  // Each test's tracker wraps pushState; unwrap so they don't stack
  history.pushState = originalPushState;
  vi.unstubAllGlobals();
});

const start = async (rules: { excludePages?: string[]; includePages?: string[] }) => {
  const { configure } = await import("./index");
  configure({ devmode: true, hostname: "example.com", ...rules });
};
const go = (...paths: string[]) => paths.forEach((p) => history.pushState(null, "", p));

test("A → excluded B → A counts A twice", async () => {
  await start({ excludePages: ["/settings"] });
  go("/settings", "/home");
  expect(sent).toEqual(["https://example.com/home", "https://example.com/home"]);
});

test("A → B outside includePages → A counts A twice", async () => {
  await start({ includePages: ["/home"] });
  go("/about", "/home");
  expect(sent).toEqual(["https://example.com/home", "https://example.com/home"]);
});

test("pushState to the same tracked page is still deduped", async () => {
  await start({ excludePages: ["/settings"] });
  go("/home", "/home");
  expect(sent).toEqual(["https://example.com/home"]);
});

test("excluded pages send nothing", async () => {
  await start({ excludePages: ["/settings/*"] });
  go("/settings/profile", "/settings/billing");
  expect(sent).toEqual(["https://example.com/home"]);
});

test("image fallback after a fetch failure keeps the original ts, not the retry time", async () => {
  const images: Array<{ src: string; onload?: () => void; onerror?: () => void }> = [];
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      onload?: () => void;
      onerror?: () => void;
      constructor() {
        images.push(this);
      }
    }
  );
  let rejectFetch: (err: Error) => void = () => {};
  const fetchMock = vi.fn(() => new Promise<never>((_, reject) => (rejectFetch = reject)));
  vi.stubGlobal("fetch", fetchMock);
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

  try {
    await start({});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const fetchUrl = (fetchMock.mock.calls[0] as unknown as [string])[0];
    expect(JSON.parse(atob(fetchUrl.split("?data=")[1]!)).e[0].ts).toBe(1_700_000_000_000);
    expect(images).toHaveLength(0);

    // fetch fails later, e.g. blocked by CSP connect-src or a network error
    nowSpy.mockReturnValue(1_700_000_005_000);
    rejectFetch(new TypeError("Failed to fetch"));
    await Promise.resolve();
    await Promise.resolve();

    expect(images).toHaveLength(1);
    expect(images[0]!.src).toBe(fetchUrl);
    expect(JSON.parse(atob(images[0]!.src.split("?data=")[1]!)).e[0].ts).toBe(1_700_000_000_000);
  } finally {
    nowSpy.mockRestore();
  }
});

test("oversized payload goes to sendBeacon first, then fetch POST when sendBeacon refuses", async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  const sendBeacon = vi.fn().mockReturnValue(true);
  Object.defineProperty(navigator, "sendBeacon", { value: sendBeacon, configurable: true });
  // > 1500 base64 chars once encoded
  const bigProps = { blob: "x".repeat(1400) };

  try {
    await start({});
    const { event } = await import("./index");
    fetchMock.mockClear();

    event("Big", bigProps);
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sendBeacon.mock.calls[0]![1]).e[0].p.blob).toHaveLength(1400);
    expect(fetchMock).not.toHaveBeenCalled();

    sendBeacon.mockReturnValue(false); // e.g. keepalive quota full
    event("Big2", bigProps);
    expect(sendBeacon).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain("?data=");
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    expect(init.headers).toBeUndefined(); // string body => text/plain, no CORS preflight
    expect(JSON.parse(init.body as string).e[0].t).toBe("Big2");
  } finally {
    delete (navigator as { sendBeacon?: unknown }).sendBeacon;
  }
});
