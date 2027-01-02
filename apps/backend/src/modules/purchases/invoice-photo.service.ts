// Lee la foto de una boleta con la API de Claude. No guarda ni la foto ni el
// resultado: lo devuelve para que una persona lo revise antes de registrar.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import sharp from 'sharp';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError, BusinessError, ValidationError } from '../../utils/errors';
import { PHOTO_PROMPT, photoReadSchema, photoToInvoice, type PhotoInvoice } from './invoice-photo';

export const photoReadingEnabled = () => !!env.ANTHROPIC_API_KEY;

let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: 90_000, maxRetries: 1 }));

const MAX_SIDE = 2000;
const unavailable = (msg: string) => new AppError(msg, 503, 'PHOTO_READING_UNAVAILABLE');

async function prepare(buf: Buffer): Promise<string> {
  try {
    // rotate() sin ángulo endereza según el celular y además quita los datos de ubicación.
    const out = await sharp(buf).rotate().resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    return out.toString('base64');
  } catch {
    throw new ValidationError('Una de las fotos no se pudo abrir. Tómala de nuevo o súbela en JPG.');
  }
}

export async function readInvoicePhotos(files: Buffer[]): Promise<PhotoInvoice> {
  if (!photoReadingEnabled()) throw unavailable('La lectura por foto todavía no está activada.');
  const images = await Promise.all(files.map(prepare));

  let res;
  try {
    res = await getClient().beta.messages.parse({
      model: env.INVOICE_AI_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      system: PHOTO_PROMPT,
      output_config: { effort: 'medium', format: betaZodOutputFormat(photoReadSchema) },
      messages: [{
        role: 'user',
        content: [
          ...images.map((data) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data } })),
          { type: 'text', text: images.length > 1 ? `Son ${images.length} fotos del mismo comprobante. Cópialo.` : 'Copia este comprobante.' },
        ],
      }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      logger.error({ status: err.status }, 'Lectura de boletas: clave de la API rechazada');
      throw unavailable('La clave de la lectura por foto no es válida. Avisa al administrador.');
    }
    if (err instanceof Anthropic.APIConnectionError || err instanceof Anthropic.RateLimitError || err instanceof Anthropic.InternalServerError) {
      throw unavailable('El servicio que lee las fotos no responde. Intenta de nuevo en un momento o registra a mano.');
    }
    if (err instanceof Anthropic.APIError) {
      logger.error({ status: err.status, message: err.message }, 'Lectura de boletas: la API rechazó el pedido');
      throw unavailable(/credit balance/i.test(err.message)
        ? 'Se acabó el saldo de la lectura por foto. Avisa al administrador.'
        : 'No se pudo leer la foto. Intenta de nuevo o registra a mano.');
    }
    // parse() lanza si la respuesta llega cortada o no cumple el formato.
    logger.warn({ err }, 'Lectura de boletas: respuesta inservible');
    throw new BusinessError('No se pudo leer la boleta. Toma la foto más cerca y sin sombras.', 'PHOTO_UNREADABLE');
  }

  // Para saber cuánto cuesta de verdad cada boleta.
  logger.info({ model: res.model, input: res.usage.input_tokens, output: res.usage.output_tokens, photos: images.length, stop: res.stop_reason }, 'Lectura de boleta por foto');

  const read = res.stop_reason === 'end_turn' ? res.parsed_output : null;
  if (!read || !read.is_purchase_document || !read.lines.some((l) => l.quantity > 0)) {
    throw new BusinessError('No se encontraron productos en la foto. Tómala más cerca, estirada y sin sombras.', 'PHOTO_UNREADABLE');
  }
  if (read.several_documents) throw new BusinessError('Las fotos son de boletas distintas. Sube una boleta a la vez.', 'PHOTO_SEVERAL_DOCUMENTS');
  if (read.currency !== 'PEN') throw new BusinessError('La boleta no está en soles. Regístrala a mano.', 'PHOTO_CURRENCY');
  return photoToInvoice(read);
}
