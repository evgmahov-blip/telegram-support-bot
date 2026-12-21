import { isAbsolute } from 'path';
import type { Model } from 'mongoose';
import { createCursorCodec, createHmacWorkloadVerifier, type ConsumeNonce } from './organization-auth';
import { createOrganizationModel } from './organization-model';
import { createMongooseOrganizationRepository } from './organization-repository';
import { createOrganizationReadRouter, type CentralAuthorizer } from './organization-router';
import { createAinokTicketRouter, PATH as TICKET_PATH, type OrgAiBindings } from './ainok-ticket-gateway';
import { validatePrincipalRef } from './organization-domain';
import * as log from './logger';
import { setTelegramHandoff, setTelegramResultView } from './ai-engineer-ui';

/** Server-owned dependencies, never supplied by a request or a browser. */
export interface PrivateOrganizationRuntimeBinding {
  sourceInstance: string;
  audience: string;
  keys: Readonly<Record<string, Buffer | string>>;
  allowedKeyIds: readonly string[];
  cursorSecret: Buffer | string;
  consumeNonce: ConsumeNonce;
  centralAuthorizer: CentralAuthorizer;
  /**
   * Optional AINOK2 ticket gateway (src/ainok-ticket-gateway.ts). Enabled only when both are present.
   * staffWorkload is a separate HMAC audience/key set: owner-read credentials can never sign ticket operations.
   */
  staffWorkload?: { audience: string; keys: Readonly<Record<string, Buffer | string>>; allowedKeyIds: readonly string[] };
  /** AINOK2 principal_ref -> registered staff Telegram ID. */
  staffPrincipals?: Readonly<Record<string, string>>;
  /**
   * Optional: organization UUID (of sourceInstance) -> exact AI catalog references {binding_id, binding_version}
   * that organization may see and hand off to. Absent: no organization gets AI resources.
   */
  staffAiBindings?: OrgAiBindings;
}

/** Fail closed unless the staff channel is fully separate from the owner-read channel. */
export function staffTicketVerifierConfig(binding: PrivateOrganizationRuntimeBinding) {
  const staff = binding.staffWorkload, principals = binding.staffPrincipals;
  if (!staff || !principals || typeof principals !== 'object') throw new Error('staff ticket binding incomplete');
  const ids = [...(staff.allowedKeyIds || [])];
  const material = (v: Buffer | string) => Buffer.from(v).toString('hex');
  const ownerMaterial = new Set([...Object.values(binding.keys || {}).map(material), material(binding.cursorSecret)]);
  if (!staff.audience || staff.audience === binding.audience || !ids.length
    || ids.some((id) => binding.allowedKeyIds.includes(id) || !staff.keys?.[id] || ownerMaterial.has(material(staff.keys[id])))) {
    throw new Error('staff workload must use its own audience and keys');
  }
  const entries = Object.entries(principals);
  if (!entries.length || entries.some(([principal, id]) => !validatePrincipalRef(principal) || typeof id !== 'string' || !/^\d{1,20}$/.test(id))) {
    throw new Error('invalid staff principal map');
  }
  return { keys: staff.keys, allowedKeyIds: ids, audience: staff.audience, sourceInstance: binding.sourceInstance,
    consumeNonce: binding.consumeNonce };
}

/** Mount on the existing HTTP server; an unavailable binding closes only this API. */
export function mountOrganizationRuntime(app: any, modulePath: unknown, ticketModel: Model<any>): void {
  let router: any;
  let tickets: any;
  if (modulePath) {
    try {
      if (typeof modulePath !== 'string' || !isAbsolute(modulePath)) throw new Error('absolute binding path required');
      // This is explicitly configured trusted server code, not a request-selected adapter.
      const binding: PrivateOrganizationRuntimeBinding = require(modulePath);
      if (typeof binding.consumeNonce !== 'function' || typeof binding.centralAuthorizer?.authorize !== 'function') {
        throw new Error('private dependencies unavailable');
      }
      const workloadVerifier = createHmacWorkloadVerifier(binding);
      const cursorCodec = createCursorCodec(binding.cursorSecret);
      const repository = createMongooseOrganizationRepository({
        organizationModel: createOrganizationModel(ticketModel), ticketModel,
        registeredInstance: binding.sourceInstance,
      });
      router = createOrganizationReadRouter({ sourceInstance: binding.sourceInstance,
        repository, workloadVerifier, cursorCodec, centralAuthorizer: binding.centralAuthorizer });
      if (binding.staffWorkload || binding.staffPrincipals) {
        // A broken staff binding closes only the ticket gateway; owner-read keeps working.
        try {
          tickets = createAinokTicketRouter({ sourceInstance: binding.sourceInstance,
            workloadVerifier: createHmacWorkloadVerifier(staffTicketVerifierConfig(binding)),
            centralAuthorizer: binding.centralAuthorizer, staffPrincipals: binding.staffPrincipals!,
            orgAiBindings: binding.staffAiBindings });
        } catch { tickets = undefined; log.error('AINOK2 ticket gateway binding unavailable; ticket access disabled'); }
        // The Telegram canary entry exists exactly when this gateway (its RBAC, staff map, org bindings) does.
        setTelegramHandoff(tickets ? tickets.telegramCanaryHandoff : null);
        setTelegramResultView(tickets ? tickets.telegramResultView : null);
      }
    } catch {
      // Never log key material, adapter errors, or central credentials.
      router = undefined; tickets = undefined; setTelegramHandoff(null); setTelegramResultView(null);
      log.error('Private organization API binding unavailable; access disabled');
    }
  }
  app.use((req: any, res: any, next: any) => {
    if (req.path !== '/internal/v1' && !req.path.startsWith('/internal/v1/')) return next();
    if (!router) return res.status(503).json({ schema_version: 1, error: 'source unavailable' });
    if (TICKET_PATH.test(req.path)) {
      if (!tickets) return res.status(503).json({ schema_version: 1, error: 'source unavailable' });
      return tickets(req, res, next);
    }
    // Keep the original full path: it is part of the workload signature.
    return router(req, res, next);
  });
}
