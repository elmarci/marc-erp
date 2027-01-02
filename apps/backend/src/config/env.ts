import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  BACKEND_PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_SECRET: z.string().min(32),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
  BCRYPT_ROUNDS: z.coerce.number().min(10).max(14).default(12),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(900000),
  RATE_LIMIT_MAX: z.coerce.number().default(100),
  // Catálogo público de la tienda: peticiones por minuto por IP (ver server.ts).
  RATE_LIMIT_CATALOG_PER_MIN: z.coerce.number().default(600),
  RATE_LIMIT_LOGIN_MAX: z.coerce.number().default(5),
  UPLOAD_DIR: z.string().default('./uploads'),
  MAX_FILE_SIZE_MB: z.coerce.number().default(10),
  GOOGLE_CLIENT_ID: z.string().optional(),
  // Notificaciones push (ofertas nuevas, activación de hora feliz) — si no
  // están configuradas, el envío simplemente se omite (ver push.service.ts)
  // en vez de tumbar el servidor, para no bloquear despliegues antes de
  // generar las llaves.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default('mailto:contacto@tiendamarc.com'),
  // Lectura de boletas por foto en Compras (API de Claude, se paga por uso).
  // Sin la clave, la opción simplemente no aparece.
  ANTHROPIC_API_KEY: z.string().trim().optional(),
  INVOICE_AI_MODEL: z.string().default('claude-opus-5-6'),
});

function validateEnv() {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('❌ Invalid environment variables:');
    console.error(result.error.flatten().fieldErrors);
    process.exit(1);
  }
  return result.data;
}

export const env = validateEnv();
export type Env = typeof env;
