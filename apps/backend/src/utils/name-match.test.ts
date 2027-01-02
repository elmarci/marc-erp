import { describe, expect, it } from 'vitest';
import { nameSimilarity, nameTokens } from './name-match';

const sim = (a: string, b: string) => nameSimilarity(nameTokens(a), nameTokens(b));

describe('parecido de nombres factura ↔ catálogo', () => {
  it('reconoce el mismo producto escrito distinto', () => {
    expect(sim('GASEOSA INCA KOLA 500 ML X 12 UND', 'Inca Kola 500ml')).toBeGreaterThan(0.8);
    expect(sim('GALL. SODA FIELD 34 GR', 'Galleta Soda Field 34g')).toBeGreaterThan(0.9);
  });
  it('un tamaño distinto nunca es el mismo producto', () => {
    expect(sim('INCA KOLA 1.5 LT', 'Inca Kola 500ml')).toBe(0);
  });
  it('productos distintos quedan bajos', () => {
    expect(sim('ACEITE PRIMOR 900ML', 'Leche Gloria')).toBe(0);
  });
});
