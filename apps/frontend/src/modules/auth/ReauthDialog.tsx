// Ventana "Tu sesión venció": aparece ENCIMA de la pantalla en la que estaba el
// usuario (compra a medio registrar, cierre de caja, etc.), sin desmontarla.
// Al volver a ingresar su contraseña, lo que estaba haciendo sigue ahí y las
// acciones que quedaron esperando (p. ej. "Guardar") se completan solas.
import { useState } from 'react';
import axios from 'axios';
import * as Dialog from '@radix-ui/react-dialog';
import { Eye, EyeOff, Lock } from 'lucide-react';
import { Btn, Field, fieldCls } from '@/components/erp';
import { cn } from '@/lib/utils';
import { BASE_URL, getErrorMessage } from '@/services/api';
import { useAuthStore } from '@/stores/authStore';
import { rememberPassword } from '@/lib/rememberPassword';

export function ReauthDialog() {
  const user = useAuthStore((s) => s.user);
  const open = useAuthStore((s) => s.sessionExpired);
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user) return null;

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) { setError('Ingresa tu contraseña'); return; }
    setLoading(true);
    setError(null);
    try {
      const { data } = await axios.post(`${BASE_URL}/auth/login`, { login: user.username, password });
      const { accessToken, refreshToken, user: fresh } = data.data;
      rememberPassword(user.username, password, `${user.firstName} ${user.lastName}`.trim());
      useAuthStore.getState().setAuth({ ...user, ...fresh }, accessToken, refreshToken);
      setPassword('');
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const exit = () => {
    setPassword('');
    useAuthStore.getState().logout();
  };

  return (
    <Dialog.Root open={open}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-ink/40" />
        <Dialog.Content
          onInteractOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
          className="erp fixed left-1/2 top-1/2 z-[60] w-[calc(100%-24px)] max-w-[400px] -translate-x-1/2 -translate-y-1/2 rounded-srf border-t-4 border-lime bg-surface p-6 shadow-[0_24px_64px_-16px_rgba(0,0,0,.3),0_0_0_1px_hsl(var(--line))]"
        >
          <Dialog.Title className="text-section font-semibold text-ink">Tu sesión venció</Dialog.Title>
          <Dialog.Description className="mt-1 text-table text-ink-muted">
            Ingresa tu contraseña para seguir. Lo que estabas haciendo no se ha perdido.
          </Dialog.Description>
          <form onSubmit={onSubmit} className="mt-5 flex flex-col gap-4">
            {/* Usuario oculto: así el navegador sabe de quién es la contraseña y la autocompleta. */}
            <input type="text" name="username" autoComplete="username" value={user.username} readOnly hidden />
            <Field label={`Contraseña de ${user.firstName || user.username}`} error={error}>
              <span className="relative block">
                <Lock className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-muted" />
                <input
                  name="password"
                  type={show ? 'text' : 'password'}
                  autoComplete="current-password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={cn(fieldCls, 'px-8')}
                />
                <button
                  type="button"
                  onClick={() => setShow((v) => !v)}
                  className="absolute right-1 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-ctl text-ink-muted hover:text-ink"
                  aria-label={show ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                  tabIndex={-1}
                >
                  {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </span>
            </Field>
            <Btn type="submit" variant="primary" loading={loading} className="w-full">Continuar</Btn>
          </form>
          <Btn variant="ghost" onClick={exit} className="mt-2 w-full text-ink-muted">
            Salir y entrar con otra cuenta
          </Btn>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
