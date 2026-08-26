import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAYMENT_QR_URL } from './messages';

/**
 * EL QR BANCARIO: FUENTE, ASSET E IDENTIDAD (Subfase A).
 *
 * ── Qué cambió y por qué ────────────────────────────────────────────────────
 *
 * El QR de pago pasó de `qr.png` (BCP) a `qrfija.png` (ZA$). Es un cambio de
 * DESTINATARIO del dinero, no un cambio de imagen: a partir del deploy, todo lo
 * que paguen los clientes va a la cuenta del QR nuevo. Por eso este archivo
 * vigila tres cosas distintas y no una sola.
 *
 *   1. que la única fuente de verdad apunte al asset nuevo;
 *   2. que NINGUNA ruta de producción conserve la anterior;
 *   3. que el archivo servido sea exactamente el que se auditó.
 *
 * ── Por qué la regla NO es «nadie nombra qr.png» ────────────────────────────
 *
 * Porque `transport.test.ts` usa `https://x/qr.png` como URL ficticia para
 * probar el transporte, y esos fixtures son deliberados. Una regla por
 * subcadena los mataría y alguien los «arreglaría» borrándolos, que es
 * justamente perder cobertura. Lo que se prohíbe es la URL de PRODUCCIÓN y la
 * ruta `/payment/qr.png`, y solo fuera de los tests.
 *
 * ── LA PUERTA DE IDENTIDAD ──────────────────────────────────────────────────
 *
 * El asset actual VENCE EL 30/AGO/2026 y va a sustituirse por uno de vigencia
 * anual CONSERVANDO EL MISMO NOMBRE. Un guardián que solo comprobara «existe y
 * es PNG» dejaría pasar esa sustitución en silencio, y un QR bancario que entra
 * sin mirar es dinero que se va a una cuenta que nadie verificó.
 *
 * Por eso se fija la IDENTIDAD: sha256, dimensiones, tipo de color, profundidad
 * y tamaño exacto. Cualquier archivo distinto pone estas pruebas en rojo.
 *
 * PARA SUSTITUIR EL QR HAY QUE REGISTRAR DE NUEVO, EN EL MISMO COMMIT:
 *
 *   · sha256 del archivo nuevo          (nodo: createHash('sha256'))
 *   · dimensiones, tipo de color y bits (los imprime la propia prueba al fallar)
 *   · tamaño exacto en bytes
 *   · la fecha de vencimiento LEÍDA A OJO en la imagen
 *   · la confirmación de que se escaneó con un teléfono y lleva a la cuenta
 *     correcta
 *
 * El vencimiento NO se lee automáticamente: haría falta OCR, y un OCR que
 * acierte el 99 % de las veces es peor que ninguno para decidir sobre dinero.
 * Se lee a ojo y se anota en el mensaje del commit.
 */

// ── LA IDENTIDAD REGISTRADA ────────────────────────────────────────────────
//
// Verificado el 2026-08-25 sobre `public/payment/qrfija.png`:
//   destinatario  VILLAGOMEZ PEREZ EDUIN · ZA$ · cuenta 1011698799
//   vencimiento   30/Ago/2026   (leído a ojo en la imagen)
//   escaneo       comprobado manualmente
const QR_SHA256 = '7db21c90c1b2c982da0c7349964e0ab69c421bc8e8a8dc610003d215bb345276';
const QR_BYTES = 1_163_554;
const QR_WIDTH = 1080;
const QR_HEIGHT = 1536;
/** 6 = RGBA en la tabla de tipos de color de la especificación PNG. */
const QR_COLOR_TYPE = 6;
const QR_BIT_DEPTH = 8;

/** Fixtures deliberados del transporte. Recuento en HEAD 8c87a85. */
const FIXTURES_TRANSPORTE = 2;

const URL_NUEVA = 'https://la-fija-orders.vercel.app/payment/qrfija.png';
const URL_ANTERIOR = 'https://la-fija-orders.vercel.app/payment/qr.png';
const RUTA_ANTERIOR = '/payment/qr.png';

const raizSrc = () => fileURLToPath(new URL('../..', import.meta.url));
const raizRepo = () => fileURLToPath(new URL('../../..', import.meta.url));

/** Todo `src/`, recursivo. */
function archivosDeSrc(): string[] {
  const pendientes = [raizSrc()];
  const encontrados: string[] = [];

  while (pendientes.length > 0) {
    const dir = pendientes.pop() as string;
    for (const entrada of readdirSync(dir, { withFileTypes: true })) {
      const ruta = join(dir, entrada.name);
      if (entrada.isDirectory()) {
        pendientes.push(ruta);
        continue;
      }
      if (/\.tsx?$/.test(entrada.name)) encontrados.push(ruta);
    }
  }
  return encontrados;
}

const relativo = (ruta: string) => ruta.slice(raizSrc().length).replace(/\\/g, '/');

/** Solo producción: los `.test.*` quedan fuera —incluido este archivo—. */
const esProduccion = (rel: string) => !/\.test\.tsx?$/.test(rel);

const asset = () => readFileSync(join(raizRepo(), 'public', 'payment', 'qrfija.png'));

/** CRC-32 de la especificación PNG (polinomio 0xEDB88320). */
const TABLA_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = TABLA_CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface Chunk {
  tipo: string;
  longitud: number;
  crcValido: boolean;
}

/** Recorre los chunks. `finOffset` es dónde acabó IEND: lo que sobre es basura. */
function recorrerChunks(b: Buffer): { chunks: Chunk[]; finOffset: number } {
  const chunks: Chunk[] = [];
  let off = 8; // tras la firma

  while (off + 8 <= b.length) {
    const longitud = b.readUInt32BE(off);
    const tipo = b.subarray(off + 4, off + 8).toString('ascii');
    const fin = off + 8 + longitud + 4;
    if (fin > b.length) {
      chunks.push({ tipo, longitud, crcValido: false });
      return { chunks, finOffset: b.length };
    }
    const esperado = b.readUInt32BE(off + 8 + longitud);
    chunks.push({
      tipo,
      longitud,
      crcValido: esperado === crc32(b.subarray(off + 4, off + 8 + longitud)),
    });
    off = fin;
    if (tipo === 'IEND') break;
  }
  return { chunks, finOffset: off };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · LA FUENTE DE VERDAD
// ═══════════════════════════════════════════════════════════════════════════

describe('Subfase A · la única fuente de verdad del QR', () => {
  it('`PAYMENT_QR_URL` apunta al asset nuevo', () => {
    // Por igualdad del VALOR importado, no por inspección del texto: esto es lo
    // que de verdad viaja a WhatsApp.
    expect(PAYMENT_QR_URL).toBe(URL_NUEVA);
  });

  it('y ya NO apunta al anterior', () => {
    expect(PAYMENT_QR_URL).not.toBe(URL_ANTERIOR);
    expect(PAYMENT_QR_URL).not.toContain(RUTA_ANTERIOR);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2 · NINGUNA RUTA DE PRODUCCIÓN CONSERVA LA ANTERIOR
// ═══════════════════════════════════════════════════════════════════════════

describe('Subfase A · GUARDIÁN: la URL anterior no sobrevive en producción', () => {
  it('el recorrido cubre `src/` entero', () => {
    // Sin esto, un fallo de ruta dejaría las dos pruebas de abajo pasando por
    // vacío, que es la peor forma de pasar.
    const archivos = archivosDeSrc().map(relativo);
    expect(archivos.length).toBeGreaterThan(300);
    expect(archivos).toContain('lib/kapso/messages.ts');
    expect(archivos).toContain('lib/orders/notifications/web-notify.ts');
    expect(archivos.filter(esProduccion).length).toBeGreaterThan(100);
  });

  it('ningún archivo de producción usa la URL de Production anterior', () => {
    const culpables = archivosDeSrc()
      .filter((r) => esProduccion(relativo(r)))
      .filter((r) => readFileSync(r, 'utf8').includes(URL_ANTERIOR))
      .map(relativo);

    expect(culpables).toEqual([]);
  });

  it('ningún archivo de producción usa la ruta `/payment/qr.png`', () => {
    // Cubre cualquier reintroducción por otra vía: relativa, otro dominio, o
    // recompuesta. `/payment/qrfija.png` NO casa con este patrón.
    const culpables = archivosDeSrc()
      .filter((r) => esProduccion(relativo(r)))
      .filter((r) => readFileSync(r, 'utf8').includes(RUTA_ANTERIOR))
      .map(relativo);

    expect(culpables).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3 y 4 · LOS ARCHIVOS EN DISCO
// ═══════════════════════════════════════════════════════════════════════════

describe('Subfase A · el asset servido', () => {
  it('`public/payment/qr.png` YA NO existe', () => {
    // Dejarlo publicado mantendría accesible en internet un QR con el nombre y
    // la cuenta de otra persona, que ya no recibe estos pagos.
    expect(existsSync(join(raizRepo(), 'public', 'payment', 'qr.png'))).toBe(false);
  });

  it('`public/payment/qrfija.png` existe', () => {
    expect(existsSync(join(raizRepo(), 'public', 'payment', 'qrfija.png'))).toBe(true);
  });

  it('no queda ningún otro QR bancario servido desde `public/payment/`', () => {
    const dir = join(raizRepo(), 'public', 'payment');
    expect(readdirSync(dir).sort()).toEqual(['qrfija.png']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5 · ES UN PNG REAL
// ═══════════════════════════════════════════════════════════════════════════

describe('Subfase A · el asset es un PNG íntegro', () => {
  it('firma PNG correcta, y NO es un JPEG renombrado', () => {
    const b = asset();
    expect(b.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    // Un JPEG empieza por FF D8. WhatsApp admite ambos, pero un archivo que
    // miente sobre su tipo es un archivo que nadie revisó.
    expect(b[0] === 0xff && b[1] === 0xd8).toBe(false);
  });

  it('el primer chunk es un IHDR válido', () => {
    const b = asset();
    const { chunks } = recorrerChunks(b);
    expect(chunks[0].tipo).toBe('IHDR');
    expect(chunks[0].longitud).toBe(13);
    expect(chunks[0].crcValido).toBe(true);
  });

  it('termina en IEND y NO hay bytes después', () => {
    const b = asset();
    const { chunks, finOffset } = recorrerChunks(b);
    expect(chunks[chunks.length - 1].tipo).toBe('IEND');
    // Datos tras IEND son carga oculta o un archivo truncado y recompuesto.
    expect(b.length - finOffset).toBe(0);
  });

  it('todos los CRC de chunk son íntegros', () => {
    const { chunks } = recorrerChunks(asset());
    const rotos = chunks.filter((c) => !c.crcValido).map((c) => c.tipo);
    expect(rotos).toEqual([]);
    expect(chunks.length).toBeGreaterThan(2); // IHDR + IDAT… + IEND
  });

  it('contiene datos de imagen (al menos un IDAT)', () => {
    const { chunks } = recorrerChunks(asset());
    expect(chunks.some((c) => c.tipo === 'IDAT')).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6 · LA IDENTIDAD REGISTRADA — la puerta que falla mañana a propósito
// ═══════════════════════════════════════════════════════════════════════════

describe('Subfase A · PUERTA: la identidad exacta del QR auditado', () => {
  it('sha256 y tamaño coinciden con los registrados', () => {
    // Si esto falla, el archivo NO es el que se auditó. Antes de actualizar
    // estas constantes hay que leer el vencimiento a ojo y escanear el QR.
    const b = asset();
    expect(createHash('sha256').update(b).digest('hex')).toBe(QR_SHA256);
    expect(b.length).toBe(QR_BYTES);
  });

  it('dimensiones, profundidad y tipo de color coinciden', () => {
    const b = asset();
    expect(b.readUInt32BE(16)).toBe(QR_WIDTH);
    expect(b.readUInt32BE(20)).toBe(QR_HEIGHT);
    expect(b[24]).toBe(QR_BIT_DEPTH);
    expect(b[25]).toBe(QR_COLOR_TYPE);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 7 · LOS FIXTURES DELIBERADOS SIGUEN AHÍ
// ═══════════════════════════════════════════════════════════════════════════

describe('Subfase A · los fixtures ficticios no se tocan', () => {
  it('`transport.test.ts` conserva sus `https://x/qr.png`', () => {
    // Son URLs ficticias del transporte, no la del negocio. Este guardián
    // existe para que nadie los borre «limpiando» la ruta anterior: perder esos
    // fixtures sería perder cobertura del transporte, no ganar seguridad.
    const src = readFileSync(join(raizSrc(), 'lib', 'kapso', 'transport.test.ts'), 'utf8');
    expect(src.split('https://x/qr.png').length - 1).toBe(FIXTURES_TRANSPORTE);
  });
});
