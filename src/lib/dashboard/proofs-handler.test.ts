import { describe, it, expect, vi } from 'vitest';
import {
  PDF_CONTENT_DISPOSITION,
  handleProofFileRequest,
  handleUnassignedProofsRequest,
  safeProofFilename,
  type ProofFileDeps,
  type ProofFileRow,
  type ProofStreamResult,
  type UnassignedProofsDeps,
} from './proofs-handler';
import type { UnassignedProofView } from './proof-view';

const AHORA = Date.parse('2026-08-21T18:00:00.000Z');
const MANANA = '2026-08-22T18:00:00.000Z';
const AYER = '2026-08-20T18:00:00.000Z';
const ID = '11111111-2222-4333-8444-555555555555';

const CLAVE_SECRETA = 'lafija/2026/08/11111111-2222-4333-8444-555555555555.jpg';

function peticion(id: string | null = ID): Request {
  const url = id === null
    ? 'https://panel.example/api/dashboard/proofs/file'
    : `https://panel.example/api/dashboard/proofs/file?id=${encodeURIComponent(id)}`;
  return new Request(url);
}

function filaAlmacenada(over: Partial<ProofFileRow> = {}): ProofFileRow {
  return {
    captureStatus: 'stored',
    storageKey: CLAVE_SECRETA,
    storageExpiresAt: MANANA,
    mediaMimeType: 'image/jpeg',
    ...over,
  };
}

/**
 * Un flujo que cuenta si alguien le pidió datos. Sirve para demostrar que el
 * handler NO materializa el cuerpo: si lo hubiera leído para meterlo en un
 * `Uint8Array`, el contador subiría.
 */
function flujoVigilado(): { stream: ReadableStream<Uint8Array>; lecturas: () => number } {
  let lecturas = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      lecturas += 1;
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  return { stream, lecturas: () => lecturas };
}

function deps(over: Partial<ProofFileDeps> = {}): ProofFileDeps {
  return {
    isAuthorized: () => true,
    findProof: async () => filaAlmacenada(),
    openStream: async () => ({ ok: true, body: flujoVigilado().stream, byteSize: 3 }),
    now: () => AHORA,
    ...over,
  };
}

describe('proofs-handler · el orden de comprobaciones', () => {
  it('sin sesión → 401 y la base NO se consulta', async () => {
    const findProof = vi.fn();
    const openStream = vi.fn();

    const res = await handleProofFileRequest(
      peticion(),
      deps({ isAuthorized: () => false, findProof, openStream }),
    );

    expect(res.status).toBe(401);
    // Lo importante no es el código: es que un desconocido no puede averiguar,
    // ni por diferencia de tiempos, si un proof_id existe.
    expect(findProof).not.toHaveBeenCalled();
    expect(openStream).not.toHaveBeenCalled();
  });

  it('sesión inválida o caducada → 401 (es la misma comprobación)', async () => {
    // `isRequestAuthorized` devuelve false tanto por cookie ausente como por
    // firma inválida o TTL vencido: aquí solo hay un camino.
    const res = await handleProofFileRequest(peticion(), deps({ isAuthorized: () => false }));

    expect(res.status).toBe(401);
    expect(await res.text()).toContain('sesión');
  });

  it('id que no es UUID → 400, sin consultar la base', async () => {
    const findProof = vi.fn();

    for (const malo of [
      'no-es-uuid',
      '',
      '11111111-2222-4333-8444',
      "11111111-2222-4333-8444-555555555555' or '1'='1",
      '../../etc/passwd',
      'lafija/2026/08/objeto.jpg',
    ]) {
      const res = await handleProofFileRequest(peticion(malo), deps({ findProof }));
      expect(res.status, malo).toBe(400);
    }

    const sinId = await handleProofFileRequest(peticion(null), deps({ findProof }));
    expect(sinId.status).toBe(400);
    expect(findProof).not.toHaveBeenCalled();
  });

  it('comprobante inexistente → 404', async () => {
    const res = await handleProofFileRequest(peticion(), deps({ findProof: async () => null }));

    expect(res.status).toBe(404);
  });

  it('el id se normaliza a minúsculas antes de consultar', async () => {
    const findProof = vi.fn(async () => filaAlmacenada());

    await handleProofFileRequest(peticion(ID.toUpperCase()), deps({ findProof }));

    expect(findProof).toHaveBeenCalledWith(ID);
  });
});

describe('proofs-handler · estados del archivo, decididos SIN tocar R2', () => {
  it('capturando → 409 y R2 no se toca', async () => {
    const openStream = vi.fn();

    const res = await handleProofFileRequest(
      peticion(),
      deps({
        findProof: async () => filaAlmacenada({ captureStatus: 'capturing', storageKey: null, storageExpiresAt: null }),
        openStream,
      }),
    );

    expect(res.status).toBe(409);
    expect(await res.text()).toBe('El comprobante se está guardando.');
    expect(openStream).not.toHaveBeenCalled();
  });

  it('captura fallida → 409, NO 410: nunca llegó a almacenarse', async () => {
    const res = await handleProofFileRequest(
      peticion(),
      deps({
        findProof: async () => filaAlmacenada({ captureStatus: 'failed', storageKey: null, storageExpiresAt: null }),
      }),
    );

    // `410 Gone` afirma que el recurso EXISTIÓ y ya no está. Aquí nunca hubo
    // archivo, y un reintento del intake todavía podría guardarlo.
    expect(res.status).toBe(409);
    const cuerpo = await res.text();
    expect(cuerpo).toBe('No se pudo guardar el comprobante.');
    expect(cuerpo).not.toContain('unauthorized');
    expect(cuerpo).not.toContain('transient');
    expect(cuerpo).not.toContain('30 días');
  });

  it('la frontera 409/410 es «llegó a existir o no», y queda congelada', async () => {
    const estado = async (over: Partial<ProofFileRow>) =>
      (
        await handleProofFileRequest(
          peticion(),
          deps({ findProof: async () => filaAlmacenada(over) }),
        )
      ).status;

    // Nunca hubo archivo → 409.
    expect(
      await estado({ captureStatus: 'capturing', storageKey: null, storageExpiresAt: null }),
    ).toBe(409);
    expect(
      await estado({ captureStatus: 'failed', storageKey: null, storageExpiresAt: null }),
    ).toBe(409);
    // Hubo archivo y ya no está → 410.
    expect(await estado({ storageExpiresAt: AYER })).toBe(410);
  });

  it('caducado en la base → 410 y R2 no se toca', async () => {
    const openStream = vi.fn();

    const res = await handleProofFileRequest(
      peticion(),
      deps({ findProof: async () => filaAlmacenada({ storageExpiresAt: AYER }), openStream }),
    );

    expect(res.status).toBe(410);
    expect(await res.text()).toContain('30 días');
    // Preguntarle a R2 por un archivo que la base ya dice caducado sería una
    // llamada de red para confirmar algo que ya sabemos.
    expect(openStream).not.toHaveBeenCalled();
  });

  it('MIME fuera de la lista blanca → 415 y R2 NO se toca', async () => {
    const openStream = vi.fn();

    for (const mime of ['image/svg+xml', 'text/html', 'application/zip', 'image/jpg', null]) {
      const res = await handleProofFileRequest(
        peticion(),
        deps({ findProof: async () => filaAlmacenada({ mediaMimeType: mime }), openStream }),
      );
      expect(res.status, String(mime)).toBe(415);
    }

    expect(openStream).not.toHaveBeenCalled();
  });

  it('fila stored sin storage_key → 410 neutral, no una excepción', async () => {
    const res = await handleProofFileRequest(
      peticion(),
      deps({ findProof: async () => filaAlmacenada({ storageKey: null }) }),
    );

    expect(res.status).toBe(410);
    // Tampoco aquí sabemos que haya expirado nada: la fila es incoherente.
    expect(await res.text()).not.toContain('30 días');
  });
});

describe('proofs-handler · lo que responde R2', () => {
  it('not_found con caducidad FUTURA → 410 con texto NEUTRAL', async () => {
    const res = await handleProofFileRequest(
      peticion(),
      deps({ openStream: async () => ({ ok: false, error: 'not_found' }) }),
    );

    // R2 es la autoridad sobre el archivo, no sobre nuestros datos: que el
    // objeto no esté no convierte la fila en corrupta. Sigue siendo 410 —estuvo
    // y ya no está— pero SIN los 30 días: según nuestra propia metadata ese
    // plazo aún no se había cumplido, así que explicarlo con la retención sería
    // inventarse la causa.
    expect(res.status).toBe(410);
    const cuerpo = await res.text();
    expect(cuerpo).toBe('El comprobante ya no está disponible.');
    expect(cuerpo).not.toContain('30 días');
  });

  it('SOLO la expiración conocida por metadata menciona los 30 días', async () => {
    // Congelado: los cuatro textos son distintos y no se confunden entre sí.
    const porMetadata = await handleProofFileRequest(
      peticion(),
      deps({ findProof: async () => filaAlmacenada({ storageExpiresAt: AYER }) }),
    );
    const porR2 = await handleProofFileRequest(
      peticion(),
      deps({ openStream: async () => ({ ok: false, error: 'not_found' }) }),
    );
    const sinConfigurar = await handleProofFileRequest(
      peticion(),
      deps({ openStream: async () => ({ ok: false, error: 'not_configured' }) }),
    );
    const capturaFallida = await handleProofFileRequest(
      peticion(),
      deps({
        findProof: async () =>
          filaAlmacenada({ captureStatus: 'failed', storageKey: null, storageExpiresAt: null }),
      }),
    );

    expect(await porMetadata.text()).toContain('30 días');
    for (const res of [porR2, sinConfigurar, capturaFallida]) {
      expect(await res.text()).not.toContain('30 días');
    }
  });

  it('not_configured → 503, y NO dice que expiró', async () => {
    const res = await handleProofFileRequest(
      peticion(),
      deps({ openStream: async () => ({ ok: false, error: 'not_configured' }) }),
    );

    expect(res.status).toBe(503);
    const cuerpo = await res.text();
    expect(cuerpo).toBe('El archivo no está disponible temporalmente.');
    // Decir «expiró» sería falso: no ha caducado nada, falta configuración.
    expect(cuerpo).not.toContain('30 días');
    // Y no se filtra QUÉ falta configurar.
    expect(cuerpo).not.toContain('R2');
    expect(cuerpo).not.toContain('bucket');
  });

  it('cualquier otro fallo de storage → 503 genérico', async () => {
    const res = await handleProofFileRequest(
      peticion(),
      deps({ openStream: async () => ({ ok: false, error: 'unavailable' }) }),
    );

    expect(res.status).toBe(503);
  });

  it('una excepción de la base no se convierte en 500 con detalles', async () => {
    const res = await handleProofFileRequest(
      peticion(),
      deps({
        findProof: async () => {
          throw new Error('column "storage_key" does not exist');
        },
      }),
    );

    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('storage_key');
  });
});

describe('proofs-handler · respuesta correcta', () => {
  const CASOS: Array<[string, string]> = [
    ['image/jpeg', 'jpg'],
    ['image/png', 'png'],
    ['image/webp', 'webp'],
    ['image/gif', 'gif'],
    ['application/pdf', 'pdf'],
  ];

  for (const [mime, ext] of CASOS) {
    it(`${mime} → 200 con Content-Type exacto y extensión .${ext}`, async () => {
      const res = await handleProofFileRequest(
        peticion(),
        deps({ findProof: async () => filaAlmacenada({ mediaMimeType: mime }) }),
      );

      expect(res.status).toBe(200);
      // El Content-Type sale de NUESTRA lista blanca, no del que devuelva R2.
      expect(res.headers.get('Content-Type')).toBe(mime);
      expect(res.headers.get('Content-Disposition')).toContain(`.${ext}"`);
    });
  }

  it('las cabeceras de seguridad están en la respuesta con éxito', async () => {
    const res = await handleProofFileRequest(peticion(), deps());

    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it('y TAMBIÉN en las respuestas de error', async () => {
    // Un 410 se pinta en una pestaña del navegador igual que un 200.
    const res = await handleProofFileRequest(
      peticion(),
      deps({ findProof: async () => filaAlmacenada({ storageExpiresAt: AYER }) }),
    );

    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
  });

  it('las imágenes van inline', async () => {
    const res = await handleProofFileRequest(peticion(), deps());

    expect(res.headers.get('Content-Disposition')).toBe(
      'inline; filename="comprobante-11111111.jpg"',
    );
  });

  it('el PDF usa la disposición elegida, y solo el PDF', async () => {
    const res = await handleProofFileRequest(
      peticion(),
      deps({ findProof: async () => filaAlmacenada({ mediaMimeType: 'application/pdf' }) }),
    );

    expect(res.headers.get('Content-Disposition')).toBe(
      `${PDF_CONTENT_DISPOSITION}; filename="comprobante-11111111.pdf"`,
    );
    // La constante es el ÚNICO sitio donde se decide: si la verificación real
    // obliga a `attachment`, se cambia ahí y la CSP no se toca.
    expect(['inline', 'attachment']).toContain(PDF_CONTENT_DISPOSITION);
  });

  it('Content-Length solo cuando el tamaño es autoritativo', async () => {
    const conTamano = await handleProofFileRequest(
      peticion(),
      deps({ openStream: async () => ({ ok: true, body: flujoVigilado().stream, byteSize: 4096 }) }),
    );
    expect(conTamano.headers.get('Content-Length')).toBe('4096');

    // Si R2 no lo dio, se omite: inventarlo desde `media_byte_size` sería
    // anunciar una longitud que no viene del cuerpo que se está enviando.
    const sinTamano = await handleProofFileRequest(
      peticion(),
      deps({ openStream: async () => ({ ok: true, body: flujoVigilado().stream, byteSize: null }) }),
    );
    expect(sinTamano.headers.get('Content-Length')).toBeNull();

    for (const basura of [-1, 3.5, Number.NaN]) {
      const res = await handleProofFileRequest(
        peticion(),
        deps({
          openStream: async (): Promise<ProofStreamResult> => ({
            ok: true,
            body: flujoVigilado().stream,
            byteSize: basura,
          }),
        }),
      );
      expect(res.headers.get('Content-Length'), String(basura)).toBeNull();
    }
  });

  it('la key de storage sale de la BASE y llega intacta a R2', async () => {
    const openStream = vi.fn(async () => ({
      ok: true as const,
      body: flujoVigilado().stream,
      byteSize: 3,
    }));

    await handleProofFileRequest(peticion(), deps({ openStream }));

    expect(openStream).toHaveBeenCalledWith(CLAVE_SECRETA);
  });

  it('la key de storage NO aparece en ninguna cabecera de la respuesta', async () => {
    const res = await handleProofFileRequest(peticion(), deps());

    const cabeceras = JSON.stringify([...res.headers.entries()]);
    expect(cabeceras).not.toContain('lafija/');
    expect(cabeceras).not.toContain('.jpg"'.replace('.jpg"', 'storage'));
    expect(cabeceras).not.toContain(CLAVE_SECRETA);
  });

  it('el cuerpo es el FLUJO: no se materializan los bytes', async () => {
    // Un flujo que NUNCA produce nada y NUNCA se cierra. Si el handler juntara
    // los bytes para construir la respuesta, se quedaría esperando para siempre
    // y la carrera la ganaría el temporizador.
    //
    // ── Por qué el presupuesto es generoso y no ajustado ──────────────────
    //
    // Lo que separa las dos hipótesis NO es «rápido contra lento»: es «finito
    // contra infinito». Un handler que bufereara este flujo no tardaría medio
    // segundo de más, se quedaría esperando PARA SIEMPRE. Así que cualquier
    // presupuesto por encima del ruido del planificador distingue exactamente
    // lo mismo, y uno ajustado solo añade una forma de fallar que no tiene
    // nada que ver con la propiedad.
    //
    // Con 300 ms este test falló una vez en una máquina cargada. El handler no
    // hace E/S real —los dobles resuelven en el acto—, así que su trabajo son
    // microsegundos: agotar 300 ms solo puede significar que el proceso no
    // llegó a ejecutarse a tiempo, no que bufereara nada.
    const PRESUPUESTO_MS = 2_000;

    const eterno = new ReadableStream<Uint8Array>({
      pull() {
        /* silencio deliberado: no llega ni un byte */
      },
    });

    const resultado = await Promise.race([
      handleProofFileRequest(
        peticion(),
        deps({ openStream: async () => ({ ok: true, body: eterno, byteSize: null }) }),
      ),
      new Promise<'BLOQUEADO'>((r) => setTimeout(() => r('BLOQUEADO'), PRESUPUESTO_MS)),
    ]);

    expect(resultado, 'el handler se quedó esperando al cuerpo').not.toBe('BLOQUEADO');
    const res = resultado as Response;
    expect(res.status).toBe(200);
    expect(res.body).toBeInstanceOf(ReadableStream);
    // Y sale sin leer: un PDF de 8 MB pasa sin convertirse en un Uint8Array.
    expect(res.bodyUsed).toBe(false);
  });
});

describe('proofs-handler · el nombre del archivo lo fabricamos nosotros', () => {
  it('es prefijo fijo + 8 hex del id + extensión de la lista blanca', () => {
    expect(safeProofFilename(ID, 'jpg')).toBe('comprobante-11111111.jpg');
  });

  it('no puede contener CRLF, comillas ni punto y coma', () => {
    // Los tres ingredientes están acotados: un literal, ocho caracteres de un
    // UUID ya validado y una extensión de la lista. No hay por dónde inyectar.
    const nombre = safeProofFilename(ID, 'pdf');

    expect(nombre).toMatch(/^comprobante-[0-9a-f]{8}\.(jpg|png|webp|gif|pdf)$/);
    for (const veneno of ['\r', '\n', '"', ';']) {
      expect(nombre).not.toContain(veneno);
    }
  });

  it('media_filename ni siquiera llega al handler', async () => {
    // No es que se sanee: es que `ProofFileRow` no tiene ese campo, así que un
    // nombre con CRLF dentro no tiene ninguna ruta hasta una cabecera.
    const fila = filaAlmacenada() as unknown as Record<string, unknown>;
    fila.mediaFilename = 'malicioso"\r\nSet-Cookie: robada=1.jpg';

    const res = await handleProofFileRequest(
      peticion(),
      deps({ findProof: async () => fila as unknown as ProofFileRow }),
    );

    const cabeceras = JSON.stringify([...res.headers.entries()]);
    expect(cabeceras).not.toContain('malicioso');
    expect(cabeceras).not.toContain('Set-Cookie');
    expect(res.headers.get('Content-Disposition')).toBe(
      'inline; filename="comprobante-11111111.jpg"',
    );
  });
});

describe('proofs-handler · bandeja de sin asignar', () => {
  const VISTA: UnassignedProofView = {
    proofId: ID,
    receivedAt: '2026-08-21T17:30:00.000Z',
    contentType: 'image',
    mimeType: 'image/jpeg',
    byteSize: 40_000,
    matchMethod: 'ambiguous',
    candidateCount: 3,
    availability: 'available',
    expiresAt: MANANA,
    reviewStatus: 'pending_review',
    reviewedAt: null,
    attemptId: null,
    routingException: null,
    isDuplicate: false,
    customerPhoneMasked: '*******4203',
  };

  function trayDeps(over: Partial<UnassignedProofsDeps> = {}): UnassignedProofsDeps {
    return {
      isAuthorized: () => true,
      listUnassigned: async () => [VISTA],
      now: () => AHORA,
      ...over,
    };
  }

  it('sin sesión → 401 y no se consulta nada', async () => {
    const listUnassigned = vi.fn();

    const res = await handleUnassignedProofsRequest(
      new Request('https://panel.example/api/dashboard/proofs/unassigned'),
      trayDeps({ isAuthorized: () => false, listUnassigned }),
    );

    expect(res.status).toBe(401);
    expect(listUnassigned).not.toHaveBeenCalled();
  });

  it('devuelve las vistas en JSON', async () => {
    const res = await handleUnassignedProofsRequest(
      new Request('https://panel.example/api/dashboard/proofs/unassigned'),
      trayDeps(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ proofs: [VISTA] });
  });

  it('recibe el reloj operativo, que es lo que decide la disponibilidad', async () => {
    const listUnassigned = vi.fn(async () => []);

    await handleUnassignedProofsRequest(
      new Request('https://panel.example/api/dashboard/proofs/unassigned'),
      trayDeps({ listUnassigned }),
    );

    expect(listUnassigned).toHaveBeenCalledWith(AHORA);
  });

  it('un fallo de la base NO filtra el detalle', async () => {
    const res = await handleUnassignedProofsRequest(
      new Request('https://panel.example/api/dashboard/proofs/unassigned'),
      trayDeps({
        listUnassigned: async () => {
          throw new Error('relation "payment_proofs" does not exist');
        },
      }),
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal_error' });
  });
});
