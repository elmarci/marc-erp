// Parecido entre el nombre que pone el proveedor en su factura y el del
// catálogo ("GASEOSA INCA KOLA 500ML X12" ~ "Inca Kola 500 ml"). Funciones
// puras para poder probarlas (ver name-match.test.ts).

const STOP = new Set(['de', 'del', 'la', 'el', 'en', 'con', 'sin', 'para', 'por', 'und', 'unid', 'uni', 'unidad', 'unidades', 'x', 'caja', 'cja', 'paquete', 'pqt', 'pack', 'bolsa', 'bot', 'botella']);

/** Palabras comparables: sin tildes, tamaños juntos ("500 ml" → "500ml"). */
export function nameTokens(text: string): string[] {
  const clean = text
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/(\d)[.,](\d)/g, '$1.$2')
    .replace(/(\d)\s*(ml|cc|lt|lts|l|kg|kgs|gr|grs|g)\b/g, (_m, d: string, u: string) => {
      const unit = u === 'cc' ? 'ml' : u.startsWith('l') ? 'l' : u.startsWith('k') ? 'kg' : u.startsWith('g') ? 'g' : u;
      return `${d}${unit} `;
    })
    .replace(/[^a-z0-9.]+/g, ' ');
  return [...new Set(clean.split(' ').map((t) => t.replace(/^\.+|\.+$/g, '')).filter((t) => t.length > 1 && !STOP.has(t)))];
}

const isSize = (t: string) => /^\d+(\.\d+)?(ml|l|kg|g)$/.test(t);

/** 0 a 1. Si los dos dicen el tamaño y no coincide, no es el mismo producto. */
export function nameSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sizesA = a.filter(isSize), sizesB = b.filter(isSize);
  if (sizesA.length && sizesB.length && !sizesA.some((s) => sizesB.includes(s))) return 0;
  const same = (x: string, y: string) => x === y
    // Abreviaturas de factura: "GALL" por "galleta", "CHOC" por "chocolate".
    || (Math.min(x.length, y.length) >= 4 && /^[a-z]+$/.test(x) && /^[a-z]+$/.test(y) && (x.startsWith(y) || y.startsWith(x)));
  const hits = b.filter((t) => a.some((u) => same(t, u))).length;
  // Sobre el nombre del catálogo (más corto), con algo de peso al de la factura.
  return 0.75 * (hits / b.length) + 0.25 * (Math.min(hits, a.length) / a.length);
}
