import { getAuthHeaders } from './getAuthHeaders';
import { supabase } from './supabase';

let inFlightRefreshPromise: Promise<string | null> | null = null;

function setBrowserAuthCookies(accessToken: string, refreshToken?: string | null) {
  if (typeof window === 'undefined') return;
  const isHttps = window.location.protocol === 'https:';
  const secureAttr = isHttps ? '; Secure' : '';
  try {
    localStorage.setItem('auth_token', accessToken);
    localStorage.setItem('sb-access-token', accessToken);
    document.cookie = `sb-access-token=${encodeURIComponent(accessToken)}; path=/; max-age=28800; SameSite=Lax${secureAttr}`;
    document.cookie = `auth_token=${encodeURIComponent(accessToken)}; path=/; max-age=28800; SameSite=Lax${secureAttr}`;
    if (refreshToken) {
      localStorage.setItem('refresh_token', refreshToken);
      localStorage.setItem('sb-refresh-token', refreshToken);
      document.cookie = `sb-refresh-token=${encodeURIComponent(refreshToken)}; path=/; max-age=604800; SameSite=Lax${secureAttr}`;
      document.cookie = `refresh_token=${encodeURIComponent(refreshToken)}; path=/; max-age=604800; SameSite=Lax${secureAttr}`;
    }
  } catch {
    // Ignore storage quota or cookie access issues
  }
}

function readJwtExpiryMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    if (typeof payload?.exp === 'number') {
      return payload.exp * 1000;
    }
  } catch {
    // Malformed JWT — let server decide
  }
  return null;
}

/**
 * Renews an expired or near-expiry Supabase access token using a deduplicated
 * single-flight lock so concurrent requests never race single-use refresh tokens.
 */
export async function refreshAuthTokenOnce(): Promise<string | null> {
  if (typeof window === 'undefined') return null;

  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }

  inFlightRefreshPromise = (async () => {
    try {
      // 1. Check if Supabase SDK already holds a newer valid session
      try {
        const { data: sessData } = await supabase.auth.getSession();
        const sdkToken = sessData?.session?.access_token;
        const sdkExp = sdkToken ? readJwtExpiryMs(sdkToken) : null;
        if (sdkToken && sdkExp && sdkExp - Date.now() > 60_000) {
          setBrowserAuthCookies(sdkToken, sessData.session?.refresh_token);
          return sdkToken;
        }
      } catch {
        // Proceed to server refresh endpoint
      }

      // 2. Call /api/auth/refresh with stored or cookie refresh token
      const storedRefreshToken =
        localStorage.getItem('refresh_token') ||
        localStorage.getItem('sb-refresh-token') ||
        '';

      const refreshRes = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(storedRefreshToken ? { refreshToken: storedRefreshToken } : {}),
      });

      if (refreshRes.ok) {
        const refreshData = await refreshRes.json().catch(() => null);
        if (refreshData?.token) {
          setBrowserAuthCookies(refreshData.token, refreshData.refreshToken || storedRefreshToken);
          if (refreshData.token && (refreshData.refreshToken || storedRefreshToken)) {
            supabase.auth
              .setSession({
                access_token: refreshData.token,
                refresh_token: refreshData.refreshToken || storedRefreshToken,
              })
              .catch(() => {});
          }
          return refreshData.token as string;
        }
      }

      // 3. Last resort: SDK refreshSession (uses Supabase's persisted session store)
      try {
        const { data } = await supabase.auth.refreshSession();
        if (data?.session?.access_token) {
          setBrowserAuthCookies(data.session.access_token, data.session.refresh_token);
          return data.session.access_token;
        }
      } catch {
        // Ignore
      }

      return null;
    } finally {
      inFlightRefreshPromise = null;
    }
  })();

  return inFlightRefreshPromise;
}

/**
 * Wrapper around fetch() that attaches verified auth headers, proactively refreshes
 * nearly-expired tokens, and retries once after refreshing on HTTP 401.
 */
export async function fetchWithAuthRefresh(
  input: RequestInfo | URL,
  init: RequestInit = {},
  extraHeaders?: Record<string, string>
): Promise<Response> {
  if (typeof window !== 'undefined') {
    const currentTok = localStorage.getItem('auth_token') || '';
    const expMs = currentTok ? readJwtExpiryMs(currentTok) : null;
    if (!currentTok || (expMs && expMs - Date.now() < 60_000)) {
      await refreshAuthTokenOnce();
    }
  }

  const buildInit = (): RequestInit => {
    const incomingHeaders =
      init.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : Array.isArray(init.headers)
          ? Object.fromEntries(init.headers)
          : (init.headers as Record<string, string> | undefined) || {};

    return {
      ...init,
      headers: getAuthHeaders({
        ...incomingHeaders,
        ...(extraHeaders || {}),
      }),
    };
  };

  let res = await fetch(input, buildInit());
  if (res.status === 401 && typeof window !== 'undefined') {
    const newToken = await refreshAuthTokenOnce();
    if (newToken) {
      res = await fetch(input, buildInit());
    }
  }
  return res;
}
