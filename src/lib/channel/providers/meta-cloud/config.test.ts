import { describe, it, expect } from 'vitest';
import {
  META_GRAPH_HOST,
  MetaCloudConfigError,
  readMetaCloudConfig,
  type MetaCloudEnv,
} from './config';
import { Secret } from '../../secret';

const APP_SECRET = '0123456789abcdef0123456789abcdef';
const VERIFY_TOKEN = 'verify-token-aleatorio-de-prueba-0123';

const completo: MetaCloudEnv = {
  META_CLOUD_ENABLED: 'true',
  META_APP_SECRET: APP_SECRET,
  META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
  META_GRAPH_API_VERSION: 'v24.0',
};

describe('readMetaCloudConfig — apagado salvo encendido explícito', () => {
  it('sin ninguna variable META_* (Production) → apagado', () => {
    expect(readMetaCloudConfig({})).toEqual({ enabled: false });
  });

  it('solo la cadena exacta `true` enciende', () => {
    for (const v of [undefined, '', 'TRUE', 'True', '1', 'yes', 'on', ' true', 'true ', 'false']) {
      expect(readMetaCloudConfig({ ...completo, META_CLOUD_ENABLED: v }), String(v)).toEqual({
        enabled: false,
      });
    }
  });

  it('apagado aunque el resto de variables estén presentes', () => {
    const { META_CLOUD_ENABLED: _, ...resto } = completo;
    void _;
    expect(readMetaCloudConfig(resto)).toEqual({ enabled: false });
  });
});

describe('readMetaCloudConfig — encendido', () => {
  it('completo → configuración con secretos envueltos', () => {
    const cfg = readMetaCloudConfig(completo);
    expect(cfg.enabled).toBe(true);
    if (!cfg.enabled) return;
    expect(cfg.appSecret).toBeInstanceOf(Secret);
    expect(cfg.verifyToken).toBeInstanceOf(Secret);
    expect(cfg.appSecret.reveal()).toBe(APP_SECRET);
    expect(cfg.verifyToken.reveal()).toBe(VERIFY_TOKEN);
    expect(cfg.graphApiVersion).toBe('v24.0');
    expect(cfg.graphBaseUrl).toBe('https://graph.facebook.com/v24.0');
  });

  it('serializar la configuración no filtra secretos', () => {
    const texto = JSON.stringify(readMetaCloudConfig(completo));
    expect(texto).not.toContain(APP_SECRET);
    expect(texto).not.toContain(VERIFY_TOKEN);
  });

  it('el host es la constante de Meta, no una variable', () => {
    expect(META_GRAPH_HOST).toBe('https://graph.facebook.com');
    const cfg = readMetaCloudConfig(completo);
    if (cfg.enabled) expect(cfg.graphBaseUrl.startsWith(`${META_GRAPH_HOST}/`)).toBe(true);
  });
});

describe('readMetaCloudConfig — encendido a medias es un ERROR, no «apagado»', () => {
  function errorDe(env: MetaCloudEnv): MetaCloudConfigError {
    try {
      readMetaCloudConfig(env);
    } catch (e) {
      expect(e).toBeInstanceOf(MetaCloudConfigError);
      return e as MetaCloudConfigError;
    }
    throw new Error('se esperaba MetaCloudConfigError');
  }

  it('nombra TODAS las variables que faltan', () => {
    const e = errorDe({ META_CLOUD_ENABLED: 'true' });
    expect(e.variables).toEqual([
      'META_APP_SECRET',
      'META_WEBHOOK_VERIFY_TOKEN',
      'META_GRAPH_API_VERSION',
    ]);
    expect(e.code).toBe('meta_cloud_misconfigured');
  });

  it('rechaza secretos demasiado cortos', () => {
    expect(errorDe({ ...completo, META_APP_SECRET: 'corto' }).variables).toEqual(['META_APP_SECRET']);
    expect(errorDe({ ...completo, META_WEBHOOK_VERIFY_TOKEN: 'abc' }).variables).toEqual([
      'META_WEBHOOK_VERIFY_TOKEN',
    ]);
  });

  /** La versión entra en la URL: no puede inyectar rutas ni hosts. */
  it('rechaza versiones que no son `vNN.N`', () => {
    for (const v of ['24.0', 'v24', 'v24.0/', '/v24.0', 'v24.0/../../me', 'v9.0', 'latest', 'v24.0?x=1']) {
      expect(errorDe({ ...completo, META_GRAPH_API_VERSION: v }).variables, v).toEqual([
        'META_GRAPH_API_VERSION',
      ]);
    }
  });

  it('el mensaje de error no contiene ningún valor', () => {
    const e = errorDe({ ...completo, META_GRAPH_API_VERSION: 'malformada' });
    expect(e.message).not.toContain(APP_SECRET);
    expect(e.message).not.toContain(VERIFY_TOKEN);
    expect(e.message).not.toContain('malformada');
    expect(e.message).toContain('META_GRAPH_API_VERSION');
  });
});
