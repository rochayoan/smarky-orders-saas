'use client';

import Image from 'next/image';
import { useState } from 'react';
import type { MenuItem } from '@/types';
import { productImage } from '@/lib/menu/catalog';

const TONES: Record<MenuItem['category'], string> = {
  plato: 'from-amber-200 to-amber-400',
  bebida: 'from-sky-200 to-sky-400',
  extra: 'from-orange-200 to-orange-400',
};

/**
 * Foto del producto, con placeholder propio (gradiente + emoji, sin red).
 *
 * Mientras `productImage(item).src` sea `null` no se pide ninguna imagen.
 * Si una foto real falla al cargar, cae al mismo placeholder.
 * Ver `public/menu/README.md` para agregar las fotos.
 */
export function ProductImage({
  item,
  className = '',
  sizes = '(max-width: 640px) 40vw, 200px',
}: {
  item: MenuItem;
  className?: string;
  sizes?: string;
}) {
  const image = productImage(item);
  const [failed, setFailed] = useState(false);
  const showPhoto = image.src !== null && !failed;

  return (
    <div
      className={`relative overflow-hidden bg-gradient-to-br ${TONES[item.category]} ${className}`}
    >
      {showPhoto ? (
        <Image
          src={image.src as string}
          alt={item.name}
          fill
          sizes={sizes}
          className="object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <span
          className="absolute inset-0 flex items-center justify-center text-4xl select-none"
          aria-hidden
        >
          {image.emoji}
        </span>
      )}
    </div>
  );
}
