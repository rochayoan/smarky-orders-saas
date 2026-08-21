import { describe, it, expect, vi } from 'vitest';
import {
  classifyR2Error,
  createR2Client,
  getObjectStream,
  headObject,
  putObject,
  r2Endpoint,
  R2_MAX_ATTEMPTS,
  type R2Sender,
} from './r2';

const CUENTA = 'd77f1e59818b5ed2ec009d1a9116b255';

/** Error con la forma de los del SDK: nombre + `$metadata`. */
function errorSdk(name: string, httpStatusCode?: number): Error {
  const err = new Error('no debe aparecer en ningún resultado') as Error & {
    $metadata?: { httpStatusCode?: number };
  };
  err.name = name;
  if (httpStatusCode !== undefined) err.$metadata = { httpStatusCode };
  return err;
}

function senderQueLanza(err: unknown): { sender: R2Sender; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn().mockRejectedValue(err);
  return { sender: { send } as unknown as R2Sender, send };
}

function senderQueDevuelve(output: unknown): { sender: R2Sender; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn().mockResolvedValue(output);
  return { sender: { send } as unknown as R2Sender, send };
}

function flujo(texto: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(texto);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

const PUT = {
  bucket: 'payment-proofs',
  key: 'la-fija/2026/08/8f3c2b1e-4d5a-4c7b-9e2f-1a3b5c7d9e4a.pdf',
  body: new Uint8Array([1, 2, 3]),
  contentType: 'application/pdf',
  contentMd5: 'dGVzdA==',
  ifAbsent: true,
};

describe('r2Endpoint', () => {
  it('deriva el endpoint del id de cuenta', () => {
    expect(r2Endpoint(CUENTA)).toBe(`https://${CUENTA}.r2.cloudflarestorage.com`);
  });
});

describe('createR2Client', () => {
  it('configura lo que pide la API S3 de R2', async () => {
    const client = createR2Client({
      accountId: CUENTA,
      accessKeyId: 'clave',
      secretAccessKey: 'secreto',
      bucket: 'payment-proofs',
    });

    expect(await client.config.region()).toBe('auto');
    expect(client.config.forcePathStyle).toBe(true);
    expect(client.config.maxAttempts()).resolves.toBe(R2_MAX_ATTEMPTS);
  });

  it('desactiva el checksum automático del SDK', async () => {
    // Por defecto el SDK añade CRC32 y cambia la codificación del cuerpo, que es
    // una fuente conocida de fallos contra almacenamientos S3-compatibles.
    // En su lugar mandamos Content-MD5.
    const client = createR2Client({
      accountId: CUENTA,
      accessKeyId: 'clave',
      secretAccessKey: 'secreto',
      bucket: 'payment-proofs',
    });

    expect(await client.config.requestChecksumCalculation()).toBe('WHEN_REQUIRED');
    expect(await client.config.responseChecksumValidation()).toBe('WHEN_REQUIRED');
  });
});

describe('classifyR2Error', () => {
  it('clasifica por nombre del error de S3', () => {
    expect(classifyR2Error(errorSdk('NoSuchKey'))).toBe('not_found');
    expect(classifyR2Error(errorSdk('NotFound'))).toBe('not_found');
    expect(classifyR2Error(errorSdk('PreconditionFailed'))).toBe('precondition_failed');
    expect(classifyR2Error(errorSdk('AccessDenied'))).toBe('unauthorized');
    expect(classifyR2Error(errorSdk('InvalidAccessKeyId'))).toBe('unauthorized');
    expect(classifyR2Error(errorSdk('SignatureDoesNotMatch'))).toBe('unauthorized');
  });

  it('clasifica por código HTTP cuando el nombre no dice nada', () => {
    expect(classifyR2Error(errorSdk('Error', 401))).toBe('unauthorized');
    expect(classifyR2Error(errorSdk('Error', 403))).toBe('unauthorized');
    expect(classifyR2Error(errorSdk('Error', 404))).toBe('not_found');
    expect(classifyR2Error(errorSdk('Error', 412))).toBe('precondition_failed');
    expect(classifyR2Error(errorSdk('Error', 429))).toBe('transient');
    expect(classifyR2Error(errorSdk('Error', 500))).toBe('transient');
    expect(classifyR2Error(errorSdk('Error', 503))).toBe('transient');
    expect(classifyR2Error(errorSdk('Error', 400))).toBe('invalid_response');
  });

  it('un 409 se queda en transient: bajo escritura condicional puede ser concurrencia', () => {
    // El reintento encontrará el objeto y recibirá un 412 limpio. Interpretarlo
    // como «ya está» sería adivinar.
    expect(classifyR2Error(errorSdk('ConditionalRequestConflict', 409))).toBe('transient');
  });

  it('sin respuesta —red, timeout— asume transient', () => {
    expect(classifyR2Error(new Error('socket hang up'))).toBe('transient');
    expect(classifyR2Error(errorSdk('TimeoutError'))).toBe('transient');
    expect(classifyR2Error(null)).toBe('transient');
    expect(classifyR2Error('cadena suelta')).toBe('transient');
  });
});

describe('putObject', () => {
  it('sube y confirma la escritura', async () => {
    const { sender, send } = senderQueDevuelve({ ETag: '"abc"' });

    const resultado = await putObject(sender, PUT);

    expect(resultado).toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('el éxito NO arrastra el ETag: no es prueba de identidad del contenido', async () => {
    // Es un valor que calcula el proveedor con reglas suyas, que cambian con la
    // forma de la subida. Devolverlo sería invitar a usarlo como identidad.
    const { sender } = senderQueDevuelve({ ETag: '"abc"', VersionId: 'v1' });

    const resultado = await putObject(sender, PUT);

    expect(Object.keys(resultado)).toEqual(['ok']);
  });

  it('manda key, tipo, longitud, MD5 e If-None-Match', async () => {
    const { sender, send } = senderQueDevuelve({});

    await putObject(sender, PUT);

    const input = send.mock.calls[0][0].input;
    expect(input.Bucket).toBe('payment-proofs');
    expect(input.Key).toBe(PUT.key);
    expect(input.ContentType).toBe('application/pdf');
    expect(input.ContentLength).toBe(3);
    expect(input.ContentMD5).toBe('dGVzdA==');
    expect(input.IfNoneMatch).toBe('*');
  });

  it('sin ifAbsent NO manda la condición', async () => {
    const { sender, send } = senderQueDevuelve({});

    await putObject(sender, { ...PUT, ifAbsent: false });

    expect(send.mock.calls[0][0].input.IfNoneMatch).toBeUndefined();
  });

  it('un 412 se INFORMA, no se traduce a éxito en esta capa', async () => {
    // Que la key esté ocupada prueba que hay algo, no que sea lo nuestro.
    // Comparar contenido exige conocer los bytes y su presupuesto, que es
    // conocimiento del dominio. Aquí solo se informa de lo que pasó.
    const { sender } = senderQueLanza(errorSdk('PreconditionFailed', 412));

    expect(await putObject(sender, PUT)).toEqual({ ok: false, error: 'precondition_failed' });
    expect(await putObject(sender, { ...PUT, ifAbsent: false })).toEqual({
      ok: false,
      error: 'precondition_failed',
    });
  });

  it('traduce el resto de fallos', async () => {
    for (const [err, esperado] of [
      [errorSdk('AccessDenied', 403), 'unauthorized'],
      [errorSdk('Error', 500), 'transient'],
      [errorSdk('Error', 400), 'invalid_response'],
    ] as const) {
      const { sender } = senderQueLanza(err);
      expect(await putObject(sender, PUT)).toEqual({ ok: false, error: esperado });
    }
  });
});

describe('getObjectStream', () => {
  it('devuelve el cuerpo SIN materializarlo', async () => {
    const { sender } = senderQueDevuelve({
      Body: { transformToWebStream: () => flujo('hola') },
      ContentType: 'application/pdf',
      ContentLength: 4,
    });

    const resultado = await getObjectStream(sender, { bucket: 'b', key: 'k' });

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.value.contentType).toBe('application/pdf');
    expect(resultado.value.byteSize).toBe(4);
    expect(resultado.value.body).toBeInstanceOf(ReadableStream);
  });

  it('un objeto borrado por el Lifecycle es not_found, no una excepción', async () => {
    const { sender } = senderQueLanza(errorSdk('NoSuchKey', 404));

    expect(await getObjectStream(sender, { bucket: 'b', key: 'k' })).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('una respuesta sin cuerpo es invalid_response', async () => {
    const { sender } = senderQueDevuelve({ ContentType: 'application/pdf' });

    expect(await getObjectStream(sender, { bucket: 'b', key: 'k' })).toEqual({
      ok: false,
      error: 'invalid_response',
    });
  });

  it('metadatos ausentes quedan en null, no inventados', async () => {
    const { sender } = senderQueDevuelve({
      Body: { transformToWebStream: () => flujo('x') },
    });

    const resultado = await getObjectStream(sender, { bucket: 'b', key: 'k' });

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.value.contentType).toBeNull();
    expect(resultado.value.byteSize).toBeNull();
  });
});

describe('headObject', () => {
  it('devuelve los metadatos sin cuerpo', async () => {
    const { sender } = senderQueDevuelve({ ContentType: 'image/png', ContentLength: 1234 });

    expect(await headObject(sender, { bucket: 'b', key: 'k' })).toEqual({
      ok: true,
      value: { contentType: 'image/png', byteSize: 1234 },
    });
  });

  it('traduce un 404', async () => {
    const { sender } = senderQueLanza(errorSdk('NotFound', 404));

    expect(await headObject(sender, { bucket: 'b', key: 'k' })).toEqual({
      ok: false,
      error: 'not_found',
    });
  });
});

describe('ningún resultado filtra nada del proveedor', () => {
  it('el fallo solo lleva nuestro código: ni mensaje, ni firma, ni credenciales', async () => {
    const err = new Error(
      'AWS4-HMAC-SHA256 Credential=ACCESSKEY123/20260819/auto/s3/aws4_request, Signature=deadbeef',
    ) as Error & { $metadata?: { httpStatusCode?: number } };
    err.name = 'AccessDenied';
    err.$metadata = { httpStatusCode: 403 };

    const { sender } = senderQueLanza(err);
    const resultado = await putObject(sender, PUT);

    const texto = JSON.stringify(resultado);
    expect(texto).toBe('{"ok":false,"error":"unauthorized"}');
    expect(texto).not.toContain('ACCESSKEY123');
    expect(texto).not.toContain('Signature');
    expect(texto).not.toContain('AWS4-HMAC-SHA256');
  });
});
