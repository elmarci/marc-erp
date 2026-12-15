// Le pide al navegador (Chrome/Edge en PC y Android) que guarde o actualice la
// contraseña de este usuario. El login del ERP entra por fetch sin recargar la
// página, y a veces Chrome no ofrece guardarla por su cuenta; con esto la
// sugerencia aparece igual. En navegadores sin esta función no hace nada.
export function rememberPassword(username: string, password: string, name?: string): void {
  try {
    const PC = (window as unknown as { PasswordCredential?: new (d: { id: string; password: string; name?: string }) => Credential }).PasswordCredential;
    if (!PC || !navigator.credentials?.store) return;
    void navigator.credentials.store(new PC({ id: username, password, name })).catch(() => undefined);
  } catch {
    /* sin soporte: el navegador decide por su cuenta */
  }
}
