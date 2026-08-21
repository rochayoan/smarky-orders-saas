import 'server-only';
import { getServerEnv } from '@/lib/env/env';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { log } from '@/lib/log';
import { readPaymentProofStorageConfig } from '@/lib/storage/config';
import { putPaymentProof } from '@/lib/storage/payment-proof-storage';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import { createSupabasePaymentProofRepository } from './repository';
import { downloadPaymentProofMedia } from './media';
import {
  capturePaymentProof,
  type IntakeOutcome,
  type PaymentProofDownloadPort,
  type PaymentProofStoragePort,
} from './intake';

/**
 * CABLEADO DEL INTAKE — server-only (Fase 6D.2F.5D.5).
 *
 * Une los puertos reales con la lógica de `intake.ts`, que no conoce Supabase,
 * ni R2, ni Kapso. Aquí no hay ninguna decisión de negocio: solo construcción.
 *
 * Como todo lo que se inyecta en el webhook, el puerto es OPCIONAL. Sin él, el
 * pipeline se comporta exactamente como antes de esta fase — ése es el
 * interruptor de apagado.
 */

export interface PaymentProofIntakePort {
  capture(message: ProvenanceMessage): Promise<IntakeOutcome>;
}

/** Adaptador del almacenamiento. Traduce el resultado tipado a lo que pide el intake. */
function storagePort(): PaymentProofStoragePort {
  return {
    isConfigured: () => readPaymentProofStorageConfig() !== null,
    async put(input) {
      const resultado = await putPaymentProof({
        proofId: input.proofId,
        createdAt: input.createdAt,
        mimeType: input.mimeType,
        bytes: input.bytes,
      });

      if (!resultado.ok) return { ok: false, error: resultado.error };

      return {
        ok: true,
        key: resultado.key,
        provider: resultado.provider,
        namespace: resultado.namespace,
        storedAt: resultado.storedAt,
        expiresAt: resultado.expiresAt,
      };
    },
  };
}

/** Adaptador de la descarga. La clave de Kapso se lee aquí, nunca en el dominio. */
function downloadPort(): PaymentProofDownloadPort {
  return {
    async download(input) {
      const apiKey = getServerEnv().KAPSO_API_KEY ?? null;
      const resultado = await downloadPaymentProofMedia({
        attachment: input.attachment,
        apiKey,
      });

      if (!resultado.ok) return { ok: false, error: resultado.error };
      return { ok: true, bytes: resultado.bytes, mimeType: resultado.mimeType };
    },
  };
}

export function createPaymentProofIntake(): PaymentProofIntakePort {
  const repository = createSupabasePaymentProofRepository(getSupabaseAdmin());
  const storage = storagePort();
  const download = downloadPort();

  return {
    async capture(message) {
      const outcome = await capturePaymentProof(message, {
        repository,
        storage,
        download,
        // Reloj OPERATIVO: solo decide si un claim sigue vivo. La asociación usa
        // el instante del proveedor y no pasa por aquí.
        clock: () => new Date(),
      });

      // Observabilidad sin nada que pueda filtrar: ni teléfono, ni WAMID, ni
      // URL, ni nombre de archivo. El `proof_id` es nuestro y no identifica a
      // nadie por sí solo.
      log.info('payment_proof_intake', {
        result: outcome.result,
        ...('proofId' in outcome ? { proof_id: outcome.proofId } : {}),
        ...('reason' in outcome ? { reason: outcome.reason } : {}),
        ...('errorCode' in outcome ? { error_code: outcome.errorCode } : {}),
      });

      return outcome;
    },
  };
}
