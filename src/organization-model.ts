import mongoose, { Model } from 'mongoose';
import type { OrgRef } from './organization-domain';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INSTANCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;

export interface EngineerRelationship {
  principal_ref: string;
  engineer_name: string;
  service_contact?: string | null;
  real_telegram_identity?: string | null;
  priority?: number;
}
export interface SubstituteRelationship extends EngineerRelationship {
  replaces_ref: string;
  valid_from: Date;
  valid_until: Date;
}
export const OWNER_BINDING_SCHEMA = 'organization-owner-binding/v1' as const;
export interface OwnerBindingEvent {
  event: 'registered' | 'archived_by_rollback';
  at: Date;
  owner_version: number;
  plan_digest: string;
  operator: string;
}
/**
 * Owner-side registration evidence written only by the operator registration CLI
 * (src/organization-register-cli.ts). Never projected by the read repository/API.
 * It does not grant any permission: Workspace central authorization stays authoritative.
 */
export interface OwnerBinding {
  binding_schema: typeof OWNER_BINDING_SCHEMA;
  owner_principal_ref: string;
  owner_confirmation_ref: string;
  idempotency_key: string;
  name_key: string;
  plan_digest: string;
  receipt_digest: string;
  registered_owner_version: number;
  registered_at: Date;
  history: OwnerBindingEvent[];
}
export interface OrganizationRecord {
  org_ref: OrgRef;
  owner_version: number;
  status: 'active' | 'archived';
  display_name: string;
  service_contact?: string | null;
  primary_engineer?: EngineerRelationship | null;
  backup_engineers: EngineerRelationship[];
  substitutes: SubstituteRelationship[];
  owner_binding?: OwnerBinding;
  created_at?: Date;
  updated_at?: Date;
}

const safeText = { type: String, maxlength: 256, trim: true };
const EngineerSchema = new mongoose.Schema({
  principal_ref: { type: String, required: true, maxlength: 256, match: PRINCIPAL_PATTERN },
  engineer_name: { ...safeText, required: true },
  service_contact: { ...safeText, default: null },
  real_telegram_identity: { ...safeText, default: null },
  priority: { type: Number, min: 1 },
}, { _id: false });
const SubstituteSchema = new mongoose.Schema({
  principal_ref: { type: String, required: true, maxlength: 256, match: PRINCIPAL_PATTERN },
  engineer_name: { ...safeText, required: true },
  service_contact: { ...safeText, default: null },
  real_telegram_identity: { ...safeText, default: null },
  replaces_ref: { type: String, required: true, maxlength: 256, match: PRINCIPAL_PATTERN },
  valid_from: { type: Date, required: true },
  valid_until: { type: Date, required: true },
}, { _id: false });
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;
const OwnerBindingEventSchema = new mongoose.Schema({
  event: { type: String, enum: ['registered', 'archived_by_rollback'], required: true },
  at: { type: Date, required: true },
  owner_version: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  plan_digest: { type: String, required: true, match: DIGEST_PATTERN },
  operator: { ...safeText, required: true },
}, { _id: false });
const OwnerBindingSchema = new mongoose.Schema({
  binding_schema: { type: String, enum: [OWNER_BINDING_SCHEMA], required: true },
  owner_principal_ref: { type: String, required: true, maxlength: 256, match: PRINCIPAL_PATTERN },
  owner_confirmation_ref: { ...safeText, required: true },
  idempotency_key: { type: String, required: true, match: IDEMPOTENCY_PATTERN },
  name_key: { type: String, required: true, maxlength: 512 },
  plan_digest: { type: String, required: true, match: DIGEST_PATTERN },
  receipt_digest: { type: String, required: true, match: DIGEST_PATTERN },
  registered_owner_version: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  registered_at: { type: Date, required: true },
  history: { type: [OwnerBindingEventSchema], default: [] },
}, { _id: false });

export const OrganizationSchema = new mongoose.Schema<OrganizationRecord>({
  org_ref: {
    authority: { type: String, enum: ['support-bot'], required: true },
    instance: { type: String, required: true, maxlength: 128, match: INSTANCE_PATTERN },
    id: { type: String, required: true, lowercase: true, match: UUID_PATTERN },
  },
  owner_version: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  status: { type: String, enum: ['active', 'archived'], required: true },
  display_name: { ...safeText, required: true },
  service_contact: { ...safeText, default: null },
  primary_engineer: { type: EngineerSchema, default: null },
  backup_engineers: { type: [EngineerSchema], default: [] },
  substitutes: { type: [SubstituteSchema], default: [] },
  // Optional and absent on every pre-existing record; written only by the operator CLI.
  owner_binding: { type: OwnerBindingSchema, default: undefined },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, autoCreate: false, autoIndex: false });

OrganizationSchema.index({ 'org_ref.authority': 1, 'org_ref.instance': 1, 'org_ref.id': 1 }, { unique: true });
// Partial: records without owner_binding (legacy/other writers) are never constrained.
// Created explicitly by the registration CLI on apply only (autoIndex stays disabled).
OrganizationSchema.index({ 'owner_binding.idempotency_key': 1 },
  { unique: true, partialFilterExpression: { 'owner_binding.idempotency_key': { $type: 'string' } } });
OrganizationSchema.index({ 'org_ref.instance': 1, 'owner_binding.name_key': 1 },
  { unique: true, partialFilterExpression: { 'owner_binding.name_key': { $type: 'string' } } });
OrganizationSchema.pre('validate', function validateRelationships(next) {
  const backups = this.backup_engineers || [];
  const priorities = backups.map((b) => b.priority);
  const relationshipRefs = [this.primary_engineer?.principal_ref, ...backups.map((b) => b.principal_ref)].filter(Boolean) as string[];
  if (priorities.some((p) => !Number.isSafeInteger(p) || Number(p) < 1) || new Set(priorities).size !== priorities.length ||
      priorities.some((p, i) => i > 0 && Number(priorities[i - 1]) >= Number(p))) {
    return next(new Error('backup priorities must be unique, positive, and ordered'));
  }
  if (new Set(relationshipRefs).size !== relationshipRefs.length) return next(new Error('engineer relationships must be unique'));
  if ((this.substitutes || []).some((s) => !(s.valid_from instanceof Date) || !(s.valid_until instanceof Date) ||
      !Number.isFinite(s.valid_from.getTime()) || !Number.isFinite(s.valid_until.getTime()) || s.valid_from >= s.valid_until ||
      !relationshipRefs.includes(s.replaces_ref))) return next(new Error('invalid substitute interval or replacement'));
  next();
});

type ExistingModel = Pick<Model<any>, 'collection' | 'db'>;
export function createOrganizationModel(ticketModel: ExistingModel): Model<OrganizationRecord> {
  if (!ticketModel?.collection?.name || !ticketModel.db) throw new Error('existing ticket model is required');
  const collection = `${ticketModel.collection.name}_organizations`;
  const modelName = `${ticketModel.collection.name}_OrganizationOwner`;
  return (ticketModel.db.models[modelName] as Model<OrganizationRecord> | undefined) ||
    ticketModel.db.model<OrganizationRecord>(modelName, OrganizationSchema, collection, { overwriteModels: false });
}
