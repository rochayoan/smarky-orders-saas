import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { PaymentProofStorageConfig } from './config';
import type { R2Sender } from './r2';
import {
  getPaymentProofBytes,
  getPaymentProofStream,
  headPaymentProof,
  PAYMENT_PROOF_MAX_BYTES,
  putPaymentProof,
} from './payment-proof-storage';

const PROOF = '8f3c2b1e-4d5a-4c7b-9e2f-1a3b5c7d9e4a';
const CREADO = '2026-08-19T14:30:00.000Z';
const KEY = `la-fija/2026/08/${PROOF}.pdf`;

const CONFIG: PaymentProofStorageConfig = {
  r2: {
    accountId: 'd77f1e59818b5ed2ec009d1a9116b255',
    accessKeyId: 'clave-de-acceso',
    secretAccessKey: 'secreto-que-no-debe-salir',
    bucket: 'payment-proofs',
    },
  namespace: 'la-fija',
  retentionDays: 30,
};

function sender(impl: (command: unknown) => unknown = () => ({})) {
  const send = vi.fn().mockImplementation(async (command: unknown) => impl(command));
  return { sender: { send } as unknown as R2Sender, send };
}

/** Doble que responde distinto según el comando, para probar PUT + verificación. */
function senderPorComando(handlers: {
  put?: () => unknown;
  get?: () => unknown;
  head?: () => unknown;
}) {
  const send = vi.fn().mockImplementation(async (command: object) => {
    const nombre = command.constructor.name;
    if (nombre === 'PutObjectCommand') return handlers.put?.() ?? {};
    if (nombre === 'GetObjectCommand') return handlers.get?.() ?? {};
    if (nombre === 'HeadObjectCommand') return handlers.head?.() ?? {};
    throw new Error(`comando inesperado: ${nombre}`);
  });
  return { sender: { send } as unknown as R2Sender, send };
}

/** Error con la forma del 412 del SDK. */
function error412(): Error {
  const err = new Error('') as Error & { $metadata?: { httpStatusCode?: number } };
  err.name = 'PreconditionFailed';
  err.$metadata = { httpStatusCode: 412 };
  return err;
}

/** Error del SDK con nombre y código arbitrarios. */
function errorSdk(name: string, httpStatusCode: number): Error {
  const err = new Error('') as Error & { $metadata?: { httpStatusCode?: number } };
  err.name = name;
  err.$metadata = { httpStatusCode };
  return err;
}

/** Respuesta de GET con un cuerpo concreto. */
function cuerpo(bytes: Uint8Array, contentLength = bytes.byteLength) {
  return {
    Body: { transformToWebStream: () => flujoDe(bytes) },
    ContentType: 'application/pdf',
    ContentLength: contentLength,
  };
}

function flujoDe(bytes: Uint8Array, trozos = 1): ReadableStream<Uint8Array> {
  const tam = Math.ceil(bytes.byteLength / trozos);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + tam));
      offset += tam;
    },
  });
}

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"

function entrada(extra: Partial<Parameters<typeof putPaymentProof>[0]> = {}) {
  return { proofId: PROOF, createdAt: CREADO, mimeType: 'application/pdf', bytes: PDF, ...extra };
}

describe('putPaymentProof', () => {
  it('sube el archivo y devuelve todo lo que va a payment_proofs', async () => {
    const { sender: s } = sender();

    const resultado = await putPaymentProof(entrada(), { config: CONFIG, sender: s });

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.key).toBe(KEY);
    expect(resultado.provider).toBe('r2');
    expect(resultado.namespace).toBe('la-fija');
    expect(resultado.alreadyPresent).toBe(false);
    expect(Date.parse(resultado.storedAt)).not.toBeNaN();
  });

  it('storage_expires_at sale de storedAt + retentionDays', async () => {
    const { sender: s } = sender();

    const resultado = await putPaymentProof(entrada(), { config: CONFIG, sender: s });

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    const dias = (Date.parse(resultado.expiresAt) - Date.parse(resultado.storedAt)) / 86_400_000;
    expect(dias).toBe(30);
  });

  it('el plazo sale de la CONFIGURACIÓN, no de un 30 escrito en el código', async () => {
    // Si estuviera clavado, `storage_expires_at` mentiría en cuanto alguien
    // cambiara `PAYMENT_PROOF_RETENTION_DAYS` — y el panel enseñaría una fecha
    // de caducidad que no es la que aplica la Lifecycle Rule.
    for (const retentionDays of [1, 7, 90, 365]) {
      const { sender: s } = sender();

      const resultado = await putPaymentProof(entrada(), {
        config: { ...CONFIG, retentionDays },
        sender: s,
      });

      expect(resultado.ok).toBe(true);
      if (!resultado.ok) return;
      const dias = (Date.parse(resultado.expiresAt) - Date.parse(resultado.storedAt)) / 86_400_000;
      expect(dias).toBe(retentionDays);
    }
  });

  it('manda el MD5 real del cuerpo', async () => {
    // Integridad de transporte: R2 debe rechazar una transmisión corrupta en vez
    // de aceptarla. NO es identidad ni seguridad — eso sigue siendo la key.
    const { sender: s, send } = sender();

    await putPaymentProof(entrada(), { config: CONFIG, sender: s });

    expect(send.mock.calls[0][0].input.ContentMD5).toBe(
      createHash('md5').update(PDF).digest('base64'),
    );
  });

  it('va con If-None-Match: no sobrescribe el archivo del ganador', async () => {
    const { sender: s, send } = sender();

    await putPaymentProof(entrada(), { config: CONFIG, sender: s });

    expect(send.mock.calls[0][0].input.IfNoneMatch).toBe('*');
  });

  it('el camino normal NO hace ninguna petición extra', async () => {
    const { sender: s, send } = sender();

    await putPaymentProof(entrada(), { config: CONFIG, sender: s });

    // La verificación solo se paga en el camino excepcional del 412.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('el mismo comprobante da la misma key en un reintento', async () => {
    const { sender: s } = sender();

    const a = await putPaymentProof(entrada(), { config: CONFIG, sender: s });
    const b = await putPaymentProof(entrada(), { config: CONFIG, sender: s });

    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.key).toBe(b.key);
  });

  it('un MIME de imagen se guarda con su extensión', async () => {
    const { sender: s } = sender();

    const resultado = await putPaymentProof(entrada({ mimeType: 'image/jpeg' }), {
      config: CONFIG,
      sender: s,
    });

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.key).toBe(`la-fija/2026/08/${PROOF}.jpg`);
  });

  describe('falla cerrado ANTES de tocar la red', () => {
    it('sin configuración', async () => {
      const { sender: s, send } = sender();

      const resultado = await putPaymentProof(entrada(), { sender: s, config: undefined });

      // `readPaymentProofStorageConfig()` no encuentra nada en el entorno de test.
      expect(resultado).toEqual({ ok: false, error: 'not_configured' });
      expect(send).not.toHaveBeenCalled();
    });

    it('con un MIME fuera de la lista blanca', async () => {
      const { sender: s, send } = sender();

      const resultado = await putPaymentProof(entrada({ mimeType: 'image/svg+xml' }), {
        config: CONFIG,
        sender: s,
      });

      expect(resultado).toEqual({ ok: false, error: 'unsupported_mime' });
      expect(send).not.toHaveBeenCalled();
    });

    it('con un archivo por encima del tope', async () => {
      const { sender: s, send } = sender();

      const resultado = await putPaymentProof(
        entrada({ bytes: new Uint8Array(PAYMENT_PROOF_MAX_BYTES + 1) }),
        { config: CONFIG, sender: s },
      );

      expect(resultado).toEqual({ ok: false, error: 'too_large' });
      expect(send).not.toHaveBeenCalled();
    });

    it('con un archivo vacío', async () => {
      const { sender: s, send } = sender();

      const resultado = await putPaymentProof(entrada({ bytes: new Uint8Array(0) }), {
        config: CONFIG,
        sender: s,
      });

      expect(resultado).toEqual({ ok: false, error: 'invalid_input' });
      expect(send).not.toHaveBeenCalled();
    });

    it('con un proofId que no es UUID', async () => {
      const { sender: s, send } = sender();

      const resultado = await putPaymentProof(entrada({ proofId: '../../otro' }), {
        config: CONFIG,
        sender: s,
      });

      expect(resultado).toEqual({ ok: false, error: 'invalid_input' });
      expect(send).not.toHaveBeenCalled();
    });

    it('con un namespace mal configurado: es un problema de configuración', async () => {
      const { sender: s, send } = sender();

      const resultado = await putPaymentProof(entrada(), {
        config: { ...CONFIG, namespace: 'La_Fija' },
        sender: s,
      });

      expect(resultado).toEqual({ ok: false, error: 'not_configured' });
      expect(send).not.toHaveBeenCalled();
    });

    it('justo en el tope SÍ sube', async () => {
      const { sender: s, send } = sender();

      const resultado = await putPaymentProof(
        entrada({ bytes: new Uint8Array(PAYMENT_PROOF_MAX_BYTES) }),
        { config: CONFIG, sender: s },
      );

      expect(resultado.ok).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  describe('412 — la key ya existe: hay que comprobar QUÉ hay dentro', () => {
    it('mismo contenido → alreadyPresent, y se descargó para comprobarlo', async () => {
      const { sender: s, send } = senderPorComando({
        put: () => {
          throw error412();
        },
        get: () => cuerpo(PDF),
      });

      const resultado = await putPaymentProof(entrada(), { config: CONFIG, sender: s });

      expect(resultado.ok).toBe(true);
      if (!resultado.ok) return;
      expect(resultado.alreadyPresent).toBe(true);
      expect(resultado.key).toBe(KEY);
      // PUT + GET: la verificación no es opcional.
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('MISMO tamaño pero otro contenido → object_conflict', async () => {
      // El caso que el ETag o una comparación de tamaño no detectarían.
      const impostor = new Uint8Array(PDF.byteLength).fill(0x41);
      const { sender: s } = senderPorComando({
        put: () => {
          throw error412();
        },
        get: () => cuerpo(impostor),
      });

      expect(await putPaymentProof(entrada(), { config: CONFIG, sender: s })).toEqual({
        ok: false,
        error: 'object_conflict',
      });
    });

    it('otro tamaño → object_conflict', async () => {
      const { sender: s } = senderPorComando({
        put: () => {
          throw error412();
        },
        get: () => cuerpo(new Uint8Array([1, 2, 3])),
      });

      expect(await putPaymentProof(entrada(), { config: CONFIG, sender: s })).toEqual({
        ok: false,
        error: 'object_conflict',
      });
    });

    it('lo que hay dentro pasa del tope → object_conflict, no too_large', async () => {
      // Lo nuestro se rechaza antes de subir si se pasa, así que un objeto más
      // grande que el tope no puede ser nuestro. Es un conflicto, no un problema
      // de tamaño de la descarga.
      const { sender: s } = senderPorComando({
        put: () => {
          throw error412();
        },
        get: () => cuerpo(PDF, PAYMENT_PROOF_MAX_BYTES + 1),
      });

      expect(await putPaymentProof(entrada(), { config: CONFIG, sender: s })).toEqual({
        ok: false,
        error: 'object_conflict',
      });
    });

    it('desapareció entre el PUT y la lectura → transient, NO alreadyPresent', async () => {
      // No hay archivo. El reintento encontrará el hueco y subirá, que es
      // exactamente lo que hace falta.
      const { sender: s } = senderPorComando({
        put: () => {
          throw error412();
        },
        get: () => {
          throw errorSdk('NoSuchKey', 404);
        },
      });

      expect(await putPaymentProof(entrada(), { config: CONFIG, sender: s })).toEqual({
        ok: false,
        error: 'transient',
      });
    });

    it('no se puede leer para comprobar → se propaga el fallo, sin dar por buena la captura', async () => {
      const { sender: s } = senderPorComando({
        put: () => {
          throw error412();
        },
        get: () => {
          throw errorSdk('AccessDenied', 403);
        },
      });

      expect(await putPaymentProof(entrada(), { config: CONFIG, sender: s })).toEqual({
        ok: false,
        error: 'unauthorized',
      });
    });

    it('un conflicto NO sobrescribe ni borra: solo hubo un PUT y un GET', async () => {
      const impostor = new Uint8Array(PDF.byteLength).fill(0x41);
      const { sender: s, send } = senderPorComando({
        put: () => {
          throw error412();
        },
        get: () => cuerpo(impostor),
      });

      await putPaymentProof(entrada(), { config: CONFIG, sender: s });

      expect(send).toHaveBeenCalledTimes(2);
      const comandos = send.mock.calls.map((c) => (c[0] as object).constructor.name);
      expect(comandos).toEqual(['PutObjectCommand', 'GetObjectCommand']);
      // El PUT que hubo iba con la condición: nunca pudo sobrescribir nada.
      expect(send.mock.calls[0][0].input.IfNoneMatch).toBe('*');
    });
  });

  it('un fallo no filtra el secreto de la configuración', async () => {
    const { sender: s } = sender(() => {
      const err = new Error('secreto-que-no-debe-salir') as Error & {
        $metadata?: { httpStatusCode?: number };
      };
      err.name = 'AccessDenied';
      err.$metadata = { httpStatusCode: 403 };
      throw err;
    });

    const resultado = await putPaymentProof(entrada(), { config: CONFIG, sender: s });

    expect(JSON.stringify(resultado)).toBe('{"ok":false,"error":"unauthorized"}');
  });
});

describe('getPaymentProofStream', () => {
  it('devuelve el flujo sin materializarlo', async () => {
    const { sender: s } = sender(() => ({
      Body: { transformToWebStream: () => flujoDe(PDF) },
      ContentType: 'application/pdf',
      ContentLength: PDF.byteLength,
    }));

    const resultado = await getPaymentProofStream(KEY, { config: CONFIG, sender: s });

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.body).toBeInstanceOf(ReadableStream);
    expect(resultado.contentType).toBe('application/pdf');
    expect(resultado.byteSize).toBe(PDF.byteLength);
  });

  it('un objeto caducado por el Lifecycle da not_found', async () => {
    const { sender: s } = sender(() => {
      const err = new Error('') as Error & { $metadata?: { httpStatusCode?: number } };
      err.name = 'NoSuchKey';
      err.$metadata = { httpStatusCode: 404 };
      throw err;
    });

    expect(await getPaymentProofStream(KEY, { config: CONFIG, sender: s })).toEqual({
      ok: false,
      error: 'not_found',
    });
  });
});

describe('getPaymentProofBytes', () => {
  it('junta el flujo entero', async () => {
    const { sender: s } = sender(() => ({
      Body: { transformToWebStream: () => flujoDe(PDF, 3) },
      ContentType: 'application/pdf',
      ContentLength: PDF.byteLength,
    }));

    const resultado = await getPaymentProofBytes(KEY, { config: CONFIG, sender: s });

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(Array.from(resultado.bytes)).toEqual(Array.from(PDF));
    expect(resultado.byteSize).toBe(PDF.byteLength);
  });

  it('rechaza por Content-Length antes de leer un byte', async () => {
    const { sender: s } = sender(() => ({
      Body: { transformToWebStream: () => flujoDe(PDF) },
      ContentLength: PAYMENT_PROOF_MAX_BYTES + 1,
    }));

    expect(await getPaymentProofBytes(KEY, { config: CONFIG, sender: s })).toEqual({
      ok: false,
      error: 'too_large',
    });
  });

  it('el tope se aplica MIENTRAS lee, aunque la cabecera mienta', async () => {
    // Una cabecera es una promesa. El presupuesto tiene que ser real aunque la
    // promesa sea falsa.
    const grande = new Uint8Array(PAYMENT_PROOF_MAX_BYTES + 1024);
    const { sender: s } = sender(() => ({
      Body: { transformToWebStream: () => flujoDe(grande, 16) },
      ContentLength: 10, // mentira
    }));

    expect(await getPaymentProofBytes(KEY, { config: CONFIG, sender: s })).toEqual({
      ok: false,
      error: 'too_large',
    });
  });

  it('un flujo que se rompe a mitad es transient', async () => {
    const { sender: s } = sender(() => ({
      Body: {
        transformToWebStream: () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.error(new Error('conexión cortada'));
            },
          }),
      },
    }));

    expect(await getPaymentProofBytes(KEY, { config: CONFIG, sender: s })).toEqual({
      ok: false,
      error: 'transient',
    });
  });
});

describe('headPaymentProof', () => {
  it('devuelve metadatos', async () => {
    const { sender: s } = sender(() => ({ ContentType: 'image/png', ContentLength: 42 }));

    expect(await headPaymentProof(KEY, { config: CONFIG, sender: s })).toEqual({
      ok: true,
      contentType: 'image/png',
      byteSize: 42,
    });
  });

  it('sin configuración no toca la red', async () => {
    const { sender: s, send } = sender();

    expect(await headPaymentProof(KEY, { sender: s })).toEqual({
      ok: false,
      error: 'not_configured',
    });
    expect(send).not.toHaveBeenCalled();
  });
});
