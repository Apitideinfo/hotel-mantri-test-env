import { getCurrentHotelId } from './api';
import { supabase } from './supabase';

/**
 * Centralized API request helper for backend interactions.
 * Ensures JSON parsing, Vercel "Failed to fetch" (HTML error) protection,
 * and structured error responses.
 */

// In production on Vercel, requests use same-origin relative paths (/api/...).
const rawApiBase = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL ? import.meta.env.VITE_API_URL : '').trim();

// Normalize API_BASE:
// Strip accidental '/Test', '/test', or /Test suffixes that cause 405 Method Not Allowed on static SPA fallback
const cleanApiBase = rawApiBase
  .replace(/^\/?test\/?$/i, '')
  .replace(/\/+test\/?$/i, '')
  .replace(/\/+$/, '');

const API_BASE = cleanApiBase;

export interface ApiError {
  success: false;
  error: string;
  message: string;
  status: number;
  stage?: 'validation' | 'mapping' | 'aiosell' | 'database' | 'authorization' | 'network';
  code?: string;
  channelId?: string;
  missingCategories?: string[];
  requestId?: string;
  [key: string]: any;
}

export interface ApiFetchOptions extends RequestInit {
  _isRetry?: boolean;
}

export const apiFetch = async (
  endpoint: string, 
  options: ApiFetchOptions = {}
): Promise<any> => {
  let hotelId: string | null = null;
  try {
    hotelId = getCurrentHotelId();
  } catch {
    // If hotel context is not yet loaded, do not crash here; backend will validate if route requires it
  }
  if (!hotelId && typeof window !== 'undefined' && window.localStorage) {
    try {
      hotelId = localStorage.getItem('hotel_mantri_selected_hotel_id');
    } catch {}
  }
  
  // Get Supabase session token for backend verification
  let token: string | undefined;
  try {
    const { data: { session }, error: sessionError } = await supabase.auth.getSession();
    if (!sessionError && session) {
      token = session.access_token;
    }
  } catch (e) {
    console.warn('Unable to get session for apiFetch:', e);
  }
  
  // Ensure the endpoint starts with a slash
  let cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;

  // Strip accidental /Test or /test prefix from endpoint if present
  if (cleanEndpoint.startsWith('/Test/api/') || cleanEndpoint.startsWith('/test/api/')) {
    cleanEndpoint = cleanEndpoint.replace(/^\/[Tt]est\/api\//, '/api/');
  }
  
  // Only prepend API_BASE if it's explicitly set to an external origin, otherwise use relative path
  const url = API_BASE ? `${API_BASE}${cleanEndpoint}` : cleanEndpoint;

  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(hotelId ? { 'x-hotel-id': hotelId } : {}),
    ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
    ...options.headers,
  };

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let response: Response;
  const timeoutMs = options.signal ? undefined : 15000;
  const controller = timeoutMs ? new AbortController() : null;
  const timer = timeoutMs ? setTimeout(() => controller?.abort(), timeoutMs) : null;
  try {
    response = await fetch(url, {
      ...options,
      headers,
      signal: options.signal || controller?.signal,
    });
  } catch (error: any) {
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const isTimeout = error.name === 'AbortError' || error.message?.includes('aborted');
    const isNetworkError =
      isOffline ||
      isTimeout ||
      error.message?.includes('Failed to fetch') ||
      error.message?.includes('NetworkError') ||
      error.message?.includes('Load failed') ||
      error.name === 'TypeError';

    throw {
      success: false,
      error: isOffline ? 'INTERNET_DISCONNECTED' : isTimeout ? 'TIMEOUT_ERROR' : 'NETWORK_ERROR',
      code: isOffline ? 'ERR_INTERNET_DISCONNECTED' : isTimeout ? 'ERR_REQUEST_TIMEOUT' : 'ERR_NETWORK_FAILURE',
      stage: 'network',
      message: isOffline
        ? 'No internet connection. Please check your network and try again.'
        : isTimeout
        ? 'The request took too long to respond (timeout). Please try again.'
        : isNetworkError
        ? 'Unable to reach the server. Please check your internet connection and verify that the backend is reachable.'
        : error.message || 'A network error occurred.',
      status: 0
    } as ApiError;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const ttfb = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  const serverTiming = response.headers.get('Server-Timing');
  const reqId = response.headers.get('x-request-id') || response.headers.get('X-Request-Id');
  if (ttfb > 250 || options.method === 'POST') {
    console.debug(`[API_FETCH] ${options.method || 'GET'} ${cleanEndpoint} -> ${response.status} (TTFB: ${Math.round(ttfb)}ms${serverTiming ? `, Server-Timing: ${serverTiming}` : ''}${reqId ? `, ReqID: ${reqId}` : ''})`);
  }

  // Handle 401 token expiry with single retry
  if (response.status === 401 && !options._isRetry) {
    try {
      const { data: refreshData, error: refreshError } = await supabase.auth.refreshSession();
      if (!refreshError && refreshData.session?.access_token) {
        return apiFetch(endpoint, {
          ...options,
          _isRetry: true,
        });
      }
    } catch {
      // Fall through to standard error handling
    }
  }

  const contentType = response.headers.get('content-type');
  const isJson = contentType && contentType.includes('application/json');

  if (!isJson) {
    const text = await response.text();
    console.error(`Non-JSON response from API (${response.status}):`, text.substring(0, 200));
    
    if (response.status === 404) {
      throw {
        success: false,
        error: 'API_ROUTE_NOT_FOUND',
        message: 'Backend route missing or not deployed on Vercel.',
        status: 404
      } as ApiError;
    }
    if (response.status === 401 || response.status === 403) {
      throw {
        success: false,
        error: 'AUTH_FAILED',
        message: 'Authentication failed or unauthorized.',
        status: response.status
      } as ApiError;
    }
    const reqId = response.headers.get('x-request-id') || response.headers.get('x-vercel-id');
    if (response.status >= 500) {
      throw {
        success: false,
        error: 'SERVER_ERROR',
        message: reqId ? `Backend returned an unexpected server error. Request ID: ${reqId}` : 'Backend returned an unexpected server error.',
        requestId: reqId || undefined,
        status: response.status
      } as ApiError;
    }
    
    throw {
      success: false,
      error: 'INVALID_RESPONSE',
      message: `API returned non-JSON response (HTTP ${response.status})`,
      status: response.status
    } as ApiError;
  }

  let data;
  try {
    data = await response.json();
  } catch (err: any) {
    throw {
      success: false,
      error: 'JSON_PARSE_ERROR',
      message: 'Failed to parse JSON response from server.',
      status: response.status
    } as ApiError;
  }

  if (!response.ok) {
    // If the server returned a structured error, use it. Otherwise, create one.
    const errObj = typeof data.error === 'object' && data.error !== null ? data.error : {};
    const code = errObj.code || data.code || (typeof data.error === 'string' ? data.error : 'API_ERROR');
    const message = errObj.message || data.message || (typeof data.error === 'string' ? data.error : `HTTP Error ${response.status}`);
    const stage = errObj.stage || data.stage;

    throw {
      success: false,
      error: code,
      code,
      message,
      stage,
      status: response.status,
      ...errObj,
      ...data,
    } as ApiError;
  }

  return data;
};
