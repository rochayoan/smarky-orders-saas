import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // `server-only` lanza al importarse fuera de un Server Component. El propio
      // paquete trae `empty.js` para la condition `react-server`; se apunta ahí
      // para poder testear módulos server-only (repositorios, servicios).
      'server-only': fileURLToPath(
        new URL('./node_modules/server-only/empty.js', import.meta.url),
      ),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // Una veintena de tests hacen `await import('@/app/api/.../route')` DENTRO
    // del test: la primera importación transforma y carga todo el grafo de la
    // ruta (next/server, supabase-js…), y ese tiempo cuenta contra el timeout
    // del test. En reposo cabe de sobra en los 5 s por defecto; con la CPU
    // ocupada (lint, tsc o build en paralelo) el tiempo de import se triplicó
    // y tests sin ningún fallo lógico caían por timeout de forma intermitente.
    // 20 s sigue cortando un test colgado, sin castigar un import en frío.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
