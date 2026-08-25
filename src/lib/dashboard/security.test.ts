import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const componentsDir = fileURLToPath(new URL('../../components/dashboard', import.meta.url));
const componentFiles = readdirSync(componentsDir).filter((f) => f.endsWith('.tsx'));
const componentSrc = (f: string) => readFileSync(`${componentsDir}/${f}`, 'utf8');

describe('seguridad — service_role nunca en el cliente', () => {
  it('14. ningún componente del dashboard importa el cliente service_role ni la clave', () => {
    for (const f of componentFiles) {
      const src = componentSrc(f);
      expect(src, f).not.toContain('@/lib/supabase/server');
      expect(src, f).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
      expect(src, f).not.toContain('@/lib/dashboard/data-source');
    }
  });

  it('14. los componentes cliente no importan módulos server-only (auth/data-source)', () => {
    for (const f of componentFiles) {
      const src = componentSrc(f);
      if (!src.includes("'use client'")) continue;
      expect(src, f).not.toContain('@/lib/dashboard/auth');
    }
  });

  it('los módulos server-only declaran server-only y usan service_role solo ahí', () => {
    expect(read('./data-source.ts')).toContain("import 'server-only'");
    expect(read('./auth.ts')).toContain("import 'server-only'");
  });
});

describe('seguridad — sin NEXT_PUBLIC', () => {
  it('15. ni los componentes ni la lógica del dashboard usan NEXT_PUBLIC_', () => {
    for (const f of componentFiles) expect(componentSrc(f), f).not.toContain('NEXT_PUBLIC');
    expect(read('./data-source.ts')).not.toContain('NEXT_PUBLIC');
    expect(read('./auth.ts')).not.toContain('NEXT_PUBLIC');
  });

  it('15. las variables del dashboard en env.ts no son NEXT_PUBLIC_', () => {
    const env = read('../env/env.ts');
    expect(env).toContain('DASHBOARD_PASSWORD');
    expect(env).toContain('DASHBOARD_SESSION_SECRET');
    expect(env).not.toMatch(/NEXT_PUBLIC_DASHBOARD/);
  });
});

describe('seguridad — el dashboard no altera notificaciones ni alertas', () => {
  it('20. el adaptador de datos solo LEE order_notifications (nunca update/insert/delete)', () => {
    const src = read('./data-source.ts');
    // Cada referencia a order_notifications debe ir seguida solo de .select.
    expect(src).toContain("from('order_notifications')");
    expect(src).not.toMatch(/order_notifications'\)[\s\S]{0,80}\.(update|insert|delete|upsert)\(/);
    // La única escritura permitida es sobre orders.status.
    expect(src).toMatch(/from\('orders'\)\s*\.update\(\{ status/);
  });

  it('20. las Server Actions no tocan order_notifications ni Telegram', () => {
    // 6D.3.B: el cableado de la decisión se extrajo a `decide-attempt.ts`. La
    // prohibición se comprueba en LOS DOS sitios, no en el que la tenía antes:
    // si solo se mirara la acción, bastaría con mover una línea al módulo
    // compartido para saltársela sin que nada se pusiera rojo.
    for (const src of [
      read('../../app/dashboard/actions.ts'),
      read('../payment-proof/decide-attempt.ts'),
    ]) {
      expect(src).not.toMatch(/from\(\s*['"]order_notifications['"]/);
      expect(src).not.toMatch(/@\/lib\/alerts|createTelegramAlertSender/);
      // Y NUNCA el transporte de WhatsApp directamente: el único saliente que
      // sale del panel va por el puerto de payment-proof, con texto constante.
      expect(src).not.toMatch(/@\/lib\/kapso/);
      expect(src).not.toContain('sendText');
    }
  });

  it('5D.9H: el ÚNICO WhatsApp del panel es el aviso de pago confirmado', () => {
    // Hasta 5D.9H el panel no mandaba ningún mensaje, y el test anterior lo
    // congelaba. Producto decidió una excepción concreta y esto la acota: un
    // solo saliente, con texto constante, y solo tras ganar el CAS de accepted.
    const actions = read('../../app/dashboard/actions.ts');
    const notice = read('../../lib/payment-proof/accepted-notice.ts');

    // 6D.3.B: el aviso se enchufa ahora en el flujo compartido y la acción
    // delega en él. La garantía es la misma —un solo saliente, por el puerto de
    // payment-proof— y se comprueba en el sitio donde el cableado vive hoy.
    expect(actions).toContain('decidePaymentAttempt');
    expect(read('../payment-proof/decide-attempt.ts')).toContain(
      'createPaymentProofAcceptedNotice',
    );
    // `updateOrderStatusAction` sigue sin mandar nada: el aviso cuelga de
    // `notifyAccepted`, que solo existe en la revisión de comprobantes.
    const estado = actions.slice(
      actions.indexOf('export async function updateOrderStatusAction'),
      actions.indexOf('export type ReviewAttemptActionResult'),
    );
    expect(estado).not.toContain('Notice');
    expect(estado).not.toContain('notify');

    // El texto es una constante, no algo que redacte un modelo.
    expect(notice).toContain("const PAYMENT_ACCEPTED_NOTICE_TEXT = 'Pago confirmado");
    expect(notice).not.toMatch(/openai|OPENAI|model/i);

    // 5D.9I: la asignación manual NO abre un segundo saliente. El cliente ya
    // recibió el acuse al mandar el comprobante; asignarlo a un pedido es una
    // decisión interna y no le cambia nada a él.
    const asignar = actions.slice(
      actions.indexOf('export async function assignPaymentProofAction'),
      actions.indexOf('export type ProofCandidatesActionResult'),
    );
    expect(asignar).not.toContain('Notice');
    expect(asignar).not.toContain('notify');
    expect(asignar).not.toMatch(/@\/lib\/kapso|sendText|sendMessage/);
  });

  it('5D.9I: el módulo de asignación no conoce ningún transporte de mensajes', () => {
    // No basta con que la acción no llame a nadie: el módulo puro tampoco debe
    // tener por dónde. Sin puerto de envío, no hay forma de añadirlo por
    // descuido en una fase futura sin que este test lo diga.
    // Se miran solo las LÍNEAS DE CÓDIGO: los comentarios de ese módulo
    // explican precisamente que no se manda ningún WhatsApp, y buscarlos ahí
    // haría fallar el test por decir la verdad.
    const assignment = read('./proof-assignment.ts')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');

    expect(assignment).not.toMatch(/@\/lib\/kapso|sendText|sendMessage|whatsapp/i);
    expect(assignment).not.toContain('notify');
    // Y tampoco toca el estado del pedido.
    expect(assignment).not.toContain('preparing');
    expect(assignment).not.toMatch(/orders\.status|updateStatus/);
  });

  it('5D.9H: el aviso no expone datos del pago ni del cliente', () => {
    const notice = read('../../lib/payment-proof/accepted-notice.ts');
    const texto = notice.slice(notice.indexOf('PAYMENT_ACCEPTED_NOTICE_TEXT'));
    const constante = texto.slice(0, texto.indexOf('\n'));

    // Ni monto, ni banco, ni referencia, ni número de pedido, ni interpolación.
    expect(constante).not.toMatch(/\$\{|ORD-|Bs|detected|amount|bank|reference/i);
    // Y los logs del cableado no llevan teléfono, WAMID ni cuerpo del proveedor.
    const service = read('../../lib/payment-proof/service.ts');
    const bloque = service.slice(service.indexOf('createPaymentProofAcceptedNotice'));
    expect(bloque).toMatch(/log\.info\('payment_proof_accepted_notice', \{ result: outcome \}\)/);
    expect(bloque).not.toMatch(/log\.\w+\([^)]*customerPhone/);
    expect(bloque).not.toMatch(/log\.\w+\([^)]*wamid/);
  });
});

describe('accesibilidad y responsive', () => {
  it('19. el shell define layout responsive (sidebar de escritorio + menú móvil)', () => {
    const shell = componentSrc('DashboardShell.tsx');
    expect(shell).toMatch(/lg:/); // breakpoints de escritorio
    expect(shell).toContain('Abrir menú'); // toggle móvil
  });

  it('el badge de estado no comunica solo con color (incluye la etiqueta)', () => {
    const badge = componentSrc('StatusBadge.tsx');
    expect(badge).toContain('meta.label');
  });
});

describe('presentación 6A.2', () => {
  it('la lista usa el formatter Bs centralizado (nunca "BOB " literal)', () => {
    const list = componentSrc('OrderList.tsx');
    expect(list).toContain('formatMoney');
    for (const f of componentFiles) expect(componentSrc(f), f).not.toContain('BOB ');
  });

  it('la tarjeta ofrece acción contextual respetando las transiciones existentes', () => {
    const list = componentSrc('OrderList.tsx');
    expect(list).toContain('primaryActionFor');
    // La acción rápida usa la Server Action existente (no crea transiciones nuevas).
    expect(componentSrc('OrdersDashboard.tsx')).toContain('updateOrderStatusAction');
  });

  it('el estado vacío tiene título y explicación', () => {
    const list = componentSrc('OrderList.tsx');
    expect(list).toContain('No hay pedidos');
    expect(list).toContain('No encontramos pedidos');
  });

  it('las tarjetas de resumen usan el lenguaje operativo 6C (sin "Confirmados")', () => {
    const cards = componentSrc('SummaryCards.tsx');
    for (const label of ['Pedidos de hoy', 'En preparación', 'En camino / Listos', 'Entregados']) {
      expect(cards).toContain(label);
    }
    expect(cards).not.toContain('Confirmados');
  });

  it('los nombres de cliente se normalizan visualmente en lista y detalle', () => {
    expect(componentSrc('OrderList.tsx')).toContain('formatCustomerName');
    expect(componentSrc('OrderDetailPanel.tsx')).toContain('formatCustomerName');
  });
});

describe('microajustes 6A.3', () => {
  it('el drawer usa una única región scrollable y el footer no se superpone al contenido', () => {
    const panel = componentSrc('OrderDetailPanel.tsx');
    // El contenedor raíz no scrollea; solo el área de contenido (evita doble scrollbar).
    expect(panel).toMatch(/<aside[^>]*flex[^>]*flex-col[^>]*overflow-hidden/);
    expect(panel).toMatch(/min-h-0 flex-1 overflow-y-auto[^"]*pb-8/);
    // El footer deja de ser sticky: es un hermano flex fijo que nunca tapa el contenido.
    expect(panel).not.toContain('sticky bottom-0');
    expect(panel).toMatch(/<footer[^>]*shrink-0/);
  });

  it('las Summary Cards usan iconos SVG monocromáticos accesibles (sin emojis)', () => {
    const cards = componentSrc('SummaryCards.tsx');
    // Ya no hay emojis.
    for (const emoji of ['📋', '🕒', '🕐', '🍳', '✅', '🎉']) {
      expect(cards).not.toContain(emoji);
    }
    // Iconos SVG decorativos con currentColor y ocultos a lectores de pantalla.
    expect(cards).toContain('<svg');
    expect(cards).toContain('stroke="currentColor"');
    expect(cards).toContain('aria-hidden="true"');
    expect(cards).toContain('focusable="false"');
    // Se conserva la barra de color y las etapas operativas.
    expect(cards).toMatch(/absolute inset-y-0 left-0 w-1/);
    for (const label of ['Pedidos de hoy', 'En preparación', 'En camino / Listos', 'Entregados']) {
      expect(cards).toContain(label);
    }
  });

  it('el detalle operativo aplica el formatter visual de teléfono', () => {
    const panel = componentSrc('OrderDetailPanel.tsx');
    expect(panel).toContain('formatPhone');
    expect(panel).toMatch(/formatPhone\(detail\.contactPhone\)/);
  });

  it('el header se compacta en móvil sin perder información (restaura tamaños en escritorio)', () => {
    const header = componentSrc('DashboardHeader.tsx');
    expect(header).toMatch(/text-xl[^"]*sm:text-2xl/); // título más pequeño en móvil
    expect(header).toContain('Pedidos');
    expect(header).toContain('Actualizar');
    expect(header).toMatch(/Actualizado|Sin actualizar/);
  });
});

describe('seguridad 5D.6 — comprobantes de pago', () => {
  /**
   * Barreras leyendo el FUENTE. No sustituyen a `proof-view.test.ts` —eso prueba
   * comportamiento— sino que impiden que un campo prohibido reaparezca en el
   * cliente por otra vía: una prop nueva, un `console.log`, un `data-` de debug.
   */
  const PROHIBIDOS = [
    'storage_key',
    'storageKey',
    'storage_namespace',
    'storageNamespace',
    'storage_provider',
    'source_message_id',
    'sourceMessageId',
    'context_message_id',
    'contextMessageId',
    'media_sha256',
    'mediaSha256',
    'media_filename',
    'mediaFilename',
    'capture_error_code',
    'captureErrorCode',
  ];

  it('ningún componente del dashboard menciona un campo prohibido', () => {
    for (const f of componentFiles) {
      const src = componentSrc(f);
      for (const campo of PROHIBIDOS) {
        expect(src, `${f} menciona ${campo}`).not.toContain(campo);
      }
    }
  });

  it('ningún componente accede al almacenamiento ni al SDK de S3', () => {
    // Todo acceso al archivo pasa por nuestro endpoint autenticado.
    for (const f of componentFiles) {
      const src = componentSrc(f);
      expect(src, f).not.toContain('@/lib/storage');
      expect(src, f).not.toContain('@aws-sdk/client-s3');
      expect(src, f).not.toContain('getPaymentProofStream');
      // Ni URLs de R2 ni del proveedor: el navegador solo conoce nuestra ruta.
      expect(src, f).not.toContain('r2.cloudflarestorage.com');
      expect(src, f).not.toContain('lookaside.fbsbx.com');
    }
  });

  it('el componente del comprobante pide el archivo a nuestra propia ruta', () => {
    const section = componentSrc('PaymentSection.tsx');
    expect(section).toContain('proofFileUrl');
    // Sin URL firmada, sin URL pública, sin credenciales.
    expect(section).not.toContain('X-Amz-');
    expect(section).not.toContain('getSignedUrl');
  });

  it('la fuente de datos de comprobantes es server-only y no selecciona *', () => {
    const src = read('./proofs-data-source.ts');
    expect(src).toContain("import 'server-only'");
    expect(src).not.toContain(".select('*')");
    // `storage_key` se lee AQUÍ y solo aquí, en la capa servidor.
    expect(src).toContain('storage_key');
  });

  it('5D.8: el panel muta la decisión SOLO por la Server Action', () => {
    // Este test sustituye al candado de 5D.6 («todavía no se puede mutar»), que
    // existía para congelar la decisión hasta que se tomara. Ya está tomada, así
    // que lo que se congela ahora es CÓMO se muta: por la acción y por nada más.
    const section = componentSrc('PaymentSection.tsx');

    expect(section).toContain('reviewPaymentAttemptAction');
    // Nada de escribir a mano por HTTP desde el navegador: sin endpoint propio,
    // el CSRF lo cubre el chequeo de Origin de las Server Actions.
    expect(section).not.toMatch(/method:\s*'(POST|PATCH|PUT|DELETE)'/);
    expect(section).not.toMatch(/fetch\(/);
    // Y jamás toca Supabase desde el cliente.
    expect(section).not.toContain('@supabase/supabase-js');
    expect(section).not.toContain('payment_proofs');
  });

  it('5D.9J: la decisión no puede volver a `pending_review`', () => {
    // La monotonía es la única trazabilidad posible sin `reviewed_by`: si una
    // decisión pudiera deshacerse, no quedaría rastro de cuál era.
    const review = read('./attempt-review.ts');
    const rpc = read('../../../supabase/migrations/0022_payment_attempt_rpcs.sql');

    expect(review).toContain("ATTEMPT_DECISIONS = ['accepted', 'rejected'] as const");
    // El CAS solo sale DE `pending_review`; nunca entra. La guarda vive en el
    // WHERE de la RPC, dentro de la misma transacción que la escritura.
    const decide = rpc.slice(rpc.indexOf('create function public.decide_payment_attempt'));
    const cas = decide.slice(decide.indexOf('update public.payment_attempts'));
    expect(cas.slice(0, 400)).toMatch(
      /set review_status = p_decision[\s\S]{0,300}and review_status = 'pending_review'/,
    );
    expect(decide).toContain("p_decision not in ('accepted', 'rejected')");
  });

  it('5D.9J: la decisión NO toca captura, análisis, almacenamiento ni el pedido', () => {
    const rpc = read('../../../supabase/migrations/0022_payment_attempt_rpcs.sql');
    const decide = rpc.slice(
      rpc.indexOf('create function public.decide_payment_attempt'),
      rpc.indexOf('create function public.assign_payment_proof_to_order_v2'),
    );

    // El UPDATE escribe exactamente dos columnas, y sobre `payment_attempts`.
    expect(decide).toContain('update public.payment_attempts');
    expect(decide).not.toContain('update public.payment_proofs');
    expect(decide).not.toContain('update public.orders');
    for (const intocable of [
      'capture_status',
      'analysis_status',
      'storage_key',
      'match_method',
      'order_id       =',
    ]) {
      expect(decide, `el UPDATE toca ${intocable}`).not.toContain(`${intocable} =`);
    }
    // Y la acción no cambia el estado operativo del pedido.
    expect(read('../../app/dashboard/actions.ts')).not.toMatch(
      /reviewPaymentAttemptAction[\s\S]*?updateStatus/,
    );
  });

  it('5D.9J: `payment_proofs.review_status` ya no lo escribe NADIE del panel', () => {
    // La propiedad que cierra el corte: una sola autoridad sobre el dinero.
    // Mientras hubiera dos columnas escribibles, podrían decir lo contrario la
    // una de la otra y nadie se enteraría hasta que un cliente reclamara.
    const source = read('./proofs-data-source.ts');

    expect(source).not.toContain('casReview');
    expect(source).not.toMatch(/\.update\(\{[\s\S]{0,120}review_status: decision/);
  });

  it('5D.8: el chip de la lista es un booleano, sin datos del comprobante', () => {
    const list = componentSrc('OrderList.tsx');
    const view = read('./order-view.ts');

    expect(list).toContain('order.paymentReviewPending');
    // Nada identificable ni sensible viaja en el polling de 12 s.
    for (const prohibido of ['proofId', 'mimeType', 'detectedAmount', 'customerPhone']) {
      expect(list, `la lista expone ${prohibido}`).not.toContain(prohibido);
    }
    const item = view.slice(view.indexOf('interface OrderListItem'));
    expect(item.slice(0, item.indexOf('}'))).toContain('paymentReviewPending: boolean');
  });

  it('el panel no muestra datos de análisis, que todavía no existen', () => {
    for (const f of ['PaymentSection.tsx', 'UnassignedProofsTray.tsx', 'ExceptionTray.tsx']) {
      const src = componentSrc(f);
      for (const inventado of [
        'analysis',
        'classification',
        'confidence',
        'Banco',
        'Monto detectado',
        'Referencia',
      ]) {
        expect(src, `${f} menciona ${inventado}`).not.toContain(inventado);
      }
    }
  });

  it('la bandeja no expone el teléfono completo, solo el enmascarado', () => {
    const tray = componentSrc('UnassignedProofsTray.tsx');
    expect(tray).toContain('customerPhoneMasked');
    expect(tray).not.toContain('customerPhone}');
    expect(tray).not.toContain('contactPhone');
  });

  it('la bandeja NO se cuelga del polling de pedidos de 12 s', () => {
    const dashboard = componentSrc('OrdersDashboard.tsx');
    // El ciclo principal sigue sin saber nada de comprobantes.
    expect(dashboard).not.toContain('payment_proofs');
    expect(dashboard).not.toContain('proofs/unassigned');
    // La bandeja trae su propio ciclo, más lento.
    expect(componentSrc('UnassignedProofsTray.tsx')).toContain('30_000');
  });

  it('5D.8: el indicador de la lista significa TRABAJO, no «hay archivo»', () => {
    // Sustituye al candado de 5D.6. El chip solo puede encenderse por un
    // comprobante que espera decisión humana: `pending_review`. Un archivo ya
    // revisado no da trabajo y no debe llamar la atención de nadie.
    const source = read('./proofs-data-source.ts');
    const i = source.indexOf('export async function selectOrderIdsWithPendingReview');
    const consulta = source.slice(i, i + 900);

    expect(consulta).toContain("eq('review_status', 'pending_review')");
    expect(consulta).not.toContain('capture_status');
    expect(consulta).not.toContain('analysis_');
    // Ni siquiera se trae el id del comprobante: solo el del pedido.
    expect(consulta).toContain("select('order_id')");
    expect(consulta).not.toMatch(/select\('id/);
  });
});
