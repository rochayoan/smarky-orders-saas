import { describe, it, expect } from 'vitest';
import { hasAbusiveLanguage, normalizeForAbuse, ABUSE_TERMS } from './abuse';

describe('hasAbusiveLanguage — lo que SÍ acierta', () => {
  it('los insultos que llegaron de verdad en Production', () => {
    expect(hasAbusiveLanguage('SOS una verga')).toBe(true);
    expect(hasAbusiveLanguage('Bue , no servís pa mierda')).toBe(true);
    expect(hasAbusiveLanguage('La verga es lo que me vas a mamar')).toBe(true);
  });

  it('mayúsculas, tildes y signos no lo esquivan', () => {
    expect(hasAbusiveLanguage('¡PELOTUDA!')).toBe(true);
    expect(hasAbusiveLanguage('sos un imbécil')).toBe(true);
  });

  it('letras repetidas y leet tampoco', () => {
    expect(hasAbusiveLanguage('putaaaaa')).toBe(true);
    expect(hasAbusiveLanguage('m1erd4')).toBe(true);
  });
});

describe('hasAbusiveLanguage — lo que NO puede acertar', () => {
  it('un cliente MOLESTO que no insulta no dispara nada', () => {
    // Es la frontera entera de esta señal: quejarse es legítimo y tiene que
    // seguir llegando al agente.
    expect(hasAbusiveLanguage('esto es un desastre, llevo media hora esperando')).toBe(false);
    expect(hasAbusiveLanguage('pésimo servicio, nunca más pido acá')).toBe(false);
    expect(hasAbusiveLanguage('la hamburguesa vino fría y es una basura')).toBe(false);
    expect(hasAbusiveLanguage('no me sirve, quiero hablar con alguien')).toBe(false);
  });

  it('los términos ambiguos que se dejaron FUERA de la lista', () => {
    expect(hasAbusiveLanguage('carajo, se me hizo tarde')).toBe(false);
    expect(hasAbusiveLanguage('hablo con el señor Gil?')).toBe(false);
    expect(hasAbusiveLanguage('no me responde tu bot, qué caca')).toBe(false);
  });

  it('un pedido normal, por soez que suene el habla', () => {
    expect(hasAbusiveLanguage('quiero una triple con papas para llevar')).toBe(false);
    expect(hasAbusiveLanguage('me la envía a casa por favor')).toBe(false);
  });

  it('no acierta DENTRO de otra palabra', () => {
    expect(hasAbusiveLanguage('tengo una disputa con el pago')).toBe(false);
    expect(hasAbusiveLanguage('la computadora no me abre el link')).toBe(false);
  });
});

describe('normalizeForAbuse', () => {
  it('minúsculas, tildes fuera, leet y repeticiones colapsadas', () => {
    expect(normalizeForAbuse('PÚTAAAA')).toBe('puta');
    expect(normalizeForAbuse('h0l4')).toBe('hola');
  });

  it('deja intactas las repeticiones de dos', () => {
    // `carro` no puede convertirse en `caro`: colapsar de dos rompería
    // palabras normales del español.
    expect(normalizeForAbuse('carro')).toBe('carro');
  });
});

describe('ABUSE_TERMS — la lista es auditable', () => {
  it('no tiene duplicados', () => {
    expect(new Set(ABUSE_TERMS).size).toBe(ABUSE_TERMS.length);
  });

  it('todos los términos están ya normalizados', () => {
    // Si uno entrara con tilde o mayúscula, nunca podría acertar: la búsqueda
    // corre sobre texto normalizado.
    for (const t of ABUSE_TERMS) expect(normalizeForAbuse(t)).toBe(t);
  });
});
