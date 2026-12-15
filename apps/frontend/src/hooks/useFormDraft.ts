// Borrador automático de formularios largos (registrar compra, cerrar caja).
// Guarda lo escrito en este navegador mientras se llena; si la pestaña se cierra,
// el equipo se reinicia o se recarga la página, al volver a abrir el formulario
// se recupera tal cual. Se borra al guardar con éxito o con "Empezar de nuevo".
// Es por usuario: otra cajera en el mismo equipo no ve el borrador ajeno.
import { useCallback, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { useAuthStore } from '@/stores/authStore';

const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000; // 3 días
const PREFIX = 'erp-draft:';

interface Stored<T> { savedAt: number; data: T }

function read<T>(key: string): Stored<T> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Stored<T>;
    if (!parsed?.savedAt || Date.now() - parsed.savedAt > MAX_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function useFormDraft<T>({ name, data, isEmpty, restore, label }: {
  /** Identifica el formulario, p. ej. "purchase-register" o "cash-close:<id>". */
  name: string;
  /** Lo que hay que guardar (debe poder pasarse a JSON). */
  data: T;
  /** true si no hay nada que valga la pena guardar. */
  isEmpty: (d: T) => boolean;
  /** Vuelve a poner el borrador en el formulario. */
  restore: (d: T) => void;
  /** Texto del aviso, p. ej. "tu compra sin terminar". */
  label: string;
}) {
  const userId = useAuthStore((s) => s.user?.id ?? 'anon');
  const key = `${PREFIX}${userId}:${name}`;
  const restoredRef = useRef(false);
  const restoreRef = useRef(restore);
  restoreRef.current = restore;

  // Recuperar una sola vez al abrir.
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const saved = read<T>(key);
    if (!saved || isEmpty(saved.data)) return;
    restoreRef.current(saved.data);
    const hora = new Date(saved.savedAt).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' });
    toast.info(`Recuperamos ${label} (guardado ${hora}).`, { duration: 6000 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Guardar mientras se escribe (con una pequeña espera para no escribir a cada tecla).
  const json = JSON.stringify(data);
  useEffect(() => {
    if (!restoredRef.current) return;
    const t = setTimeout(() => {
      try {
        if (isEmpty(data)) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data } satisfies Stored<T>));
      } catch { /* almacenamiento lleno o bloqueado: seguimos sin borrador */ }
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [json, key]);

  const clear = useCallback(() => {
    try { localStorage.removeItem(key); } catch { /* nada */ }
  }, [key]);

  return { clear };
}
