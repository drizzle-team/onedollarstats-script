import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type MutableRefObject,
  type ReactNode
} from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import { usePathname, useSegments } from 'expo-router';

export type ExpoAnalyticsConfig = {
  hostname: string;
  collectorUrl?: string;
  excludePages?: string[];
  includePages?: string[];
  autocollect?: boolean;
  devmode?: boolean;
  collapseDynamicRoutes?: boolean;
};

type InternalConfig = {
  hostname: string;
  collectorUrl: string;
  autocollect: boolean;
  devmode: boolean;
  collapseDynamicRoutes: boolean;
  excludePages?: string[];
  includePages?: string[];
};

// TODO(page-scope): restore when page-scope detection is designed.
/*
type OverrideSource = 'hook' | 'component';
type Override = { realPath: string; customPath: string; source: OverrideSource } | null;
type PropsOverride =
  | { realPath: string; props: Record<string, string>; source: OverrideSource }
  | null;
*/

type ContextValue = {
  config: InternalConfig;
  // Last pageview sent (normalised path), shared by autocollect and manual view() for dedup
  lastPathRef: MutableRefObject<string | null>;
  // TODO(page-scope): restore when page-scope detection is designed.
  // overrideRef: MutableRefObject<Override>;
  // propsOverrideRef: MutableRefObject<PropsOverride>;
};

const Context = createContext<ContextValue | null>(null);

// TODO(page-scope): restore when page-scope detection is designed.
/*
function resolvePath(pathname: string, overrideRef: MutableRefObject<Override>): string {
  const o = overrideRef.current;
  return o && o.realPath === pathname ? o.customPath : pathname;
}

function resolveProps(
  pathname: string,
  propsOverrideRef: MutableRefObject<PropsOverride>
): Record<string, string> | undefined {
  const o = propsOverrideRef.current;
  return o && o.realPath === pathname ? o.props : undefined;
}

function mergeProps(
  screenProps: Record<string, string> | undefined,
  explicitProps: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!screenProps && !explicitProps) return undefined;
  if (!screenProps) return explicitProps;
  if (!explicitProps) return screenProps;
  return { ...screenProps, ...explicitProps };
}
*/

function mergeConfig(config: ExpoAnalyticsConfig): InternalConfig {
  return {
    hostname: config.hostname,
    collectorUrl: config.collectorUrl ?? 'https://collector.onedollarstats.com/events',
    autocollect: config.autocollect ?? true,
    // Only honoured in development, so a release build can't send debug events
    devmode: isDevEnvironment() ? (config.devmode ?? false) : false,
    collapseDynamicRoutes: config.collapseDynamicRoutes ?? true,
    excludePages: config.excludePages,
    includePages: config.includePages
  };
}

// Groups like (tabs) aren't part of the URL
function isGroupSegment(segment: string): boolean {
  return /^\(.+\)$/.test(segment);
}

// Segments keep the file names, so /profile/abc becomes /profile/[id]
function collapsePath(segments: readonly string[]): string {
  const visible = segments.filter(s => !isGroupSegment(s));
  if (visible.length === 0) return '/';
  return '/' + visible.join('/');
}

function useTrackedPath(config: InternalConfig): string {
  const pathname = usePathname();
  const segments = useSegments();
  return config.collapseDynamicRoutes ? collapsePath(segments as readonly string[]) : pathname;
}

function isWebLocalhost(): boolean {
  if (Platform.OS !== 'web') return false;
  if (typeof window === 'undefined' || !window.location) return false;
  const { hostname, protocol } = window.location;
  return (
    // localhost, 127.x.x.x, [::1]
    /^localhost$|^127(\.[0-9]+){0,2}\.[0-9]+$|^\[::1?\]$/.test(hostname) &&
    (protocol === 'http:' || protocol === 'https:')
  );
}

// Dev bundle (Metro sets __DEV__, native and web) or Expo web on localhost
function isDevEnvironment(): boolean {
  return (typeof __DEV__ !== 'undefined' && __DEV__ === true) || isWebLocalhost();
}

function useRequiredContext(caller: string): ContextValue {
  const ctx = useContext(Context);
  if (!ctx) {
    throw new Error(
      `[onedollarstats] ${caller} must be used inside <OneDollarStatsProvider>. ` +
        `Wrap your root layout with the provider.`
    );
  }
  return ctx;
}

export type OneDollarStatsProviderProps = {
  config: ExpoAnalyticsConfig;
  children: ReactNode;
};

export function OneDollarStatsProvider({ config, children }: OneDollarStatsProviderProps) {
  // Fields, not `config`: an inline config object is new on every render
  const merged = useMemo(
    () => mergeConfig(config),
    [
      config.hostname,
      config.collectorUrl,
      config.autocollect,
      config.devmode,
      config.collapseDynamicRoutes,
      config.excludePages,
      config.includePages
    ]
  );

  const lastPathRef = useRef<string | null>(null);
  // For the AppState handler, which only re-subscribes on config changes
  const currentPathRef = useRef<string | null>(null);
  // TODO(page-scope): restore when page-scope detection is designed.
  // const overrideRef = useRef<Override>(null);
  // const propsOverrideRef = useRef<PropsOverride>(null);
  const announcedRef = useRef(false);
  const trackedPath = useTrackedPath(merged);

  // Once per mount, not on every config change
  useEffect(() => {
    if (announcedRef.current) return;
    if (isDevEnvironment()) {
      console.log(
        merged.devmode
          ? `[onedollarstats]\nOneDollarStats connected! Tracking ${isWebLocalhost() ? 'localhost' : 'this dev build'} as ${merged.hostname}`
          : `[onedollarstats]\nDevelopment detected: events are not sent. Set devmode: true to test tracking.`
      );
    }
    announcedRef.current = true;
  }, [merged.devmode, merged.hostname]);

  useEffect(() => {
    currentPathRef.current = trackedPath;
    if (!merged.autocollect) return;
    if (isExcluded(trackedPath, merged)) {
      // Forget the last page, or A → excluded → A would look like a duplicate
      lastPathRef.current = null;
      return;
    }
    // Re-renders, /profile/a → /profile/b (same template) and a manual view() of this screen aren't new views
    const page = normalizePath(trackedPath);
    if (lastPathRef.current === page) return;
    lastPathRef.current = page;
    send('PageView', trackedPath, merged);
  }, [trackedPath, merged]);

  useEffect(() => {
    // Count only returns from the background. iOS also flips to inactive and back
    // for Face ID, permission prompts and Control Center.
    // currentState, not 'active': this re-subscribes on config changes, maybe while backgrounded.
    let wasInBackground = AppState.currentState === 'background';
    const handler = (state: AppStateStatus) => {
      if (state === 'background') {
        wasInBackground = true;
        return;
      }
      if (state !== 'active' || !wasInBackground) return;
      wasInBackground = false;
      if (!merged.autocollect) return;
      // The screen the user is on now, not the last tracked one (that's stale on excluded screens)
      const current = currentPathRef.current;
      if (!current || isExcluded(current, merged)) return;
      lastPathRef.current = normalizePath(current);
      send('PageView', current, merged);
    };
    const sub = AppState.addEventListener('change', handler);
    return () => sub.remove();
  }, [merged]);

  const value = useMemo<ContextValue>(
    () => ({ config: merged, lastPathRef }),
    [merged]
  );

  return createElement(Context.Provider, { value }, children);
}

type Props = Record<string, string>;

export type AnalyticsAPI = {
  event(eventName: string, pathOrProps?: string | Props, props?: Props): void;
  view(pathOrProps?: string | Props, props?: Props): void;
};

export function useAnalytics(): AnalyticsAPI {
  const ctx = useRequiredContext('useAnalytics');
  const trackedPath = useTrackedPath(ctx.config);

  const event = useCallback(
    (eventName: string, pathOrProps?: string | Props, props?: Props) => {
      const targetPath = typeof pathOrProps === 'string' ? pathOrProps : trackedPath;
      const eventProps = typeof pathOrProps === 'object' ? pathOrProps : props;
      send(eventName, targetPath, ctx.config, eventProps);
    },
    [ctx, trackedPath]
  );

  const view = useCallback(
    (pathOrProps?: string | Props, props?: Props) => {
      const targetPath = typeof pathOrProps === 'string' ? pathOrProps : trackedPath;
      const viewProps = typeof pathOrProps === 'object' ? pathOrProps : props;
      // Same page as the last pageview (auto or manual): skip, like the web tracker
      const page = normalizePath(targetPath);
      if (ctx.lastPathRef.current === page) return;
      ctx.lastPathRef.current = page;
      send('PageView', targetPath, ctx.config, viewProps);
    },
    [ctx, trackedPath]
  );

  return { event, view };
}

// TODO(page-scope): restore when page-scope detection is designed.
/*
export function useAnalyticsPath(customPath: string): void {
  const ctx = useRequiredContext('useAnalyticsPath');
  const pathname = usePathname();
  useEffect(() => {
    const entry: Override = { realPath: pathname, customPath, source: 'hook' };
    ctx.overrideRef.current = entry;
    return () => {
      if (ctx.overrideRef.current === entry) ctx.overrideRef.current = null;
    };
  }, [ctx, pathname, customPath]);
}

export type AnalyticsPathProps = { path: string };

export function AnalyticsPath({ path }: AnalyticsPathProps): null {
  const ctx = useRequiredContext('AnalyticsPath');
  const pathname = usePathname();
  useEffect(() => {
    const existing = ctx.overrideRef.current;
    if (existing && existing.realPath === pathname && existing.source === 'hook') return;
    const entry: Override = { realPath: pathname, customPath: path, source: 'component' };
    ctx.overrideRef.current = entry;
    return () => {
      if (ctx.overrideRef.current === entry) ctx.overrideRef.current = null;
    };
  }, [ctx, pathname, path]);
  return null;
}

export function useAnalyticsProps(props: Record<string, string>): void {
  const ctx = useRequiredContext('useAnalyticsProps');
  const pathname = usePathname();
  useEffect(() => {
    const entry: PropsOverride = { realPath: pathname, props, source: 'hook' };
    ctx.propsOverrideRef.current = entry;
    return () => {
      if (ctx.propsOverrideRef.current === entry) ctx.propsOverrideRef.current = null;
    };
  }, [ctx, pathname, props]);
}

export type AnalyticsPropsProps = Record<string, string>;

export function AnalyticsProps(props: AnalyticsPropsProps): null {
  const ctx = useRequiredContext('AnalyticsProps');
  const pathname = usePathname();
  useEffect(() => {
    const existing = ctx.propsOverrideRef.current;
    if (existing && existing.realPath === pathname && existing.source === 'hook') return;
    const entry: PropsOverride = { realPath: pathname, props, source: 'component' };
    ctx.propsOverrideRef.current = entry;
    return () => {
      if (ctx.propsOverrideRef.current === entry) ctx.propsOverrideRef.current = null;
    };
  }, [ctx, pathname, props]);
  return null;
}
*/

function shouldSkipSend(config: InternalConfig): boolean {
  return isDevEnvironment() && !config.devmode;
}

function devLog(label: string, url: string, props?: Record<string, string>): void {
  let msg = `[onedollarstats]\nEvent name: ${label}\nEvent collected from: ${url}`;
  if (props && Object.keys(props).length > 0) {
    msg += `\nProps: ${JSON.stringify(props, null, 2)}`;
  }
  console.log(msg);
}

// Same URL as the web tracker: leading slash, no trailing slash, no query or hash, browser-style encoding.
// Plain strings on purpose: React Native's URL throws "not implemented" for most properties.
function buildUrl(hostname: string, path: string): string {
  return `https://${hostname}${normalizePath(path)}`;
}

// The path part of buildUrl(), so paths that send the same URL count as the same page. Root is ''.
function normalizePath(path: string): string {
  const bare = path.split(/[?#]/)[0];
  const withSlash = bare.startsWith('/') ? bare : `/${bare}`;
  // What browsers encode in a path; [ ] (route templates) and existing %XX stay as is
  const encoded = withSlash.replace(/[^\x21-\x7E]|["<>`{}]/gu, encodeChar);
  return encoded.replace(/\/$/, '');
}

function encodeChar(char: string): string {
  try {
    return encodeURIComponent(char);
  } catch {
    return ''; // lone surrogate
  }
}

// Longer GET URLs can get cut by proxies and CDNs
const SAFE_GET_THRESHOLD = 1500;

function send(
  eventName: string,
  path: string,
  config: InternalConfig,
  props?: Record<string, string>
): void {
  // Taken first, so the collector gets the moment the event fired, not when it arrived
  const ts = Date.now();
  if (shouldSkipSend(config)) return;
  const url = buildUrl(config.hostname, path);
  if (config.devmode) devLog(eventName, url, props);

  const body = JSON.stringify({
    u: url,
    e: [{ t: eventName, ...(props && { p: props }), ts }],
    debug: config.devmode
  });

  if (Platform.OS === 'web') {
    sendWeb(config.collectorUrl, body);
  } else {
    sendNative(config.collectorUrl, body);
  }
}

// RN has no sendBeacon or keepalive, so an event sent while the app closes can be lost
function sendNative(collectorUrl: string, body: string): void {
  const userAgent = nativeUserAgent();
  fetch(collectorUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(userAgent && { 'User-Agent': userAgent }) },
    body
  }).catch(() => {}); // analytics must never crash the app
}

// Native fetch sends okhttp/x (Android) or CFNetwork (iOS), which the collector's UA parser reads as
// an unknown OS and device. This browser-shaped UA parses as iOS 17.4 / iPhone or Android 14 / Pixel 8.
// "; Apple" is what makes the parser see an iPad as a tablet.
function nativeUserAgent(): string | undefined {
  try {
    if (Platform.OS === 'ios') {
      const version = uaToken(Platform.Version).replace(/\./g, '_');
      const device = Platform.isPad ? 'iPad' : 'iPhone';
      // Without a version, "CPU iPhone OS like Mac OS X" parses as macOS, so leave the OS out
      const os = version ? `; CPU ${Platform.isPad ? '' : 'iPhone '}OS ${version} like Mac OS X` : '';
      return `Mozilla/5.0 (${device}${os}; Apple) ${UA_MARKER}`;
    }
    if (Platform.OS === 'android') {
      const { Release, Model } = Platform.constants;
      const release = uaToken(Release);
      const details = ['Linux', release ? `Android ${release}` : 'Android', uaToken(Model)].filter(Boolean);
      return `Mozilla/5.0 (${details.join('; ')}) ${UA_MARKER}`;
    }
  } catch {
    // Missing platform constants: keep the default UA rather than fail the event
  }
  return undefined;
}

// Lets the collector tell events from this package apart
const UA_MARKER = 'onedollarstats-expo';

// Model names can hold anything; ; and ) would break the UA's structure
function uaToken(value: unknown): string {
  return String(value ?? '').replace(/[^\w .-]/g, '').trim().slice(0, 64);
}

// Same order as utils/transport.ts (kept inline: dist/expo.js is emitted without bundling, so it can't
// import from utils). fetch GET first so the page's `load` never waits on the collector; image beacon only
// when fetch is missing or rejected (CSP connect-src); sendBeacon for oversized payloads, then fetch POST.
function sendWeb(collectorUrl: string, body: string): void {
  // btoa only takes Latin-1, so encode to UTF-8 bytes first
  const bytes = new TextEncoder().encode(body);
  const bin = String.fromCharCode(...bytes);
  const payloadBase64 = btoa(bin);
  const hasFetch = typeof fetch === 'function';

  if (payloadBase64.length <= SAFE_GET_THRESHOLD) {
    const url = `${collectorUrl}?data=${payloadBase64}`;
    const viaImage = () => {
      new Image(1, 1).src = url;
    };
    if (!hasFetch) return viaImage();
    // no-cors: a proxied collector without ACAO must not make fetch reject after delivery and double-send
    fetch(url, { method: 'GET', keepalive: true, credentials: 'omit', mode: 'no-cors' }).catch(viaImage);
    return;
  }

  try {
    if (typeof navigator !== 'undefined' && navigator.sendBeacon?.(collectorUrl, body)) return;
  } catch {} // a patched sendBeacon can throw
  if (!hasFetch) return;
  // String body is sent as text/plain: a CORS simple request, no preflight
  fetch(collectorUrl, { method: 'POST', body, keepalive: true, credentials: 'omit' }).catch(() => {});
}

// '/admin' matches '/admin' and '/admin/users', not '/administrator'
function pathMatches(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/');
}

// includePages wins: excludePages is ignored when both are set (web applies both)
function isExcluded(path: string, config: InternalConfig): boolean {
  if (config.includePages?.length) {
    return !config.includePages.some(p => pathMatches(path, p));
  }
  if (config.excludePages?.length) {
    return config.excludePages.some(p => pathMatches(path, p));
  }
  return false;
}
