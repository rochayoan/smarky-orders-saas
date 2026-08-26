import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { migraciones, prepararEsquema, ultimoCutoff, PGLOCAL_PORT } from '../../../evals/pg-local';

/**
 * GUARDIÁN DEL CUTOFF POR DEFECTO DEL ARNÉS (Subfase C, deuda cerrada).
 *
 * `prepararEsquema` tenía `hasta = '0024'` escrito a mano mientras su docstring
 * prometía «sigue a la migración más alta». Al entrar 0025 la promesa se rompió
 * sin que nada se pusiera en rojo: las llamadas sin cutoff preparaban un esquema
 * una migración por detrás, en verde y en silencio.
 *
 * Este archivo vive bajo `src/` —y no en `evals/`— A PROPÓSITO: la config de
 * evals solo incluye `*.eval.ts`, así que un test ahí no correría nunca en
 * `npm test`. Un guardián de regresión tiene que dispararse en la tirada
 * rutinaria, no solo cuando alguien levanta Postgres a mano.
 *
 * No necesita base de datos: `ultimoCutoff` lee la carpeta y la puerta del
 * cutoff lanza ANTES de abrir conexión.
 */

const RAIZ = fileURLToPath(new URL('../../../', import.meta.url));
const PG_LOCAL = join(RAIZ, 'evals/pg-local.ts');

/** Máximo prefijo, calculado aquí sin usar el helper que se está probando. */
function maximoPrefijoIndependiente(): string {
  const dir = join(RAIZ, 'supabase/migrations');
  const prefijos = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => f.slice(0, 4))
    .sort();
  return prefijos[prefijos.length - 1];
}

describe('ultimoCutoff — el default sale de la carpeta, no de un literal', () => {
  it('coincide con la migración más alta del repositorio', () => {
    expect(ultimoCutoff()).toBe(maximoPrefijoIndependiente());
  });

  it('hoy incluye 0025: el arnés ya no se queda una migración atrás', () => {
    expect(Number(ultimoCutoff())).toBeGreaterThanOrEqual(25);
  });

  it('el cutoff corresponde a exactamente una migración existente', () => {
    const coincidencias = migraciones().filter((m) => m.nombre.slice(0, 4) === ultimoCutoff());
    expect(coincidencias).toHaveLength(1);
  });

  it('NO queda ningún cutoff por defecto escrito a mano en el arnés', () => {
    // Es la regresión concreta que se cerró: si alguien vuelve a fijar un número
    // literal como default, este test lo delata aunque el número sea el correcto
    // HOY — porque dejará de serlo con la siguiente migración.
    const fuente = readFileSync(PG_LOCAL, 'utf8');
    expect(fuente).not.toMatch(/hasta\s*(?::\s*string\s*)?=\s*['"]\d{4}['"]/);
    expect(fuente).toContain('hasta: string = ultimoCutoff()');
  });

  it('el default no puede quedarse por detrás del máximo', () => {
    // Formulado como desigualdad y no como igualdad con '0025': así sigue
    // valiendo cuando entre 0026 sin que nadie edite este test.
    expect(Number(ultimoCutoff())).toBeGreaterThanOrEqual(Number(maximoPrefijoIndependiente()));
  });
});

describe('prepararEsquema — un cutoff explícito sigue mandando', () => {
  const LOCAL = `postgres://postgres:postgres@127.0.0.1:${PGLOCAL_PORT}/postgres`;

  it('rechaza un cutoff inexistente antes de tocar la base', async () => {
    await expect(prepararEsquema(LOCAL, '9999')).rejects.toThrow(/cutoff '9999'/);
  });

  it('rechaza un cutoff mal escrito (no se "corrige" solo)', async () => {
    await expect(prepararEsquema(LOCAL, '0O24')).rejects.toThrow(/cutoff '0O24'/);
  });

  it('la cadena vacía NO se confunde con "sin cutoff": no cae al default', async () => {
    // Es la trampa del cambio: si el default fuera `hasta || ultimoCutoff()`, un
    // '' pasaría a ser el esquema completo en silencio. Con un default de
    // parámetro, '' llega tal cual y la puerta 2 lo rechaza.
    await expect(prepararEsquema(LOCAL, '')).rejects.toThrow(/corresponde a 0 migraciones/);
  });

  it('un destino que no es el contenedor local se rechaza, con o sin cutoff', async () => {
    await expect(prepararEsquema('postgres://user:pw@db.supabase.co:5432/postgres')).rejects.toThrow(
      /destino rechazado/,
    );
  });
});
