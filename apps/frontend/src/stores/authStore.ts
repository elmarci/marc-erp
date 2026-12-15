import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

export interface AuthUser {
  id: string;
  email: string;
  username: string;
  firstName: string;
  lastName: string;
  role: string;
  mustChangePassword: boolean;
  avatarUrl?: string | null;
}

interface AuthState {
  user: AuthUser | null;
  accessToken: string | null;
  refreshToken: string | null;
  isAuthenticated: boolean;
  // La sesión venció de verdad (el servidor rechazó la renovación). El usuario
  // sigue "dentro": la pantalla en la que estaba no se desmonta y se le muestra
  // una ventana para volver a ingresar su contraseña (ver ReauthDialog).
  sessionExpired: boolean;

  setAuth: (user: AuthUser, accessToken: string, refreshToken: string) => void;
  setTokens: (accessToken: string, refreshToken: string) => void;
  setUser: (user: AuthUser) => void;
  markSessionExpired: () => void;
  logout: () => void;
  hasRole: (...roles: string[]) => boolean;
  hasMinRole: (minRole: string) => boolean;
}

const ROLE_HIERARCHY: Record<string, number> = {
  SUPER_ADMIN: 5,
  ADMIN: 4,
  SUPERVISOR: 3,
  CASHIER: 2,
  WAREHOUSE: 1,
};

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      accessToken: null,
      refreshToken: null,
      isAuthenticated: false,
      sessionExpired: false,

      setAuth: (user, accessToken, refreshToken) => {
        set({ user, accessToken, refreshToken, isAuthenticated: true, sessionExpired: false });
      },

      setTokens: (accessToken, refreshToken) => {
        set({ accessToken, refreshToken, sessionExpired: false });
      },

      markSessionExpired: () => {
        if (!get().isAuthenticated) return;
        set({ accessToken: null, refreshToken: null, sessionExpired: true });
      },

      setUser: (user) => {
        set({ user });
      },

      logout: () => {
        set({ user: null, accessToken: null, refreshToken: null, isAuthenticated: false, sessionExpired: false });
      },

      hasRole: (...roles) => {
        const role = get().user?.role;
        return role ? roles.includes(role) : false;
      },

      hasMinRole: (minRole) => {
        const role = get().user?.role;
        if (!role) return false;
        return (ROLE_HIERARCHY[role] ?? 0) >= (ROLE_HIERARCHY[minRole] ?? 0);
      },
    }),
    {
      name: 'erp-auth',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        user: state.user,
        accessToken: state.accessToken,
        refreshToken: state.refreshToken,
        isAuthenticated: state.isAuthenticated,
        sessionExpired: state.sessionExpired,
      }),
    },
  ),
);

// Varias pestañas del ERP comparten la sesión: cuando una renueva el token, cierra
// sesión o vuelve a entrar, las demás leen el cambio al instante. Sin esto, una
// pestaña seguía con un token ya reemplazado, el servidor lo rechazaba y esa
// pestaña borraba la sesión de todas.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === 'erp-auth') void useAuthStore.persist.rehydrate();
  });
}
