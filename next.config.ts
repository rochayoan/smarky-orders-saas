import type { NextConfig } from "next";

/**
 * Cabeceras de la consola de conversaciones (`/conversaciones`, sandbox de
 * Meta). La consola envía mensajes y crea plantillas con un clic: no puede
 * cargarse dentro de un iframe de otro sitio (clickjacking), ni filtrar su URL
 * por Referer. En Production la ruta responde 404, así que no cambia nada ahí.
 */
const CONSOLE_SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/conversaciones/:path*", headers: CONSOLE_SECURITY_HEADERS }];
  },
};

export default nextConfig;
