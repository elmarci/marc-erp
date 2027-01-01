import axios, { AxiosError, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import { useAuthStore } from '@/stores/authStore';

export const BASE_URL = import.meta.env['VITE_API_URL'] ?? 'http://localhost:3001/api/v1';

// Origen del backend sin el prefijo /api/v1 — usado para servir archivos estáticos (ej. /uploads/logo/...)
export const API_ORIGIN = BASE_URL.replace(/\/api\/v1\/?$/, '');

export const api: AxiosInstance = axios.create({
  baseURL: BASE_URL,
  timeout: 30000,
  headers: { 'Content-Type': 'application/json' },
});

// Request interceptor: adjuntar token
api.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    const token = useAuthStore.getState().accessToken;
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error: AxiosError) => Promise.reject(error),
);

// ─── Renovación de sesión ───────────────────────────────────────────────────
// El token de acceso dura poco y se renueva solo con el refresh token. Reglas:
//  · Solo una renovación a la vez, también entre pestañas (navigator.locks).
//  · Si otra pestaña ya renovó, se usa su token en vez de renovar otra vez.
//  · Solo se da la sesión por vencida si el servidor RECHAZA la renovación
//    (401). Sin internet, servidor reiniciando (deploy) o error 5xx: la sesión
//    sigue y la petición falla como error de red (la cola offline del POS la
//    reintenta), nunca se expulsa al usuario por eso.
//  · Si venció de verdad, no se desmonta la pantalla: se marca sessionExpired,
//    aparece la ventana para volver a ingresar la clave y las peticiones que
//    esperaban se reenvían solas al entrar (ver ReauthDialog).

type RetryConfig = InternalAxiosRequestConfig & { _retry?: boolean };

class SessionRejectedError extends Error {}

const LOCK_NAME = 'erp-auth-refresh';
let inTabRefresh: Promise<string> | null = null;

function sentToken(config: InternalAxiosRequestConfig): string | null {
  const h = config.headers?.Authorization;
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : null;
}

async function doRefresh(staleAccessToken: string | null): Promise<string> {
  // Puede que otra pestaña haya renovado mientras esperábamos el candado.
  await useAuthStore.persist.rehydrate();
  const state = useAuthStore.getState();
  if (state.accessToken && state.accessToken !== staleAccessToken) return state.accessToken;
  if (!state.refreshToken) throw new SessionRejectedError('Sin refresh token');

  try {
    const { data } = await axios.post<{ data: { accessToken: string; refreshToken: string } }>(
      `${BASE_URL}/auth/refresh`,
      { refreshToken: state.refreshToken },
      { timeout: 20000 },
    );
    useAuthStore.getState().setTokens(data.data.accessToken, data.data.refreshToken);
    return data.data.accessToken;
  } catch (err) {
    if (err instanceof AxiosError && err.response?.status === 401) {
      throw new SessionRejectedError('Sesión rechazada');
    }
    throw err; // red / 5xx / 429: transitorio, la sesión sigue
  }
}

function refreshAccessToken(staleAccessToken: string | null): Promise<string> {
  if (!inTabRefresh) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const run = (): Promise<string> => doRefresh(staleAccessToken);
    const p: Promise<string> = locks ? (locks.request(LOCK_NAME, async () => run()) as unknown as Promise<string>) : run();
    inTabRefresh = p.finally(() => { inTabRefresh = null; });
  }
  return inTabRefresh;
}

// Peticiones en espera mientras la ventana de "vuelve a ingresar" está abierta.
let reauthWaiters: Array<{ resolve: (token: string) => void; reject: (err: unknown) => void }> = [];

function waitForReauth(): Promise<string> {
  return new Promise((resolve, reject) => reauthWaiters.push({ resolve, reject }));
}

useAuthStore.subscribe((state) => {
  if (!reauthWaiters.length) return;
  if (!state.isAuthenticated) {
    const list = reauthWaiters; reauthWaiters = [];
    list.forEach((w) => w.reject(new Error('Sesión cerrada')));
  } else if (!state.sessionExpired && state.accessToken) {
    const list = reauthWaiters; reauthWaiters = [];
    list.forEach((w) => w.resolve(state.accessToken!));
  }
});

const isAuthEndpoint = (url?: string) => !!url && /\/auth\/(login|pin-login|refresh|logout)\b/.test(url);

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as RetryConfig | undefined;
    if (
      error.response?.status !== 401 ||
      !originalRequest ||
      originalRequest._retry ||
      isAuthEndpoint(originalRequest.url) ||
      !useAuthStore.getState().isAuthenticated
    ) {
      return Promise.reject(error);
    }
    originalRequest._retry = true;

    let token: string;
    try {
      token = useAuthStore.getState().sessionExpired
        ? await waitForReauth()
        : await refreshAccessToken(sentToken(originalRequest));
    } catch (err) {
      if (!(err instanceof SessionRejectedError)) {
        // Falla transitoria al renovar: devolvemos el error de red para que
        // quien llamó lo trate como "sin conexión"; la sesión no se toca.
        return Promise.reject(err);
      }
      useAuthStore.getState().markSessionExpired();
      try {
        token = await waitForReauth();
      } catch {
        return Promise.reject(error);
      }
    }

    originalRequest.headers.Authorization = `Bearer ${token}`;
    return api(originalRequest);
  },
);

// Helper para extraer mensajes de error
export function getErrorMessage(error: unknown): string {
  if (error instanceof AxiosError) {
    const data = error.response?.data as { error?: { message?: string; fields?: Record<string, string[]> } } | undefined;
    const fields = data?.error?.fields;
    if (fields) {
      const fieldMessages = Object.entries(fields)
        .map(([k, v]) => `${k}: ${v.join(', ')}`)
        .join(' | ');
      return `${data?.error?.message ?? 'Error de validación'} (${fieldMessages})`;
    }
    return data?.error?.message ?? error.message ?? 'Error de conexión';
  }
  if (error instanceof Error) return error.message;
  return 'Error desconocido';
}

// Distingue una falla de red real (no llegó respuesta del servidor — sin
// internet, timeout, servidor caído) de un rechazo de negocio (400/404/etc,
// el servidor sí respondió). Solo las de red ameritan cola offline/reintento;
// un rechazo de negocio (ej. stock insuficiente) no se arregla reintentando.
export function isNetworkError(error: unknown): boolean {
  return error instanceof AxiosError && !error.response;
}

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

export interface PaginatedResponse<T> {
  success: boolean;
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
