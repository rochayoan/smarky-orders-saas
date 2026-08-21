import { describe, it, expect, beforeAll } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
  parsePaymentProofStorageConfig,
  type PaymentProofStorageConfig,
} from '@/lib/storage/config';
import { createR2Client, getObjectStream, putObject, type R2Sender } from '@/lib/storage/r2';
import {
  getPaymentProofBytes,
  getPaymentProofStream,
  headPaymentProof,
  putPaymentProof,
} from '@/lib/storage/payment-proof-storage';

/**
 * SMOKE REAL CONTRA CLOUDFLARE R2 (Fase 6D.2F.5D.2).
 *
 * ── Por qué existe ──────────────────────────────────────────────────────────
 *
 * `npm test` prueba nuestra lógica con un doble: que clasificamos bien los
 * errores, que la key es determinística, que fallamos cerrado. Lo que NO puede
 * probar es que R2 ACEPTE lo que mandamos. La autenticación, la escritura
 * condicional y la validación de `Content-MD5` son comportamiento del proveedor,
 * y eso solo lo demuestra una llamada de verdad.
 *
 * Por eso vive aquí y no en `src/**`: `npm test` no lo ejecuta nunca. Se corre a
 * mano, cuando se decide, con:
 *
 *   npm run smoke:r2
 *
 * ── Qué hace y qué NO hace ──────────────────────────────────────────────────
 *
 * Escribe bajo el namespace `smoke`, NUNCA bajo el de la instalación: un objeto
 * de prueba no puede acabar al lado de evidencia real. Los objetos que deja los
 * barre la Lifecycle Rule a los 30 días, igual que todo lo demás — no se borra
 * nada, porque el módulo no tiene borrado.
 *
 * El caso 5b prueba el conflicto de contenido SIN corromper el bucket: manda
 * otros bytes a la misma key determinística, y el `If-None-Match` impide que
 * lleguen a escribirse. Se comprueba que sale `object_conflict` y, acto seguido,
 * que el objeto original quedó intacto.
 *
 *   NO toca Supabase.        NO toca el webhook.      NO llama a OpenAI.
 *   NO manda nada a nadie.   NO lista el bucket.      NO borra objetos.
 *
 * Las credenciales se leen del entorno (`.env.local`, ignorado por git). NUNCA
 * se imprimen, ni enteras ni parciales. Tampoco se imprime el endpoint, que
 * lleva el id de cuenta dentro.
 */

/** Namespace de pruebas: separado del de la instalación, a propósito. */
const NAMESPACE_SMOKE = 'smoke';

/** Un PDF mínimo. Lo que importa es que sean bytes concretos y comparables. */
const ARCHIVO = new TextEncoder().encode('%PDF-1.4\n% smoke 6D.2F.5D.2\n%%EOF\n');

let config: PaymentProofStorageConfig | null = null;
let sender: R2Sender | null = null;
let faltan: string[] = [];

beforeAll(() => {
  const parsed = parsePaymentProofStorageConfig(process.env);
  if (!parsed.ok) {
    faltan = parsed.missing;
    return;
  }
  // Mismo destino y mismas credenciales; solo cambia el prefijo.
  config = { ...parsed.config, namespace: NAMESPACE_SMOKE };
  sender = createR2Client(parsed.config.r2);
});

function deps() {
  if (!config || !sender) {
    throw new Error(
      `Faltan variables de entorno: ${faltan.join(', ')}. ` +
        'Configúralas en .env.local antes de correr el smoke.',
    );
  }
  return { config, sender };
}

async function juntar(flujo: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const trozos: Uint8Array[] = [];
  let total = 0;
  const reader = flujo.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    trozos.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const trozo of trozos) {
    bytes.set(trozo, offset);
    offset += trozo.byteLength;
  }
  return bytes;
}

describe('SMOKE R2 — almacenamiento de comprobantes', () => {
  // Un id nuevo por tirada: cada ejecución escribe su propio objeto y ninguna
  // depende del estado que dejó la anterior.
  const proofId = randomUUID();
  const createdAt = new Date().toISOString();
  let key = '';

  it('0 · la configuración del entorno es válida', () => {
    const parsed = parsePaymentProofStorageConfig(process.env);
    if (!parsed.ok) {
      throw new Error(`Faltan o son inválidas: ${parsed.missing.join(', ')}`);
    }
    // Se comprueba que el namespace REAL de la instalación es válido, aunque el
    // smoke escriba en otro.
    expect(parsed.config.namespace.length).toBeGreaterThan(0);
    expect(parsed.config.r2.bucket.length).toBeGreaterThan(0);
    console.log(`bucket: ${parsed.config.r2.bucket} · retención: ${parsed.config.retentionDays} días`);
  });

  it('1 · PUT sube el archivo y NO estaba presente', async () => {
    const resultado = await putPaymentProof(
      { proofId, createdAt, mimeType: 'application/pdf', bytes: ARCHIVO },
      deps(),
    );

    expect(resultado.ok, JSON.stringify(resultado)).toBe(true);
    if (!resultado.ok) return;

    key = resultado.key;
    expect(resultado.alreadyPresent).toBe(false);
    expect(resultado.provider).toBe('r2');
    expect(key.startsWith(`${NAMESPACE_SMOKE}/`)).toBe(true);
    console.log(`key: ${key}`);
  });

  it('2 · HEAD ve el tamaño y el tipo correctos', async () => {
    const resultado = await headPaymentProof(key, deps());

    expect(resultado.ok, JSON.stringify(resultado)).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.byteSize).toBe(ARCHIVO.byteLength);
    expect(resultado.contentType).toBe('application/pdf');
  });

  it('3 · GET en flujo devuelve exactamente los mismos bytes', async () => {
    const resultado = await getPaymentProofStream(key, deps());

    expect(resultado.ok, JSON.stringify(resultado)).toBe(true);
    if (!resultado.ok) return;

    const bytes = await juntar(resultado.body);
    expect(bytes.byteLength).toBe(ARCHIVO.byteLength);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      createHash('sha256').update(ARCHIVO).digest('hex'),
    );
  });

  it('4 · GET acotado devuelve los mismos bytes', async () => {
    const resultado = await getPaymentProofBytes(key, deps());

    expect(resultado.ok, JSON.stringify(resultado)).toBe(true);
    if (!resultado.ok) return;
    expect(Array.from(resultado.bytes)).toEqual(Array.from(ARCHIVO));
  });

  it('5 · el MISMO comprobante reintentado NO sobrescribe, y se verifica el contenido', async () => {
    // Dos cosas a la vez, y las dos son comportamiento del proveedor:
    //
    //   1. R2 admite `If-None-Match: *` y devuelve 412 en vez de sobrescribir.
    //      Si no lo admitiera, saldría `alreadyPresent: false` — el PUT habría
    //      pasado por encima del objeto — y habría que revisar el diseño.
    //
    //   2. Tras el 412, el módulo DESCARGA el objeto existente y compara tamaño
    //      y SHA-256 contra lo que iba a subir. `alreadyPresent: true` solo sale
    //      si esa comparación cuadró: aquí se está probando la ida y la vuelta
    //      completas contra el bucket real.
    const resultado = await putPaymentProof(
      { proofId, createdAt, mimeType: 'application/pdf', bytes: ARCHIVO },
      deps(),
    );

    expect(resultado.ok, JSON.stringify(resultado)).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.key).toBe(key);
    expect(resultado.alreadyPresent).toBe(true);
  });

  it('5b · un contenido DISTINTO en la misma key no puede colarse como éxito', async () => {
    // Mismo `proofId`, mismo `createdAt` —o sea, la MISMA key determinística—
    // pero otros bytes. Es la simulación honesta de un objeto ajeno ocupando la
    // dirección: bug anterior, prueba manual, escritura histórica incompleta.
    //
    // Tiene que salir `object_conflict`. Y el objeto de R2 NO se toca: el PUT
    // iba con la condición, así que ni siquiera pudo escribir.
    const otros = new TextEncoder().encode('%PDF-1.4\n% contenido DISTINTO\n%%EOF\n');
    expect(otros.byteLength).not.toBe(ARCHIVO.byteLength);

    const resultado = await putPaymentProof(
      { proofId, createdAt, mimeType: 'application/pdf', bytes: otros },
      deps(),
    );

    expect(resultado).toEqual({ ok: false, error: 'object_conflict' });
  });

  it('5c · tras el conflicto, el objeto original sigue intacto', async () => {
    // Lo importante del caso anterior no es solo que devolviera error, sino que
    // no destruyó nada por el camino.
    const resultado = await getPaymentProofBytes(key, deps());

    expect(resultado.ok, JSON.stringify(resultado)).toBe(true);
    if (!resultado.ok) return;
    expect(createHash('sha256').update(resultado.bytes).digest('hex')).toBe(
      createHash('sha256').update(ARCHIVO).digest('hex'),
    );
  });

  it('6 · R2 RECHAZA un cuerpo cuyo Content-MD5 no cuadra', async () => {
    // Se salta `putPaymentProof` a propósito: aquella función calcula el MD5
    // correcto. Aquí se manda uno falso para comprobar que R2 valida de verdad y
    // no acepta una transmisión corrupta en silencio.
    const { config: cfg, sender: s } = deps();
    const md5Falso = createHash('md5').update('otra cosa').digest('base64');

    const resultado = await putObject(s, {
      bucket: cfg.r2.bucket,
      key: `${NAMESPACE_SMOKE}/${randomUUID()}.pdf`,
      body: ARCHIVO,
      contentType: 'application/pdf',
      contentMd5: md5Falso,
      ifAbsent: true,
    });

    expect(resultado.ok, 'R2 aceptó un MD5 que no cuadra').toBe(false);
    if (resultado.ok) return;
    console.log(`MD5 incorrecto rechazado como: ${resultado.error}`);
  });

  it('7 · una key inexistente es not_found, no una excepción', async () => {
    const { config: cfg, sender: s } = deps();

    const resultado = await getObjectStream(s, {
      bucket: cfg.r2.bucket,
      key: `${NAMESPACE_SMOKE}/no-existe-${randomUUID()}.pdf`,
    });

    expect(resultado).toEqual({ ok: false, error: 'not_found' });
  });

  it('8 · un GET del objeto del smoke sigue funcionando al final', async () => {
    // Cierra el ciclo: nada de lo anterior dejó el objeto en mal estado.
    const resultado = await headPaymentProof(key, deps());
    expect(resultado.ok).toBe(true);
  });
});
