import { memberTeams } from './service-teams';
import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import cache from './cache';
import { Messenger, TicketPriority } from './interfaces';
import * as log from './logger'
import { isManualRecipient, MANUAL_USER_PREFIX } from './manual-ticket-guard';
import type { EngineerTask } from './ai-engineer';
import { authorityUpdate } from './ai-engineer-authority';
import { commonRouting } from './routing-contract';
import type { RoutingPlan } from './routing-contract';

// Lazy config accessors — defer reading cache.config until runtime
// to avoid circular module initialization issues (index → migrate → db → cache)
function getMongoUri(): string {
  return cache.config?.mongodb_uri || process.env.MONGO_URI || 'mongodb://localhost:27017/support';
}

function getCollectionName(): string {
  return process.env.MONGO_COLLECTION || `bot_${cache.config?.owner_id || 'support'}`;
}

export type TicketStatus = 'open' | 'waiting_user' | 'closed';

export interface ISupportee extends mongoose.Document {
  ai_epoch?: number;
  ai_engineer?: EngineerTask | null;
  ai_engineer_draft?: import('./ai-engineer-ui').EngineerDraft | null;
  ticketId: number;
  userid: string;
  internalIds: Array<number> | null;
  name: string | null;
  messenger: Messenger;
  status: TicketStatus;
  category: string | null;
  // Team collaboration fields
  assigned_to: string | null;
  tags: string[];
  priority: TicketPriority;
  // AI triage fields
  triage_category: string | null;
  triage_summary: string | null;
  sentiment_score: number | null;
  // Analytics fields
  first_response_at: Date | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  staff_card_chat_id: string | null;
  staff_card_message_id: number | null;
  staff_card_thread_id: number | null;
  pending_reply_prompt_id: number | null;
  pending_reply_staff_id: string | null;
  pending_reply_expires_at: Date | null;
  pending_reply_kind: 'reply' | 'note' | null;
  pending_reply_chat_id: string | null;
  pending_reply_thread_id: number | null;
  pending_reply_origin_message_id: number | null;
  pending_reply_version: number;
  pending_reply_claim: string | null;
  pending_reply_claimed_at: Date | null;
  staff_card_claim: string | null;
  staff_card_claimed_at: Date | null;
  pending_action_token: string | null;
  pending_action_type: string | null;
  pending_action_expires_at: Date | null;
  pending_action_actor_id: string | null;
  pending_new_request: boolean;
  // Manual external tickets (phone/email/in-person): staff-only intake data, no client transport.
  linked_client_id?: string | null;
  client_link_audit?: Array<Record<string, unknown>>;
  // Internal staff-only audit of ticket organization corrections (same atomic write as the binding).
  organization_audit?: Array<Record<string, unknown>>;
  manual_source: ManualSource | null;
  external_client: string | null;
  external_contact: string | null;
  created_by: string | null;
  manual_request_key: string | null;
  intake_digest?: string;
  // Organization name as declared by the client when this ticket was created.
  // Identification metadata only: never verified membership, OrgRef or permission.
  declared_organization: string | null;
  // Explicit common visibility for an owned ticket; unassigned tickets are always common.
  common_visible: boolean;
  common_visible_since?: Date | null;
  // Durable feed record for the latest explicit return to the common queue.
  common_return_notice?: CommonReturnNotice | null;
  // Resolution version written for the closure that produced the current closed state.
  closure_resolution_version: number | null;
  routing?: import('./routing-contract').TicketRouting | null;
  organization_ref?: import('./routing-contract').RoutingOrgRef | null;
  organization_owner_version?: number | null;
  organization_binding_version?: number | null;
  // PR93 PL09 Windows asset link (src/ainok-windows-link.ts): staff-internal, never shown to Telegram, AI or client.
  windows_link?: Record<string, unknown> | null;
  windows_link_revision?: number;
  windows_link_audit?: Array<Record<string, unknown>>;
}

/**
 * pending → sending → sent | pending (Telegram rejected, retried) | unknown (no auto-repeat) | failed | superseded.
 * prior_card is the canonical card known at the first claim: a different card proves a new visible record.
 */
export type CommonReturnNotice = {
  key: string; state: 'pending' | 'sending' | 'sent' | 'unknown' | 'failed' | 'superseded';
  at: Date; attempts: number; prior_card?: number | null; claimed_at?: Date | null;
  message_id?: number | null; via?: 'card' | 'notice' | null;
};
export const commonReturnNotice = (key: string, at: Date): CommonReturnNotice =>
  ({ key, state: 'pending', at, attempts: 0 });

export type ManualSource = 'phone' | 'email' | 'in_person' | 'other';
export const MANUAL_SOURCES: ManualSource[] = ['phone', 'email', 'in_person', 'other'];

export const SupporteeSchema = new mongoose.Schema<ISupportee>({
  ai_epoch: { type: Number, default: 0 },
  ai_engineer: { type: mongoose.Schema.Types.Mixed, default: null },
  ai_engineer_draft: { type: mongoose.Schema.Types.Mixed, default: null },
  ticketId: { type: Number, required: true, unique: true, alias: 'id' },
  userid: { type: String, required: true },
  internalIds: { type: [Number], required: false },
  name: { type: String, required: false },
  messenger: { type: String, required: true },
  status: { type: String, enum: ['open', 'waiting_user', 'closed'], default: 'open' },
  category: { type: String, default: null },
  assigned_to: { type: String, default: null },
  tags: { type: [String], default: [] },
  priority: { type: String, enum: ['low', 'normal', 'high', 'urgent'], default: 'normal' as TicketPriority },
  triage_category: { type: String, default: null },
  triage_summary: { type: String, default: null },
  sentiment_score: { type: Number, default: null },
  first_response_at: { type: Date, default: null },
  closed_at: { type: Date, default: null },
  staff_card_chat_id: { type: String, default: null },
  staff_card_message_id: { type: Number, default: null },
  staff_card_thread_id: { type: Number, default: null },
  pending_reply_prompt_id: { type: Number, default: null },
  pending_reply_staff_id: { type: String, default: null },
  pending_reply_expires_at: { type: Date, default: null },
  pending_reply_kind: { type: String, enum: ['reply', 'note'], default: null },
  pending_reply_chat_id: { type: String, default: null },
  pending_reply_thread_id: { type: Number, default: null },
  pending_reply_origin_message_id: { type: Number, default: null },
  pending_reply_version: { type: Number, default: 0 },
  pending_reply_claim: { type: String, default: null },
  pending_reply_claimed_at: { type: Date, default: null },
  staff_card_claim: { type: String, default: null },
  staff_card_claimed_at: { type: Date, default: null },
  pending_action_token: { type: String, default: null },
  pending_action_type: { type: String, default: null },
  pending_action_expires_at: { type: Date, default: null },
  pending_action_actor_id: { type: String, default: null },
  pending_new_request: { type: Boolean, default: false },
  linked_client_id: { type: String, default: null },
  client_link_audit: { type: [mongoose.Schema.Types.Mixed], default: [] },
  organization_audit: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  manual_source: { type: String, enum: MANUAL_SOURCES, default: null },
  external_client: { type: String, default: null },
  external_contact: { type: String, default: null },
  created_by: { type: String, default: null },
  manual_request_key: { type: String, required: false },
  intake_digest: String,
  declared_organization: { type: String, default: null },
  common_visible: { type: Boolean, default: false },
  common_visible_since: { type: Date, default: null },
  common_return_notice: { type: mongoose.Schema.Types.Mixed, default: null },
  closure_resolution_version: { type: Number, default: null },
  routing: { type: mongoose.Schema.Types.Mixed, default: null },
  organization_ref: { type: mongoose.Schema.Types.Mixed, default: null },
  organization_owner_version: { type: Number, default: null },
  organization_binding_version: { type: Number, default: null },
  // No defaults: legacy documents and every existing response keep their exact shape.
  windows_link: { type: mongoose.Schema.Types.Mixed, default: undefined },
  windows_link_revision: { type: Number, default: undefined },
  windows_link_audit: { type: [mongoose.Schema.Types.Mixed], default: undefined },
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
});

SupporteeSchema.index({ userid: 1, messenger: 1, ticketId: -1 });
SupporteeSchema.index({ internalIds: 1 });
SupporteeSchema.index({ status: 1, category: 1, assigned_to: 1 });
SupporteeSchema.index(
  { pending_reply_staff_id: 1, pending_reply_chat_id: 1, pending_reply_thread_id: 1 },
  { unique: true, partialFilterExpression: { pending_reply_staff_id: { $type: 'string' } } },
);
// One confirmed intake draft can never produce a second ticket, even across crash/retry.
SupporteeSchema.index(
  { manual_request_key: 1 },
  { unique: true, partialFilterExpression: { manual_request_key: { $type: 'string' } } },
);

const Supportee = mongoose.model(getCollectionName(), SupporteeSchema);

export { Supportee };

// --- New collections for team collaboration & analytics ---

export interface ITicketMessage extends mongoose.Document {
  ticketId: number;
  sender: 'user' | 'staff' | 'ai';
  sender_id: string;
  text: string;
  timestamp: Date;
  delivery_key?: string | null;
  delivered_at?: Date | null;
}

const TicketMessageSchema = new mongoose.Schema<ITicketMessage>({
  ticketId: { type: Number, required: true },
  sender: { type: String, enum: ['user', 'staff', 'ai'], required: true },
  sender_id: { type: String, default: '' },
  text: { type: String, required: true },
  timestamp: { type: Date, default: Date.now },
  delivery_key: { type: String, required: false },
  delivered_at: { type: Date, default: null },
});
TicketMessageSchema.index({ ticketId: 1, timestamp: -1 });
TicketMessageSchema.index(
  { delivery_key: 1 },
  { unique: true, partialFilterExpression: { delivery_key: { $type: 'string' } } },
);

const TicketMessage = mongoose.model('TicketMessage', TicketMessageSchema);

export interface IAnalyticsEvent extends mongoose.Document {
  event_id?: string;
  seq?: number;
  type: string;
  ticketId: number;
  timestamp: Date;
  agent_id: string | null;
  metadata: Record<string, any>;
}

const AnalyticsEventSchema = new mongoose.Schema<IAnalyticsEvent>({
  event_id: { type: String, required: false },
  seq: { type: Number, required: false },
  type: { type: String, required: true },
  ticketId: { type: Number, required: true },
  timestamp: { type: Date, default: Date.now },
  agent_id: { type: String, default: null },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
});
AnalyticsEventSchema.index({ event_id: 1 }, { unique: true, sparse: true });
AnalyticsEventSchema.index({ seq: 1 }, { unique: true, sparse: true });
AnalyticsEventSchema.index({ ticketId: 1, timestamp: -1 });

const AnalyticsEvent = mongoose.model('AnalyticsEvent', AnalyticsEventSchema);

export interface IWebhookCursor extends mongoose.Document {
  subscriber_id: string;
  last_seq: number;
  created_at: Date;
  updated_at: Date;
}

const WebhookCursorSchema = new mongoose.Schema<IWebhookCursor>({
  subscriber_id: { type: String, required: true },
  last_seq: { type: Number, required: true, default: 0 },
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
});
WebhookCursorSchema.index({ subscriber_id: 1 }, { unique: true });

const WebhookCursor = mongoose.model('WebhookCursor', WebhookCursorSchema);

export interface IInternalNote extends mongoose.Document {
  ticketId: number;
  author_id: string;
  text: string;
  timestamp: Date;
  delivery_key?: string | null;
}

const InternalNoteSchema = new mongoose.Schema<IInternalNote>({
  ticketId: { type: Number, required: true },
  author_id: { type: String, required: true },
  text: { type: String, required: true },
  timestamp: { type: Date, default: Date.now },
  delivery_key: { type: String, required: false },
});
InternalNoteSchema.index({ ticketId: 1, timestamp: -1 });
InternalNoteSchema.index(
  { delivery_key: 1 },
  { unique: true, partialFilterExpression: { delivery_key: { $type: 'string' } } },
);

const InternalNote = mongoose.model('InternalNote', InternalNoteSchema);

interface ITicketCounter {
  _id: string;
  seq: number;
}

const TicketCounterSchema = new mongoose.Schema<ITicketCounter>({
  _id: { type: String, required: true },
  seq: { type: Number, required: true, default: 0 },
});

const TicketCounter = mongoose.model('TicketCounter', TicketCounterSchema);

export interface IUserBan extends mongoose.Document {
  userid: string;
  messenger: string;
  created_at: Date;
  updated_at: Date;
}

const UserBanSchema = new mongoose.Schema<IUserBan>({
  userid: { type: String, required: true },
  messenger: { type: String, required: true },
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
});
UserBanSchema.index({ messenger: 1, userid: 1 }, { unique: true });

const UserBan = mongoose.model('UserBan', UserBanSchema);

/**
 * Client profile scoped by the actual platform + user. The organization is a
 * self-declared name used to identify requests; it grants nothing.
 */
export type OrganizationInputMode = 'first' | 'edit';
export interface IClientProfile extends mongoose.Document {
  messenger: string;
  userid: string;
  organization: string | null;
  organization_updated_at: Date | null;
  org_input: OrganizationInputMode | null;
  org_input_version: number;
  org_input_expires_at: Date | null;
  organization_verification?: 'pending' | 'confirmed' | 'rejected';
  service_org_ref?: import('./routing-contract').RoutingOrgRef | null;
  service_org_audit?: Record<string, unknown>[];
  confirmed_org_ref?: import('./routing-contract').RoutingOrgRef | null;
  org_binding_version?: number;
  org_binding_audit?: Array<Record<string, unknown>>;
  org_binding_audit_pending?: boolean;
}

const ClientProfileSchema = new mongoose.Schema<IClientProfile>({
  messenger: { type: String, required: true },
  userid: { type: String, required: true },
  organization: { type: String, default: null },
  organization_updated_at: { type: Date, default: null },
  org_input: { type: String, enum: ['first', 'edit', null], default: null },
  org_input_version: { type: Number, default: 0 },
  org_input_expires_at: { type: Date, default: null },
  organization_verification: { type: String, enum: ['pending','confirmed','rejected'], default: 'pending' },
  service_org_ref: { type: mongoose.Schema.Types.Mixed, default: null },
  service_org_audit: { type: [mongoose.Schema.Types.Mixed], default: [] },
  confirmed_org_ref: { type: mongoose.Schema.Types.Mixed, default: null },
  org_binding_version: { type: Number, default: 0 },
  org_binding_audit: { type: [mongoose.Schema.Types.Mixed], default: [] },
  org_binding_audit_pending: { type: Boolean, default: false },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } });
ClientProfileSchema.index({ messenger: 1, userid: 1 }, { unique: true });

const ClientProfile = mongoose.model('ClientProfile', ClientProfileSchema);

/**
 * Short-lived staff intake state for «Создать заявку вручную». It is not a
 * ticket: a draft that is never confirmed must not appear in ticket lists, so
 * it cannot live in Supportee. Rows self-expire through the purge_at TTL index.
 */
export type ManualDraftStatus = 'source' | 'input' | 'form' | 'preview' | 'creating' | 'created' | 'cancelled';
export type ManualDraftStep = 'client' | 'description' | 'contact' | null;

export interface IManualIntakeDraft extends mongoose.Document {
  token: string;
  actor_id: string;
  chat_id: string;
  thread_id: number | null;
  status: ManualDraftStatus;
  step: ManualDraftStep;
  version: number;
  source: ManualSource | null;
  prompt_message_id: number | null;
  confirm_nonce: string | null;
  linked_client_id?: string | null;
  client: string | null;
  contact: string | null;
  description: string | null;
  ticketId: number | null;
  last_consumed_message_id: number | null;
  quick?: boolean;
  quick_choice?: string;
  client_after_contact?: boolean;
  edit_return: boolean;
  expires_at: Date;
  purge_at: Date;
}

const ManualIntakeDraftSchema = new mongoose.Schema<IManualIntakeDraft>({
  token: { type: String, required: true },
  actor_id: { type: String, required: true },
  chat_id: { type: String, required: true },
  thread_id: { type: Number, default: null },
  status: { type: String, enum: ['source', 'input', 'form', 'preview', 'creating', 'created', 'cancelled'], required: true },
  step: { type: String, enum: ['client', 'description', 'contact', null], default: null },
  version: { type: Number, default: 0, required: true },
  source: { type: String, enum: MANUAL_SOURCES, default: null },
  prompt_message_id: { type: Number, default: null },
  confirm_nonce: { type: String, default: null },
  linked_client_id: { type: String, default: null },
  client: { type: String, default: null },
  contact: { type: String, default: null },
  description: { type: String, default: null },
  ticketId: { type: Number, default: null },
  last_consumed_message_id: { type: Number, default: null },
  quick: Boolean, quick_choice: String,
  client_after_contact: { type: Boolean, default: false },
  edit_return: { type: Boolean, default: false },
  expires_at: { type: Date, required: true },
  purge_at: { type: Date, required: true },
});
ManualIntakeDraftSchema.index({ token: 1 }, { unique: true });
ManualIntakeDraftSchema.index({ chat_id: 1, prompt_message_id: 1 });
ManualIntakeDraftSchema.index({ actor_id: 1, status: 1 });
ManualIntakeDraftSchema.index({ purge_at: 1 }, { expireAfterSeconds: 0 });

const ManualIntakeDraft = mongoose.model('ManualIntakeDraft', ManualIntakeDraftSchema);

export interface IStaffDisplayNameOverride extends mongoose.Document {
  telegram_id: string;
  display_name: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

const StaffDisplayNameOverrideSchema = new mongoose.Schema<IStaffDisplayNameOverride>({
  telegram_id: { type: String, required: true, unique: true },
  display_name: { type: String, required: true },
  updated_by: { type: String, required: true },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } });
const StaffDisplayNameOverride = mongoose.model('StaffDisplayNameOverride', StaffDisplayNameOverrideSchema);

export type StaffNameEditStatus = 'input' | 'preview' | 'saving' | 'saved' | 'cancelled';
export interface IStaffNameEditIntent extends mongoose.Document {
  actor_id: string;
  chat_id: string;
  thread_id: number | null;
  target_id: string;
  draft_name: string | null;
  status: StaffNameEditStatus;
  version: number;
  expires_at: Date;
  purge_at: Date;
}
const StaffNameEditIntentSchema = new mongoose.Schema<IStaffNameEditIntent>({
  actor_id: { type: String, required: true }, chat_id: { type: String, required: true },
  thread_id: { type: Number, default: null }, target_id: { type: String, required: true },
  draft_name: { type: String, default: null },
  status: { type: String, enum: ['input', 'preview', 'saving', 'saved', 'cancelled'], required: true },
  version: { type: Number, required: true, default: 1 }, expires_at: { type: Date, required: true },
  purge_at: { type: Date, required: true },
});
StaffNameEditIntentSchema.index({ actor_id: 1, chat_id: 1, thread_id: 1 }, { unique: true });
StaffNameEditIntentSchema.index({ purge_at: 1 }, { expireAfterSeconds: 0 });
const StaffNameEditIntent = mongoose.model('StaffNameEditIntent', StaffNameEditIntentSchema);

export type ResolutionStep = 'cause' | 'actions' | 'check' | null;
export type ResolutionIntentStatus = 'input' | 'preview' | 'saving' | 'saved' | 'cancelled';
// 'record' documents an already closed ticket; 'close' is the explanation required before closure.
export type ResolutionMode = 'record' | 'close';
export interface IResolutionIntent extends mongoose.Document {
  token: string; actor_id: string; chat_id: string; thread_id: number | null; ticketId: number;
  status: ResolutionIntentStatus; step: ResolutionStep; version: number; base_version: number;
  cause: string | null; actions: string | null; check: string | null;
  last_consumed_message_id: number | null; edit_return: boolean; expires_at: Date; purge_at: Date;
  mode?: ResolutionMode; expected_owner?: string | null; expected_routing_version?: number | null;
}
const ResolutionIntentSchema = new mongoose.Schema<IResolutionIntent>({
  token: { type: String, required: true, unique: true }, actor_id: { type: String, required: true },
  chat_id: { type: String, required: true }, thread_id: { type: Number, default: null },
  ticketId: { type: Number, required: true }, status: { type: String, enum: ['input','preview','saving','saved','cancelled'], required: true },
  step: { type: String, enum: ['cause','actions','check',null], default: null }, version: { type: Number, default: 1 },
  base_version: { type: Number, default: 0 }, cause: { type: String, default: null }, actions: { type: String, default: null },
  check: { type: String, default: null }, last_consumed_message_id: { type: Number, default: null },
  edit_return: { type: Boolean, default: false }, expires_at: { type: Date, required: true }, purge_at: { type: Date, required: true },
  mode: { type: String, enum: ['record', 'close'], default: 'record' }, expected_owner: { type: String, default: null }, expected_routing_version: { type: Number, default: null },
});
ResolutionIntentSchema.index({ actor_id: 1, chat_id: 1, thread_id: 1 }, { unique: true });
ResolutionIntentSchema.index({ purge_at: 1 }, { expireAfterSeconds: 0 });
const ResolutionIntent = mongoose.model('ResolutionIntent', ResolutionIntentSchema);

export interface IResolutionVersion {
  version: number; cause: string; actions: string; check: string; author_id: string; saved_at: Date; intent_token: string;
  closure?: boolean;
}
export interface ITicketResolution extends mongoose.Document {
  ticketId: number; current_version: number; versions: IResolutionVersion[]; created_at: Date; updated_at: Date;
}
const TicketResolutionSchema = new mongoose.Schema<ITicketResolution>({
  ticketId: { type: Number, required: true, unique: true }, current_version: { type: Number, required: true, default: 0 },
  versions: { type: [{ version: Number, cause: String, actions: String, check: String, author_id: String,
    saved_at: Date, intent_token: String, closure: Boolean }], default: [] },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } });
const TicketResolution = mongoose.model('TicketResolution', TicketResolutionSchema);

export async function connect() {
  mongoose.connection.on('open', () => {
    log.info('Connected to mongo server.');
  });

  mongoose.connection.on('error', (err) => {
    log.info('Could not connect to mongo server!', err);
    process.exit(1);
  });

  const connection = await mongoose.connect(getMongoUri(), {
    serverSelectionTimeoutMS: 5000,
  });

  try {
    await backfillLegacyEvents();
  } catch (err) {
    log.error('Legacy event backfill failed; replay may have gaps:', err);
  }
  return connection;
}

/** Methods **/

export const getNextTicketId = async (): Promise<number> => {
  const lastEntry = await Supportee.findOne()
    .sort({ ticketId: -1 })
    .select('ticketId');
  const dbMax = lastEntry ? lastEntry.ticketId : 0;
  const baseline = Math.max(dbMax, cache.recoveryBaseline || 0);
  const counterId = `${getCollectionName()}:ticketId`;

  // Bring the counter up to at least the highest known ticket ID.
  await TicketCounter.findOneAndUpdate(
    { _id: counterId },
    { $max: { seq: baseline } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  // Atomic increment: concurrent ticket creation receives unique IDs.
  const counter = await TicketCounter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  if (!counter) throw new Error('Failed to allocate ticket ID');
  return counter.seq;
};

const MAX_EVENT_APPEND_RETRIES = 25;
const LEGACY_EVENT_BATCH_SIZE = 1000;
const LEGACY_EVENT_BACKFILL_MARKER = 'legacyEventBackfillV3';
const LEGACY_EVENT_TYPES: Record<string, string> = {
  ticket_created: 'ticket.created',
  ticket_closed: 'ticket.closed',
  ticket_escalated: 'ticket.escalated',
  staff_reply: 'ticket.replied',
  first_reply: 'ticket.replied',
  internal_note: 'ticket.note_added',
  staff_file_reply: 'ticket.replied',
};
const LEGACY_EVENT_TYPE_NAMES = Object.keys(LEGACY_EVENT_TYPES);

function isDuplicateSequenceError(err: unknown): boolean {
  const mongoError = err as { code?: number; keyPattern?: Record<string, number> };
  return mongoError?.code === 11000 && Boolean(mongoError.keyPattern?.seq);
}

async function waitForEventRetry(attempt: number): Promise<void> {
  const delayMs = Math.min(50, 2 + attempt * 2) + Math.floor(Math.random() * 5);
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function nextEventSequenceCandidate(): Promise<number> {
  const latest = await AnalyticsEvent.findOne({ seq: { $exists: true } })
    .sort({ seq: -1 })
    .select('seq');
  return (latest?.seq ?? 0) + 1;
}

/**
 * One-shot migration for analytics rows created before the replay log.
 * A completion marker keeps normal startup O(1); rows are processed in
 * bounded batches and canonicalized to the dotted event taxonomy.
 */
export async function backfillLegacyEvents(): Promise<number> {
  const markerId = `${getCollectionName()}:${LEGACY_EVENT_BACKFILL_MARKER}`;
  const marker = await TicketCounter.findOne({ _id: markerId }).select('seq');
  if (marker?.seq === 1) return 0;

  let migrated = 0;
  let collisionAttempt = 0;

  while (true) {
    const legacyEvents = await AnalyticsEvent.find({
      $or: [
        { seq: { $exists: false } },
        { seq: null },
        { event_id: { $exists: false } },
        { event_id: null },
        { type: { $in: LEGACY_EVENT_TYPE_NAMES } },
      ],
    })
      .sort({ timestamp: 1, _id: 1 })
      .limit(LEGACY_EVENT_BATCH_SIZE);

    if (legacyEvents.length === 0) break;

    const latest = await AnalyticsEvent.findOne({ seq: { $exists: true } })
      .sort({ seq: -1 })
      .select('seq');
    let nextSeq = latest?.seq ?? 0;

    const operations = legacyEvents.map((event) => {
      const updates: Record<string, unknown> = {};
      if (!event.event_id) updates.event_id = randomUUID();
      if (!Number.isSafeInteger(event.seq)) {
        nextSeq += 1;
        updates.seq = nextSeq;
      }
      const renamedType = LEGACY_EVENT_TYPES[event.type];
      if (renamedType) updates.type = renamedType;

      return {
        updateOne: {
          filter: { _id: event._id },
          update: { $set: updates },
        },
      };
    });

    try {
      const result = await AnalyticsEvent.bulkWrite(operations, { ordered: true });
      migrated += result.modifiedCount ?? operations.length;
      collisionAttempt = 0;
    } catch (err) {
      if ((err as { code?: number })?.code === 11000 && collisionAttempt < MAX_EVENT_APPEND_RETRIES) {
        await waitForEventRetry(collisionAttempt);
        collisionAttempt += 1;
        continue;
      }
      throw err;
    }
  }

  await TicketCounter.findOneAndUpdate(
    { _id: markerId },
    { $set: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  if (migrated > 0) log.info(`Backfilled ${migrated} legacy analytics events.`);
  return migrated;
}

let eventTail: Promise<unknown> = Promise.resolve();

function enqueueEventAppend<T>(fn: () => Promise<T>): Promise<T> {
  const run = eventTail.then(fn, fn);
  eventTail = run.catch(() => {});
  return run;
}

/** Wait until the serialized analytics event queue is fully settled. */
export async function drainAnalyticsEvents(): Promise<void> {
  while (true) {
    const tail = eventTail;
    await tail;
    if (tail === eventTail) return;
  }
}

export function recordAnalyticsEventBestEffort(
  type: string,
  ticketId: number,
  agent_id: string | null = null,
  metadata: Record<string, any> = {},
): void {
  void recordAnalyticsEvent(type, ticketId, agent_id, metadata).catch((err) => {
    log.error(`Event append failed for ${type} #T${ticketId}:`, err);
  });
}

const allowedStatusSources: Record<TicketStatus, TicketStatus[]> = {
  open: ['open', 'waiting_user', 'closed'],
  waiting_user: ['open', 'waiting_user'],
  closed: ['open', 'waiting_user', 'closed'],
};

/**
 * Atomically move one ticket to a new lifecycle state.
 * Invalid transitions (notably closed -> waiting_user) do not match the query.
 */
export async function transitionTicketStatus(
  ticketId: number,
  target: TicketStatus,
): Promise<ISupportee | null> {
  const update: Record<string, unknown> = {
    status: target,
    closed_at: target === 'closed' ? new Date() : null,
  };

  const result = await Supportee.findOneAndUpdate(
    {
      ticketId,
      status: { $in: allowedStatusSources[target] },
    },
    authorityUpdate(update),
    { new: true },
  );

  return result as ISupportee | null;
}

export async function check(
  userid: string | number,
  category?: string | null,
): Promise<ISupportee[]> {
  try {
    const query: Record<string, unknown> = {
      $or: [{ userid: String(userid) }, { ticketId: userid }],
    };
    if (category) query.category = category;
    return await Supportee.find(query).lean<ISupportee[]>();
  } catch (err) {
    log.error('DB check error:', err);
    return [];
  }
}

export async function getTicketById(
  ticketId: string | number,
  category: string | null
): Promise<ISupportee | null> {
  const query: Record<string, unknown> = { ticketId };
  if (category) query.category = category;
  const result = await Supportee.findOne(query);
  return result as ISupportee | null;
};

export async function getTicketByInternalId (
  internalId: number
): Promise<ISupportee | null> {
  const query = {
    internalIds: { $elemMatch: { $eq: internalId } },
  };
  const result = await Supportee.findOne(query);
  return result as ISupportee | null;
}

export async function getTicketByUserId (
  userId: string | number,
  category: string | null
): Promise<ISupportee | null> {
  const query: Record<string, unknown> = {
    $or: [{ userid: userId }],
    category: category ?? null,
  };
  const result = await Supportee.findOne(query).sort({ ticketId: -1 });
  return result as ISupportee | null;
};

export async function listUserTickets(userId: string, page: number, pageSize = 6, pageOffsetSize = pageSize): Promise<ISupportee[]> {
  return await Supportee.find({ userid: userId }).sort({ updated_at: -1, ticketId: -1 })
    .skip(Math.max(0, page) * pageOffsetSize).limit(pageSize).lean<ISupportee[]>();
}

export type StaffListView = 'new' | 'mine' | 'created' | 'offered' | 'common' | 'team' | 'active' | 'closed';
/** common: shared-surface safe; visible: own + common; all: supervisor/admin authority. */
export type StaffListScope = 'common' | 'visible' | 'all';
const COMMON_TICKET_FILTER = { $and: [{ 'routing.team_id': null }, { 'routing.state': { $ne: 'offered' } }, { $or: [{ assigned_to: null }, { common_visible: true }] }] };

export async function listStaffTickets(
  view: StaffListView, actorId: string, page: number, pageSize = 6, pageOffsetSize = pageSize,
  scope: StaffListScope = 'visible',
): Promise<ISupportee[]> {
  const query = staffTicketFilter(view, actorId, scope);
  return await Supportee.find(query).sort({ updated_at: -1, ticketId: -1 })
    .skip(Math.max(0, page) * pageOffsetSize).limit(pageSize).lean<ISupportee[]>();
}

/** Shared by counters and pagination; never count a broader scope than the list. */
export function staffTicketFilter(view: StaffListView, actorId: string, scope: StaffListScope): Record<string, unknown> {
  const active = { status: { $in: ['open', 'waiting_user'] } };
  const teams = memberTeams(actorId);
  const ownTeam = { 'routing.team_id': { $in: teams } };
  const teamQueue = { ...ownTeam, 'routing.state': 'common', assigned_to: null };
  const base: Record<string, unknown> = view === 'team' ? { ...active, ...teamQueue } : view === 'new'
    ? { ...active, ...COMMON_TICKET_FILTER }
    : view === 'created'
      ? { created_by: actorId, status: { $in: ['open', 'waiting_user', 'closed'] } }
    : view === 'mine'
      ? { ...active, assigned_to: actorId, 'routing.state': { $ne: 'offered' } }
      : view === 'offered' ? { ...active, 'routing.state': 'offered', ...(scope === 'all' ? {} : { 'routing.offered_to': actorId }) }
      : view === 'common'
        ? { ...active, ...COMMON_TICKET_FILTER }
        : view === 'closed'
          ? { status: 'closed' }
          : active;
  // Visibility is part of the query, so counts and pages never include hidden tickets.
  const visibility = scope === 'all' ? null
    : scope === 'common' ? COMMON_TICKET_FILTER
      : { $or: [COMMON_TICKET_FILTER, teamQueue, { $and: [
        { $or: [{ 'routing.team_id': null }, ownTeam] },
        { $or: [{ assigned_to: actorId }, { 'routing.state': 'offered', 'routing.offered_to': actorId }] },
      ] }] };
  const query: Record<string, unknown> = visibility ? { $and: [base, visibility] } : base;
  return query;
}

export async function countStaffTickets(view: StaffListView, actorId: string, scope: StaffListScope): Promise<number> {
  return Supportee.countDocuments(staffTicketFilter(view, actorId, scope));
}

/** Owner-guarded explicit common visibility change; null when owner or value changed. */
export async function setTicketCommonVisibility(ticketId: number, common: boolean, expectedOwner: string) {
  const filter: Record<string, unknown> = { ticketId, assigned_to: expectedOwner, common_visible: common ? { $ne: true } : true };
  const now = new Date();
  // The feed record is committed with the transition itself, so a crash cannot lose it.
  return await Supportee.findOneAndUpdate(filter, authorityUpdate({ common_visible: common, common_visible_since: common ? now : null,
    ...(common ? { common_return_notice: commonReturnNotice('s' + now.getTime(), now) } : {}) }), { new: true }) as ISupportee | null;
}

/** Exclusive publication claim for one notice key; the first claim pins prior_card. */
export async function claimCommonReturnNotice(ticketId: number, key: string, priorCard: number | null) {
  return await Supportee.findOneAndUpdate(
    { ticketId, 'common_return_notice.key': key, 'common_return_notice.state': 'pending' },
    { $set: { 'common_return_notice.state': 'sending', 'common_return_notice.claimed_at': new Date(),
      'common_return_notice.prior_card': priorCard } },
    { new: true },
  ) as ISupportee | null;
}

/** Settles only the exact claimed key; a newer transition's notice is never touched. */
export async function settleCommonReturnNotice(ticketId: number, key: string, state: CommonReturnNotice['state'],
  fields: { attempts?: number; message_id?: number | null; via?: CommonReturnNotice['via'] } = {}) {
  const set: Record<string, unknown> = { 'common_return_notice.state': state, 'common_return_notice.claimed_at': null };
  for (const [name, value] of Object.entries(fields)) set[`common_return_notice.${name}`] = value;
  return await Supportee.findOneAndUpdate(
    { ticketId, 'common_return_notice.key': key, 'common_return_notice.state': 'sending' }, { $set: set }, { new: true },
  ) as ISupportee | null;
}

/** A claim abandoned by a crash may already have been delivered: settle it as unknown, never resend. */
export async function expireCommonReturnNoticeClaims(olderThan: Date): Promise<void> {
  await Supportee.updateMany(
    { 'common_return_notice.state': 'sending', 'common_return_notice.claimed_at': { $lt: olderThan } },
    { $set: { 'common_return_notice.state': 'unknown', 'common_return_notice.claimed_at': null } },
  );
}

export async function listPendingCommonReturnNotices(limit: number): Promise<number[]> {
  const rows = await Supportee.find({ 'common_return_notice.state': 'pending' }, { ticketId: 1 })
    .sort({ ticketId: 1 }).limit(limit).lean();
  return rows.map(row => row.ticketId);
}

export async function claimStaffCard(ticketId: number, claim: string) {
  return await Supportee.findOneAndUpdate(
    { ticketId, staff_card_message_id: null, $or: [
      { staff_card_claim: null }, { staff_card_claimed_at: { $lt: new Date(Date.now() - 60_000) } },
    ] },
    { $set: { staff_card_claim: claim, staff_card_claimed_at: new Date() } }, { new: true },
  );
}

export async function bindStaffCard(ticketId: number, claim: string, chatId: string, messageId: number, threadId: number | null) {
  return await Supportee.findOneAndUpdate(
    { ticketId, staff_card_message_id: null, staff_card_claim: claim },
    { $set: { staff_card_chat_id: chatId, staff_card_message_id: messageId, staff_card_thread_id: threadId, staff_card_claim: null, staff_card_claimed_at: null }, $addToSet: { internalIds: messageId } },
    { new: true },
  );
}

export async function releaseStaffCardClaim(ticketId: number, claim: string) {
  await Supportee.updateOne({ ticketId, staff_card_claim: claim, staff_card_message_id: null }, { $set: { staff_card_claim: null, staff_card_claimed_at: null } });
}

/** Clear only the canonical card binding that Telegram has proved unusable. */
export async function clearStaffCardBinding(ticketId: number, chatId: string, messageId: number) {
  return await Supportee.findOneAndUpdate(
    { ticketId, staff_card_chat_id: chatId, staff_card_message_id: messageId },
    { $set: { staff_card_chat_id: null, staff_card_message_id: null, staff_card_thread_id: null,
      staff_card_claim: null, staff_card_claimed_at: null } },
    { new: true },
  );
}

export async function setReplyPrompt(ticketId: number, staffId: string, promptId: number, expiresAt: Date,
  kind: 'reply' | 'note', expectedOwner?: string, chatId?: string, threadId?: number | null, originMessageId?: number,
  engineerDraft?: import('./ai-engineer-ui').EngineerDraft, expectedRoutingVersion?: number, expectedUpdatedAt?: Date) {
  const query: Record<string, unknown> = { ticketId, status: { $in: ['open', 'waiting_user'] }, $or: [
    { pending_reply_staff_id: null }, { pending_reply_staff_id: { $exists: false } },
    { pending_reply_expires_at: { $lte: new Date() } },
  ] };
  if (expectedOwner !== undefined) query.assigned_to = expectedOwner;
  if (expectedRoutingVersion !== undefined) query['routing.version'] = expectedRoutingVersion;
  if (expectedUpdatedAt !== undefined) query.updated_at = expectedUpdatedAt;
  return await Supportee.findOneAndUpdate(
    query,
    [{ $set: {
      internalIds: { $setUnion: [
        { $filter: { input: { $ifNull: ['$internalIds', []] }, as: 'id', cond: { $ne: ['$$id', '$pending_reply_prompt_id'] } } },
        [promptId],
      ] },
      pending_reply_staff_id: staffId, pending_reply_prompt_id: promptId,
      pending_reply_expires_at: expiresAt, pending_reply_kind: kind,
      pending_reply_chat_id: chatId ?? null, pending_reply_thread_id: threadId ?? null,
      pending_reply_origin_message_id: originMessageId ?? promptId,
      pending_reply_claim: null, pending_reply_claimed_at: null,
      pending_reply_version: { $add: [{ $ifNull: ['$pending_reply_version', 0] }, 1] },
      ...(engineerDraft ? { ai_engineer_draft: { $mergeObjects: [{ $literal: engineerDraft },
        { compose_version: { $add: [{ $ifNull: ['$pending_reply_version', 0] }, 1] } }] } } : {}),
    } }],
    { new: true },
  );
}

export async function setPendingTicketAction(ticketId: number, type: string, token: string, actorId: string, expiresAt: Date) {
  return await Supportee.findOneAndUpdate({ ticketId }, { $set: {
    pending_action_type: type, pending_action_token: token, pending_action_actor_id: actorId, pending_action_expires_at: expiresAt,
  } }, { new: true });
}

export async function consumePendingTicketAction(ticketId: number, type: string, token: string, actorId: string) {
  return await Supportee.findOneAndUpdate({ ticketId, pending_action_type: type, pending_action_token: token,
    pending_action_actor_id: actorId, pending_action_expires_at: { $gt: new Date() } }, { $set: {
    pending_action_type: null, pending_action_token: null, pending_action_actor_id: null, pending_action_expires_at: null,
  } }, { new: false });
}

/** Retire exactly one actor-bound intent without clearing a newer replacement. */
export async function clearPendingTicketAction(ticketId: number, type: string, token: string, actorId: string) {
  return await Supportee.findOneAndUpdate({ ticketId, pending_action_type: type, pending_action_token: token,
    pending_action_actor_id: actorId }, { $set: {
    pending_action_type: null, pending_action_token: null, pending_action_actor_id: null, pending_action_expires_at: null,
  } }, { new: false });
}

export async function clearReplyPrompt(ticketId: number, staffId?: string, version?: number) {
  const query: Record<string, unknown> = { ticketId };
  if (staffId) query.pending_reply_staff_id = staffId;
  if (version !== undefined) {
    query.pending_reply_version = version;
    query.$or = [{ pending_reply_claim: null }, { pending_reply_claim: { $exists: false } }];
  }
  return await Supportee.findOneAndUpdate(query, [{ $set: {
    internalIds: { $filter: { input: { $ifNull: ['$internalIds', []] }, as: 'id', cond: { $ne: ['$$id', '$pending_reply_prompt_id'] } } },
    pending_reply_staff_id: null, pending_reply_prompt_id: null, pending_reply_expires_at: null, pending_reply_kind: null,
    pending_reply_chat_id: null, pending_reply_thread_id: null, pending_reply_origin_message_id: null,
    pending_reply_claim: null, pending_reply_claimed_at: null,
  } }], { new: true });
}

/** Locate the actor's compose intent on exactly this Telegram surface. */
export async function findActiveReplyCompose(staffId: string, chatId: string, threadId: number | null) {
  return await Supportee.findOne({ pending_reply_staff_id: staffId, pending_reply_chat_id: chatId,
    pending_reply_thread_id: threadId, pending_reply_expires_at: { $gt: new Date() },
    pending_reply_kind: { $in: ['reply', 'note'] } }) as ISupportee | null;
}

export async function clearExpiredReplyComposes(staffId: string, chatId: string, threadId: number | null) {
  return await Supportee.updateMany({ pending_reply_staff_id: staffId, pending_reply_chat_id: chatId,
    pending_reply_thread_id: threadId, pending_reply_expires_at: { $lte: new Date() } }, [{ $set: {
      internalIds: { $filter: { input: { $ifNull: ['$internalIds', []] }, as: 'id', cond: { $ne: ['$$id', '$pending_reply_prompt_id'] } } },
      pending_reply_staff_id: null, pending_reply_prompt_id: null, pending_reply_expires_at: null, pending_reply_kind: null,
      pending_reply_chat_id: null, pending_reply_thread_id: null, pending_reply_origin_message_id: null,
      pending_reply_claim: null, pending_reply_claimed_at: null,
    } }]);
}

/** Fence one ordinary message as the sole consumer without deleting the draft. */
export async function claimReplyCompose(ticketId: number, staffId: string, chatId: string, threadId: number | null,
  version: number, claim: string, expectedOwner?: string) {
  const query: Record<string, unknown> = { ticketId, status: { $in: ['open', 'waiting_user'] }, pending_reply_staff_id: staffId,
    pending_reply_chat_id: chatId, pending_reply_thread_id: threadId, pending_reply_version: version,
    pending_reply_expires_at: { $gt: new Date() }, $or: [
      { pending_reply_claim: null }, { pending_reply_claim: { $exists: false } },
    ] };
  if (expectedOwner !== undefined) query.assigned_to = expectedOwner;
  return await Supportee.findOneAndUpdate(query, { $set: { pending_reply_claim: claim, pending_reply_claimed_at: new Date() } }, { new: true }) as ISupportee | null;
}

export async function releaseReplyCompose(ticketId: number, staffId: string, version: number, claim: string) {
  return await Supportee.findOneAndUpdate({ ticketId, pending_reply_staff_id: staffId,
    pending_reply_version: version, pending_reply_claim: claim },
  { $set: { pending_reply_claim: null, pending_reply_claimed_at: null } }, { new: true }) as ISupportee | null;
}

export async function completeReplyCompose(ticketId: number, staffId: string, version: number, claim: string) {
  return await Supportee.findOneAndUpdate({ ticketId, pending_reply_staff_id: staffId,
    pending_reply_version: version, pending_reply_claim: claim }, [{ $set: {
      internalIds: { $filter: { input: { $ifNull: ['$internalIds', []] }, as: 'id', cond: { $ne: ['$$id', '$pending_reply_prompt_id'] } } },
      pending_reply_staff_id: null, pending_reply_prompt_id: null, pending_reply_expires_at: null, pending_reply_kind: null,
      pending_reply_chat_id: null, pending_reply_thread_id: null, pending_reply_origin_message_id: null,
      pending_reply_claim: null, pending_reply_claimed_at: null,
    } }], { new: true }) as ISupportee | null;
}

/** Persist a single-use menu intent on the user's existing ticket; no second ticket store. */
export async function requestNewTicket(userid: string, messenger: string) {
  return await Supportee.findOneAndUpdate(
    { userid, messenger }, { $set: { pending_new_request: true } }, { sort: { ticketId: -1 }, new: true },
  );
}

export async function consumeNewTicketRequest(userid: string, messenger: string) {
  return await Supportee.findOneAndUpdate(
    { userid, messenger, pending_new_request: true },
    { $set: { pending_new_request: false } }, { sort: { ticketId: -1 }, new: false },
  );
}

/**
 * Opens an additional ticket for a user without touching their existing ones
 * (ticket_per_message, #172).
 */
export const addNewTicket = async (
  userid: string | number,
  category: string | number | null,
  messenger: string,
  declaredOrganization?: string | null,
  plannedRouting?: RoutingPlan,
): Promise<number> => {
  const ticketId = await getNextTicketId();
  // The declared organization is a snapshot: later profile edits never relabel this ticket.
  const planned = plannedRouting ?? { routing: commonRouting('organization_unconfirmed') };
  await Supportee.create({ userid, messenger, ticketId, status: 'open', category: category ?? null,
    ...(declaredOrganization !== undefined ? { declared_organization: declaredOrganization } : {}), ...planned });
  recordAnalyticsEventBestEffort('ticket.created', ticketId, null, { user_id: String(userid) });
  return ticketId;
};

// --- Client profile: declared organization ---

export async function getClientProfile(userid: string, messenger: string) {
  return await ClientProfile.findOne({ messenger, userid: String(userid) }) as IClientProfile | null;
}

/** Arm one pending organization input; the returned version fences cancel/save. */
export async function startOrganizationInput(userid: string, messenger: string, mode: OrganizationInputMode, expiresAt: Date | null) {
  return await ClientProfile.findOneAndUpdate(
    { messenger, userid: String(userid) },
    { $set: { org_input: mode, org_input_expires_at: expiresAt },
      $setOnInsert: { organization: null, organization_updated_at: null },
      $inc: { org_input_version: 1 } },
    { upsert: true, new: true },
  ) as IClientProfile | null;
}

export async function saveOrganization(userid: string, messenger: string, version: number, organization: string) {
  return await ClientProfile.findOneAndUpdate(
    { messenger, userid: String(userid), org_input: { $ne: null }, org_input_version: version },
    [{ $set: {
      org_binding_audit: { $concatArrays: [{ $ifNull: ['$org_binding_audit', []] }, [{
        event_id: randomUUID(), action: 'declared', at: new Date(), actor: { $literal: messenger + ':' + userid },
        old_organization: '$organization', old_org_ref: '$confirmed_org_ref',
        new_organization: { $literal: organization }, new_org_ref: null,
      }]] },
      organization: { $literal: organization }, organization_updated_at: new Date(), org_input: null, org_input_expires_at: null,
      organization_verification: 'pending', confirmed_org_ref: null, service_org_ref: null, org_binding_audit_pending: true,
      org_input_version: { $add: [{ $ifNull: ['$org_input_version', 0] }, 1] },
      org_binding_version: { $add: [{ $ifNull: ['$org_binding_version', 0] }, 1] },
    } }],
    { new: true },
  ) as IClientProfile | null;
}


export async function cancelOrganizationInput(userid: string, messenger: string, version: number) {
  return await ClientProfile.findOneAndUpdate(
    { messenger, userid: String(userid), org_input: { $ne: null }, org_input_version: version },
    { $set: { org_input: null, org_input_expires_at: null }, $inc: { org_input_version: 1 } },
    { new: true },
  ) as IClientProfile | null;
}

// --- Manual external tickets ---

const DRAFT_PURGE_MS = 24 * 60 * 60 * 1000;
const OPEN_DRAFT_STATES: ManualDraftStatus[] = ['source', 'input', 'form', 'preview'];

/** Start a fresh draft; the actor's older unfinished drafts become stale. */
export async function startManualDraft(token: string, actorId: string, chatId: string, threadId: number | null, expiresAt: Date) {
  await ManualIntakeDraft.updateMany({ actor_id: actorId, status: { $in: OPEN_DRAFT_STATES } }, { $set: { status: 'cancelled' } });
  return await ManualIntakeDraft.create({ token, actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: 'source', step: null, version: 0, client_after_contact: true, expires_at: expiresAt, purge_at: new Date(Date.now() + DRAFT_PURGE_MS) });
}

export async function findActiveManualDraft(actorId: string, chatId: string, threadId: number | null) {
  return await ManualIntakeDraft.findOne({ actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: 'input', expires_at: { $gt: new Date() } }) as IManualIntakeDraft | null;
}

export async function findAnyActiveManualDraft(actorId: string, chatId: string, threadId: number | null) {
  return await ManualIntakeDraft.findOne({ actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: { $in: OPEN_DRAFT_STATES }, expires_at: { $gt: new Date() } }) as IManualIntakeDraft | null;
}

export async function cancelActiveReplyCompose(staffId: string, chatId: string, threadId: number | null) {
  return await Supportee.updateMany({ pending_reply_staff_id: staffId, pending_reply_chat_id: chatId,
    pending_reply_thread_id: threadId, $or: [
      { pending_reply_claim: null }, { pending_reply_claim: { $exists: false } },
    ] }, [{ $set: {
      internalIds: { $filter: { input: { $ifNull: ['$internalIds', []] }, as: 'id', cond: { $ne: ['$$id', '$pending_reply_prompt_id'] } } },
      pending_reply_staff_id: null, pending_reply_prompt_id: null, pending_reply_expires_at: null, pending_reply_kind: null,
      pending_reply_chat_id: null, pending_reply_thread_id: null, pending_reply_origin_message_id: null,
      pending_reply_claim: null, pending_reply_claimed_at: null,
    } }]);
}

/** All wizard navigation is compare-and-set by token/actor/version. */
export async function transitionManualDraft(token: string, actorId: string, version: number,
  expected: Partial<Pick<IManualIntakeDraft, 'status'|'step'|'chat_id'|'thread_id'>>, set: Record<string, unknown>, expiresAt: Date) {
  return await ManualIntakeDraft.findOneAndUpdate(
    { token, actor_id: actorId, version, expires_at: { $gt: new Date() }, ...expected },
    { $set: { ...set, expires_at: expiresAt }, $inc: { version: 1 } }, { new: true },
  ) as IManualIntakeDraft | null;
}

export async function consumeManualDraftInput(token: string, actorId: string, chatId: string, threadId: number | null,
  version: number, step: Exclude<ManualDraftStep, null>, messageId: number, value: string,
  nextStep: ManualDraftStep, expiresAt: Date) {
  const field = step === 'client' ? 'client' : step === 'description' ? 'description' : 'contact';
  return await ManualIntakeDraft.findOneAndUpdate(
    { token, actor_id: actorId, chat_id: chatId, thread_id: threadId, status: 'input', step, version,
      expires_at: { $gt: new Date() }, $or: [
        { last_consumed_message_id: { $exists: false } }, { last_consumed_message_id: null },
        { last_consumed_message_id: { $lt: messageId } },
      ] },
    { $set: { [field]: value, ...(step === 'client' ? { linked_client_id: null } : {}), step: nextStep, status: nextStep ? 'input' : 'preview',
      last_consumed_message_id: messageId, confirm_nonce: nextStep ? null : String(version + 1), edit_return: false, expires_at: expiresAt }, $inc: { version: 1 } },
    { new: true },
  ) as IManualIntakeDraft | null;
}

export async function cancelActiveManualDraft(actorId: string, chatId: string, threadId: number | null) {
  return await ManualIntakeDraft.updateMany({ actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: { $in: OPEN_DRAFT_STATES } }, { $set: { status: 'cancelled' } });
}

export async function getManualDraft(token: string) {
  return await ManualIntakeDraft.findOne({ token }) as IManualIntakeDraft | null;
}

export async function findManualDraftByPrompt(chatId: string, promptId: number) {
  return await ManualIntakeDraft.findOne({ chat_id: chatId, prompt_message_id: promptId }) as IManualIntakeDraft | null;
}

export async function bindManualDraftPrompt(token: string, actorId: string, source: ManualSource, promptId: number, expiresAt: Date) {
  return await ManualIntakeDraft.findOneAndUpdate(
    { token, actor_id: actorId, status: { $in: ['source', 'form'] }, expires_at: { $gt: new Date() } },
    { $set: { source, prompt_message_id: promptId, status: 'form', confirm_nonce: null, expires_at: expiresAt } },
    { new: true },
  ) as IManualIntakeDraft | null;
}

export async function submitManualDraftForm(token: string, actorId: string, promptId: number,
  fields: { client: string; contact: string | null; description: string }, nonce: string, expiresAt: Date) {
  return await ManualIntakeDraft.findOneAndUpdate(
    { token, actor_id: actorId, prompt_message_id: promptId, status: { $in: ['form', 'preview'] }, expires_at: { $gt: new Date() } },
    { $set: { ...fields, status: 'preview', confirm_nonce: nonce, expires_at: expiresAt } },
    { new: true },
  ) as IManualIntakeDraft | null;
}

/**
 * Claim the confirmation. A draft stuck in `creating` (crash between claim and
 * completion) stays claimable by the same actor/nonce so the retry finishes
 * the same ticket instead of losing the confirmed request.
 */
export async function claimManualDraftConfirm(token: string, actorId: string, nonce: string, choice?: string) {
  return await ManualIntakeDraft.findOneAndUpdate(
    { token, actor_id: actorId, confirm_nonce: nonce, ...(choice ? { quick: true } : { quick: { $ne: true } }), $or: [
      { status: 'preview', expires_at: { $gt: new Date() } }, ...(choice ? [{ status: 'creating', quick_choice: choice }] : [{ status: 'creating' }]),
    ] },
    { $set: { status: 'creating', ...(choice ? { quick_choice: choice } : {}) } },
    { new: true },
  ) as IManualIntakeDraft | null;
}

export async function completeManualDraft(token: string, ticketId: number) {
  await ManualIntakeDraft.updateOne({ token, status: 'creating' }, { $set: { status: 'created', ticketId } });
}

export async function cancelManualDraft(token: string, actorId: string, version?: number) {
  return await ManualIntakeDraft.findOneAndUpdate(
    { token, actor_id: actorId, ...(version === undefined ? {} : { version }), status: { $in: OPEN_DRAFT_STATES } }, { $set: { status: 'cancelled' } }, { new: true },
  ) as IManualIntakeDraft | null;
}

/**
 * Create (or, on retry, return) the one ticket for a confirmed intake draft.
 * The synthetic userid is unique per request and outside every client
 * namespace, so no transport can ever address it.
 */
export async function createManualTicket(requestKey: string, input: {
  source: ManualSource; client: string; contact: string | null; description: string; createdBy: string; linkedClientId?: string | null;
  initialOwner?: string; digest?: string;
  /** Only for an unowned ticket (default service team); an owner chosen by a person stays the manual route. */
  routing?: import('./routing-contract').TicketRouting | null;
}): Promise<{ ticket: ISupportee; created: boolean }> {
  let ticket = await Supportee.findOne({ manual_request_key: requestKey }) as ISupportee | null;
  let created = false;
  let raced = false;
  if (!ticket) {
    const ticketId = await getNextTicketId();
    try {
      ticket = await Supportee.create({
        ticketId, userid: `${MANUAL_USER_PREFIX}${randomUUID()}`, messenger: Messenger.MANUAL, status: 'open',
        ...(input.initialOwner ? { assigned_to: input.initialOwner, common_visible: false }
          : input.routing ? { routing: input.routing, common_visible: false } : {}),
        ...(input.digest ? { intake_digest: input.digest } : {}),
        linked_client_id: input.linkedClientId ?? null,
        client_link_audit: input.linkedClientId ? [{ actor: input.createdBy, at: new Date(), from: null, to: input.linkedClientId }] : [],
        category: null, name: input.client, manual_source: input.source, external_client: input.client,
        external_contact: input.contact, created_by: input.createdBy, manual_request_key: requestKey,
      }) as unknown as ISupportee;
      created = true;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      ticket = await Supportee.findOne({ manual_request_key: requestKey }) as ISupportee | null;
      if (!ticket) throw err;
      raced = true;
    }
  }
  if (input.digest && ticket.intake_digest !== input.digest) throw new Error('intake_conflict');
  // The concurrent winner records the creation audit; a crash-retry repairs a missing one.
  if (created || (!raced && !await AnalyticsEvent.exists({ ticketId: ticket.ticketId, type: 'ticket.created' }))) {
    await recordAnalyticsEvent('ticket.created', ticket.ticketId, input.createdBy, { source: 'manual', manual_source: input.source });
  }
  // The initial description is keyed history: a retry completes it exactly once.
  const descriptionKey = `manual:${requestKey}:description`;
  if (!await TicketMessage.exists({ delivery_key: descriptionKey })) {
    try {
      await TicketMessage.create({ ticketId: ticket.ticketId, sender: 'user', sender_id: ticket.userid,
        text: input.description, delivery_key: descriptionKey });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  return { ticket, created };
}

export async function getByTicketId(
  ticketId: string,
): Promise<ISupportee | null> {
  try {
    const query = { $or: [{ ticketId }] };
    return await Supportee.findOne(query) as ISupportee | null;
  } catch (err) {
    log.error('DB getByTicketId error:', err);
    return null;
  }
}

/** User bans are account-level state and are not ticket lifecycle states. */
export async function banUser(
  userid: string | number,
  messenger: string,
): Promise<void> {
  await UserBan.findOneAndUpdate(
    { messenger, userid: String(userid) },
    { $setOnInsert: { messenger, userid: String(userid) } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  if (cache.config.ai_engineer_enabled === true) {
    await Supportee.updateMany({ messenger, userid: String(userid), ai_engineer: { $ne: null } }, { $inc: { ai_epoch: 1 } });
  }
}

export async function unbanUser(
  userid: string | number,
  messenger: string,
): Promise<void> {
  await UserBan.deleteOne({ messenger, userid: String(userid) });

  // One-time compatibility cleanup for databases created by upstream versions
  // that encoded a ban as ticket status/category.
  await Supportee.updateMany(
    { messenger, userid: String(userid), status: 'banned' },
    authorityUpdate({ status: 'closed', category: null, closed_at: new Date() }),
  );
}

export async function checkBan(
  userid: string | number,
  messenger: string,
): Promise<IUserBan | ISupportee | null> {
  try {
    const query = { messenger, userid: String(userid) };
    const ban = await UserBan.findOne(query);
    if (ban) return ban as IUserBan;

    // Read-only compatibility with old databases. New bans never use ticket status.
    return await Supportee.findOne({ ...query, status: 'banned' }) as ISupportee | null;
  } catch (err) {
    log.error('DB checkBan error:', err);
    return null;
  }
}

export const closeAll = async () => {
  await Supportee.updateMany(
    { status: { $in: ['open', 'waiting_user'] } },
    authorityUpdate({ status: 'closed', closed_at: new Date() }),
  );
};

export const reopen = async (userid: any, category: string, messenger: string) => {
  const query = {
    messenger,
    $or: [{ userid: userid }, { ticketId: userid }],
    status: 'closed',
    ...(category && { category }),
  };
  await Supportee.updateMany(query, authorityUpdate({ status: 'open', closed_at: null }));
};

export const addIdAndName = async (
  ticketId: string | number,
  internalId: string,
  name: string | null,
) => {
  if (!internalId) {
    return null;
  }
  const internalIdNum = parseInt(internalId);
  const query = {
    ticketId: ticketId,
  };
  const update = {
    $addToSet: { internalIds: internalIdNum },
    $set: { name },
  };
  return await Supportee.findOneAndUpdate(query, update, {
    new: true,
    upsert: true,
  });
};

export const add = async (
  userid: string | number,
  status: string,
  category: string | number | null,
  messenger: string
) => {
  if (status === 'closed') {
    const query = {
      messenger,
      $or: [{ userid: userid }, { ticketId: userid }],
      status: { $in: ['open', 'waiting_user'] },
      ...(category && { category }),
    };
    const result = await Supportee.updateMany(
      query,
      authorityUpdate({ status: 'closed', closed_at: new Date() }),
    );
    return result.modifiedCount ?? 0;
  }

  if (status === 'open') {
    const ticketId = await getNextTicketId();
    if (cache.config.ai_engineer_enabled === true) {
      const update = authorityUpdate({ status: 'open', category: category ?? null, closed_at: null });
      const result = await Supportee.findOneAndUpdate({ messenger, userid }, [
        { $set: {
          ticketId: { $ifNull: ['$ticketId', ticketId] },
          userid: { $ifNull: ['$userid', { $literal: String(userid) }] },
          messenger: { $ifNull: ['$messenger', { $literal: messenger }] },
          created_at: { $ifNull: ['$created_at', new Date()] },
          assigned_to: { $ifNull: ['$assigned_to', null] },
          tags: { $ifNull: ['$tags', []] }, priority: { $ifNull: ['$priority', 'normal'] },
        } },
        ...update,
      ], { upsert: true, new: true });
      return result ? 1 : 0;
    }
    const result = await Supportee.findOneAndUpdate(
      { messenger, userid },
      {
        $setOnInsert: { userid, messenger, ticketId },
        $set: { status: 'open', category: category ?? null, closed_at: null },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    return result ? 1 : 0;
  }

  // Backward-compatible API surface for old command code. The ban itself is
  // stored separately and never written into Supportee.status.
  if (status === 'banned') {
    await banUser(userid, messenger);
    return 1;
  }

  return 0;
};

export async function open(
  category: string[] = [],
): Promise<ISupportee[]> {
  try {
    const query: Record<string, unknown> = {
      status: 'open',
    };
    if (category.length > 0) {
      query.category = { $in: category };
    } else {
      query.category = null;
    }
    return await Supportee.find(query).lean<ISupportee[]>();
  } catch (err) {
    log.error('DB open error:', err);
    return [];
  }
}

/**
 * All known, non-banned users that can receive a broadcast (#159).
 * Web chat visitors are excluded because their socket ids are transient.
 */
export async function getAllUsers(): Promise<Array<{ userid: string; messenger: string }>> {
  try {
    const docs = await Supportee.find({})
      .select('userid messenger')
      .lean();
    const seen = new Set<string>();
    const users: Array<{ userid: string; messenger: string }> = [];
    for (const doc of docs) {
      const userid = String(doc.userid ?? '');
      const messenger = String(doc.messenger);
      // Manual tickets have no client transport and are never broadcast targets.
      if (!userid || userid.startsWith('WEB') || isManualRecipient(userid, messenger)) continue;
      const key = `${messenger}:${userid}`;
      if (seen.has(key)) continue;
      if (await checkBan(userid, messenger)) continue;
      seen.add(key);
      users.push({ userid, messenger });
    }
    return users;
  } catch (err) {
    log.error('DB getAllUsers error:', err);
    return [];
  }
}

// --- Ticket Message methods (append-only audit history + bounded read window) ---

/** Latest client-side message of a ticket (text and time only), or null. Read-only. */
export async function getLastClientMessage(ticketId: number): Promise<{ text: string; at: Date } | null> {
  const m = await TicketMessage.findOne({ ticketId, sender: 'user' }, { text: 1, timestamp: 1 })
    .sort({ timestamp: -1, _id: -1 }).lean();
  return m ? { text: String(m.text ?? ''), at: m.timestamp } : null;
}

export async function persistTicketMessage(
  ticketId: number,
  sender: 'user' | 'staff' | 'ai',
  sender_id: string,
  text: string,
): Promise<void> {
  const msg = new TicketMessage({ ticketId, sender, sender_id, text });
  try {
    await msg.save();
  } catch (err) {
    log.error('DB persistTicketMessage error:', err);
    throw err;
  }
}

/** Reserve one staff delivery across Telegram update retries. */
export async function reserveStaffReply(ticketId: number, senderId: string, text: string, deliveryKey: string) {
  const existing = await TicketMessage.findOne({ delivery_key: deliveryKey });
  if (existing) return existing;
  try {
    return await TicketMessage.create({ ticketId, sender: 'staff', sender_id: senderId, text, delivery_key: deliveryKey });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return await TicketMessage.findOne({ delivery_key: deliveryKey });
    throw err;
  }
}

/**
 * Staff-history-only record for a manual ticket. It has a delivery key (so it
 * is never treated as a legacy delivered reply) and is never marked delivered.
 */
export async function recordStaffWork(ticketId: number, senderId: string, text: string, deliveryKey: string): Promise<boolean> {
  if (await TicketMessage.exists({ delivery_key: deliveryKey })) return false;
  try {
    await TicketMessage.create({ ticketId, sender: 'staff', sender_id: senderId, text, delivery_key: deliveryKey });
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}

export async function markStaffReplyDelivered(deliveryKey: string) {
  await TicketMessage.updateOne({ delivery_key: deliveryKey }, { $set: { delivered_at: new Date() } });
}

export async function addTicketMessage(
  ticketId: number,
  sender: 'user' | 'staff' | 'ai',
  sender_id: string,
  text: string,
): Promise<void> {
  await persistTicketMessage(ticketId, sender, sender_id, text);
  recordAnalyticsEventBestEffort(`ticket.message.${sender}`, ticketId, sender_id || null);
}

/** LLM context is a bounded read; stored ticket history is never pruned. */
export async function getConversationHistory(
  ticketId: number,
  depth?: number,
): Promise<ITicketMessage[]> {
  try {
    const configured = depth ?? cache.config.llm_memory_depth ?? 10;
    const limit = Math.max(1, Math.min(configured, 100));
    return await TicketMessage.find({ ticketId })
      .sort({ timestamp: -1 })
      .limit(limit)
      .lean<ITicketMessage[]>();
  } catch (err) {
    log.error('DB getConversationHistory error:', err);
    return [];
  }
}

/** Full chronological ticket history for audit/export/KB workflows. */
export async function getTicketMessageHistory(
  ticketId: number,
  limit: number = 0,
): Promise<ITicketMessage[]> {
  try {
    const query = TicketMessage.find({ ticketId }).sort({ timestamp: 1 });
    if (limit > 0) query.limit(limit);
    return await query.lean<ITicketMessage[]>();
  } catch (err) {
    log.error('DB getTicketMessageHistory error:', err);
    return [];
  }
}

export async function getLatestTicketMessage(ticketId: number): Promise<ITicketMessage | null> {
  return await TicketMessage.findOne({ ticketId }).sort({ timestamp: -1 }).lean<ITicketMessage | null>();
}

export async function getTicketTimelinePage(ticketId: number, page: number, pageSize: number, includeNotes: boolean, pageOffsetSize = pageSize) {
  const clientMessageFilter = {
    ticketId,
    sender: { $in: ['user', 'staff'] },
    $or: [
      { sender: 'user' },
      { sender: 'staff', delivered_at: { $ne: null } },
      // Messages written before delivery keys were introduced are delivered legacy replies.
      { sender: 'staff', delivery_key: { $exists: false } },
    ],
  };
  const pipeline: any[] = [
    { $match: includeNotes ? { ticketId } : clientMessageFilter },
    { $project: { at: '$timestamp', kind: '$sender', actor: '$sender_id', text: 1, metadata: { $literal: {} } } },
    { $unionWith: { coll: AnalyticsEvent.collection.name, pipeline: [
      { $match: { ticketId, type: { $in: ['ticket.closed','ticket.reopened','ticket.taken','ticket.assigned','ticket.transferred','ticket.waiting','ticket.resumed',
        // Creation audit (incl. manual intake author), visibility and resolution audit are staff-only history.
        ...(includeNotes ? ['ticket.created', 'ticket.visibility_changed', 'ticket.resolution_saved', 'ticket.close_requested'] : [])] } } },
      { $project: { at: '$timestamp', kind: { $literal: 'event' }, actor: '$agent_id', text: '$type', metadata: 1 } },
    ] } },
  ];
  if (includeNotes) pipeline.push({ $unionWith: { coll: Supportee.collection.name, pipeline: [
    { $match: { ticketId } }, { $unwind: '$client_link_audit' },
    { $project: { at: '$client_link_audit.at', kind: { $literal: 'event' }, actor: '$client_link_audit.actor',
      // Prior/new reference per event; legacy rows (no from) stay «linked».
      text: { $switch: { branches: [
        { case: { $not: [{ $ifNull: ['$client_link_audit.from', false] }] }, then: 'ticket.client_linked' },
        { case: { $not: [{ $ifNull: ['$client_link_audit.to', false] }] }, then: 'ticket.client_unlinked' },
      ], default: 'ticket.client_changed' } },
      metadata: { client_id: '$client_link_audit.to', from: '$client_link_audit.from', to: '$client_link_audit.to' } } },
  ] } });
  if (includeNotes) pipeline.push({ $unionWith: { coll: Supportee.collection.name, pipeline: [
    { $match: { ticketId } }, { $unwind: '$organization_audit' },
    { $project: { at: '$organization_audit.at', kind: { $literal: 'event' }, actor: '$organization_audit.actor',
      text: { $literal: 'ticket.organization_changed' }, metadata: { action: '$organization_audit.action',
        from: '$organization_audit.before.name', to: '$organization_audit.after.name' } } },
  ] } });
  if (includeNotes) pipeline.push({ $unionWith: { coll: InternalNote.collection.name, pipeline: [
    { $match: { ticketId } },
    { $project: { at: '$timestamp', kind: { $literal: 'note' }, actor: '$author_id', text: 1, metadata: { $literal: {} } } },
  ] } });
  pipeline.push({ $sort: { at: 1, _id: 1 } }, { $skip: Math.max(0, page) * pageOffsetSize }, { $limit: pageSize });
  return await TicketMessage.aggregate(pipeline);
}

// --- Analytics / event log methods ---

async function appendAnalyticsEvent(
  type: string,
  ticketId: number,
  agent_id: string | null = null,
  metadata: Record<string, any> = {},
  stableEventId?: string,
): Promise<IAnalyticsEvent> {
  const eventId = stableEventId || randomUUID();
  let lastError: unknown = null;

  for (let attempt = 0; attempt < MAX_EVENT_APPEND_RETRIES; attempt += 1) {
    if (stableEventId) {
      const existing = await AnalyticsEvent.findOne({ event_id: stableEventId });
      if (existing) {
        if (existing.type !== type || existing.ticketId !== ticketId || existing.agent_id !== agent_id
          || JSON.stringify(existing.metadata) !== JSON.stringify(metadata)) throw new Error('ai_event_conflict');
        return existing as IAnalyticsEvent;
      }
    }
    const seq = await nextEventSequenceCandidate();
    const event = new AnalyticsEvent({
      event_id: eventId,
      seq,
      type,
      ticketId,
      agent_id,
      metadata,
    });

    try {
      await event.save();
      return event as IAnalyticsEvent;
    } catch (err) {
      lastError = err;
      if (stableEventId && (err as { code?: number }).code === 11000) {
        await waitForEventRetry(attempt);
        continue;
      }
      if (isDuplicateSequenceError(err)) {
        await waitForEventRetry(attempt);
        continue;
      }
      log.error('DB recordAnalyticsEvent error:', err);
      throw err;
    }
  }

  const error = lastError instanceof Error
    ? lastError
    : new Error('Failed to append analytics event after sequence retries');
  log.error('DB recordAnalyticsEvent error:', error);
  throw error;
}

export async function recordAnalyticsEvent(
  type: string,
  ticketId: number,
  agent_id: string | null = null,
  metadata: Record<string, any> = {},
): Promise<IAnalyticsEvent> {
  return enqueueEventAppend(() => appendAnalyticsEvent(type, ticketId, agent_id, metadata));
}

/** Stable event UUID is persisted with the task before its first append. */
export async function recordOrganizationBindingEvent(eventId: string, action: string, actorId: string, metadata: Record<string, unknown>) {
  if (!['declared','confirmed','rejected'].includes(action)) throw new Error('organization_audit_type_denied');
  return enqueueEventAppend(() => appendAnalyticsEvent('client.organization_' + action, 0, actorId, metadata, eventId));
}

export async function recordRoutingSettingsEvent(eventId: string, actorId: string, metadata: Record<string, unknown>) {
  return enqueueEventAppend(() => appendAnalyticsEvent('settings.routing_changed', 0, actorId, metadata, eventId));
}

export async function recordRoutingEvent(eventId: string, type: string, ticketId: number, actorId: string | null,
  metadata: Record<string, unknown>): Promise<IAnalyticsEvent> {
  if (!/^ticket\.routing_(common|offered|taken|transferred)$/.test(type)) throw new Error('routing_event_type_denied');
  return enqueueEventAppend(() => appendAnalyticsEvent(type, ticketId, actorId, metadata, eventId));
}

export async function recordAIEngineerEvent(eventId: string, type: string, ticketId: number,
  actorId: string, metadata: Record<string, unknown>): Promise<IAnalyticsEvent> {
  if (!/^ai\.(task_submitted|checks_completed|conclusion_created|rework_requested|handed_off|failed|cancelled|stale)$/.test(type)) {
    throw new Error('ai_event_type_denied');
  }
  return enqueueEventAppend(() => appendAnalyticsEvent(type, ticketId, actorId, metadata, eventId));
}

export async function getEventsSince(
  since: number = 0,
  limit: number = 100,
): Promise<IAnalyticsEvent[]> {
  try {
    const safeSince = Number.isSafeInteger(since) && since >= 0 ? since : 0;
    const safeLimit = Math.max(1, Math.min(limit, 501));
    const events = await AnalyticsEvent.find({ seq: { $gt: safeSince } })
      .sort({ seq: 1 })
      .limit(safeLimit)
      .lean<IAnalyticsEvent[]>();

    const contiguous: IAnalyticsEvent[] = [];
    let expected = safeSince + 1;
    for (const event of events) {
      if (event.seq !== expected) break;
      contiguous.push(event);
      expected += 1;
    }
    return contiguous;
  } catch (err) {
    log.error('DB getEventsSince error:', err);
    return [];
  }
}

export async function getLatestEventSequence(): Promise<number> {
  const latest = await AnalyticsEvent.findOne({ seq: { $exists: true } })
    .sort({ seq: -1 })
    .select('seq')
    .lean<{ seq?: number }>();

  return Number.isSafeInteger(latest?.seq) ? Number(latest?.seq) : 0;
}

/**
 * Initialize a durable subscriber cursor once. Existing cursors are never
 * moved by startup, so restart resumes from the last acknowledged event.
 */
export async function initializeWebhookCursor(
  subscriberId: string,
  initialSeq: number,
): Promise<number> {
  const safeSeq = Number.isSafeInteger(initialSeq) && initialSeq >= 0 ? initialSeq : 0;
  try {
    const cursor = await WebhookCursor.findOneAndUpdate(
      { subscriber_id: subscriberId },
      { $setOnInsert: { subscriber_id: subscriberId, last_seq: safeSeq } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    if (!cursor) throw new Error(`Failed to initialize webhook cursor ${subscriberId}`);
    return cursor.last_seq;
  } catch (err) {
    // Two bot instances may initialize the same subscriber simultaneously.
    // The unique index elects one insert; the loser resumes the created cursor.
    if ((err as { code?: number })?.code === 11000) {
      const existing = await WebhookCursor.findOne({ subscriber_id: subscriberId }).select('last_seq');
      if (existing) return existing.last_seq;
    }
    throw err;
  }
}

export async function advanceWebhookCursor(
  subscriberId: string,
  seq: number,
): Promise<void> {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(`Invalid webhook cursor sequence: ${seq}`);
  }

  const result = await WebhookCursor.updateOne(
    { subscriber_id: subscriberId },
    { $max: { last_seq: seq } },
  );
  if (result.matchedCount === 0) {
    throw new Error(`Webhook cursor not initialized: ${subscriberId}`);
  }
}

export async function getAnalyticsEvents(
  type?: string,
  startDate?: Date,
  endDate?: Date,
): Promise<IAnalyticsEvent[]> {
  try {
    const query: Record<string, any> = {};
    if (type) query.type = type;
    if (startDate || endDate) {
      query.timestamp = {};
      if (startDate) query.timestamp.$gte = startDate;
      if (endDate) query.timestamp.$lte = endDate;
    }
    return await AnalyticsEvent.find(query)
      .sort({ timestamp: -1 })
      .lean<IAnalyticsEvent[]>();
  } catch (err) {
    log.error('DB getAnalyticsEvents error:', err);
    return [];
  }
}

// --- Internal Note methods ---

export async function addInternalNote(
  ticketId: number,
  author_id: string,
  text: string,
  deliveryKey?: string,
): Promise<boolean> {
  try {
    if (deliveryKey && await InternalNote.findOne({ delivery_key: deliveryKey })) return false;
    const note = new InternalNote({ ticketId, author_id, text, delivery_key: deliveryKey });
    await note.save();
    return true;
  } catch (err) {
    if (deliveryKey && (err as { code?: number }).code === 11000) return false;
    log.error('DB addInternalNote error:', err);
    throw err;
  }
}

export async function latestStaffNote(ticketId: number) {
  return InternalNote.findOne({ ticketId }).sort({ timestamp: -1, _id: -1 }).lean<IInternalNote | null>();
}

export async function getInternalNotes(
  ticketId: number,
): Promise<IInternalNote[]> {
  try {
    return await InternalNote.find({ ticketId })
      .sort({ timestamp: -1 })
      .lean<IInternalNote[]>();
  } catch (err) {
    log.error('DB getInternalNotes error:', err);
    return [];
  }
}

// --- Ticket assignment methods ---

export async function assignTicket(
  ticketId: number,
  agent_telegram_id: string,
): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId, routing: null },
      authorityUpdate({ assigned_to: agent_telegram_id }),
    );
  } catch (err) {
    log.error('DB assignTicket error:', err);
  }
}

export async function unassignTicket(ticketId: number): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId, routing: null },
      authorityUpdate({ assigned_to: null }),
    );
  } catch (err) {
    log.error('DB unassignTicket error:', err);
  }
}

// --- Tag methods ---

export async function addTags(ticketId: number, tags: string[]): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId },
      { $addToSet: { tags: { $each: tags } } },
    );
  } catch (err) {
    log.error('DB addTags error:', err);
  }
}

export async function removeTag(ticketId: number, tag: string): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId },
      { $pull: { tags: tag } },
    );
  } catch (err) {
    log.error('DB removeTag error:', err);
  }
}

// --- Priority methods ---

export async function setPriority(
  ticketId: number,
  priority: TicketPriority,
): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId },
      { $set: { priority } },
    );
  } catch (err) {
    log.error('DB setPriority error:', err);
  }
}

// --- Triage methods ---

export async function setTriageInfo(
  ticketId: number,
  category: string | null,
  summary: string | null,
  sentimentScore: number | null,
): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId },
      { $set: { triage_category: category, triage_summary: summary, sentiment_score: sentimentScore } },
    );
  } catch (err) {
    log.error('DB setTriageInfo error:', err);
  }
}

// --- Analytics timestamp methods ---

export async function setFirstResponseAt(ticketId: number): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId, first_response_at: null },
      { $set: { first_response_at: new Date() } },
    );
  } catch (err) {
    log.error('DB setFirstResponseAt error:', err);
  }
}

export async function setClosedAt(ticketId: number): Promise<void> {
  try {
    await Supportee.findOneAndUpdate(
      { ticketId },
      { $set: { closed_at: new Date() } },
    );
  } catch (err) {
    log.error('DB setClosedAt error:', err);
  }
}

// --- Open tickets with tag filter ---

export async function openByTag(
  tag: string,
  category: string[] = [],
): Promise<ISupportee[]> {
  try {
    const query: Record<string, unknown> = {
      status: 'open',
      tags: tag,
    };
    if (category.length > 0) {
      query.category = { $in: category };
    } else {
      query.category = null;
    }
    return await Supportee.find(query).lean<ISupportee[]>();
  } catch (err) {
    log.error('DB openByTag error:', err);
    return [];
  }
}

// --- CSAT methods ---

export async function recordCSAT(
  ticketId: number,
  rating: number,
  comment: string = '',
): Promise<void> {
  await recordAnalyticsEvent('csat.rated', ticketId, null, { rating, comment });
}

// --- Staff display-name overrides and editor intents ---

export async function getStaffDisplayNameOverrides(ids: string[]): Promise<Array<{ telegram_id: string; display_name: string }>> {
  if (!ids.length) return [];
  return StaffDisplayNameOverride.find({ telegram_id: { $in: ids } })
    .select('telegram_id display_name -_id').lean<Array<{ telegram_id: string; display_name: string }>>();
}

export async function startStaffNameEdit(actorId: string, chatId: string, threadId: number | null, targetId: string, expiresAt: Date) {
  return StaffNameEditIntent.findOneAndUpdate(
    { actor_id: actorId, chat_id: chatId, thread_id: threadId },
    { $set: { target_id: targetId, draft_name: null, status: 'input', expires_at: expiresAt,
      purge_at: new Date(expiresAt.getTime() + 24 * 60 * 60 * 1000) }, $inc: { version: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: false },
  );
}

export async function findStaffNameEdit(actorId: string, chatId: string, threadId: number | null) {
  return StaffNameEditIntent.findOne({ actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: { $in: ['input', 'preview'] }, expires_at: { $gt: new Date() } });
}

export async function stageStaffNameEdit(actorId: string, chatId: string, threadId: number | null, version: number, name: string) {
  return StaffNameEditIntent.findOneAndUpdate(
    { actor_id: actorId, chat_id: chatId, thread_id: threadId, version, status: 'input', expires_at: { $gt: new Date() } },
    { $set: { draft_name: name, status: 'preview' }, $inc: { version: 1 } }, { new: true },
  );
}

export async function reviseStaffNameEdit(actorId: string, chatId: string, threadId: number | null, version: number) {
  return StaffNameEditIntent.findOneAndUpdate(
    { actor_id: actorId, chat_id: chatId, thread_id: threadId, version, status: 'preview', expires_at: { $gt: new Date() } },
    { $set: { status: 'input' }, $inc: { version: 1 } }, { new: true },
  );
}

export async function cancelStaffNameEdit(actorId: string, chatId: string, threadId: number | null, version?: number) {
  const query: Record<string, unknown> = { actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: { $in: ['input', 'preview'] } };
  if (version !== undefined) query.version = version;
  return StaffNameEditIntent.findOneAndUpdate(query, { $set: { status: 'cancelled' }, $inc: { version: 1 } }, { new: true });
}

/** Atomically consumes one preview; the durable override is written before completion. */
export async function saveStaffNameEdit(actorId: string, chatId: string, threadId: number | null, version: number) {
  const claimed = await StaffNameEditIntent.findOneAndUpdate(
    { actor_id: actorId, chat_id: chatId, thread_id: threadId, version, status: 'preview', expires_at: { $gt: new Date() } },
    { $set: { status: 'saving' }, $inc: { version: 1 } }, { new: true },
  );
  if (!claimed?.draft_name) return null;
  await StaffDisplayNameOverride.findOneAndUpdate(
    { telegram_id: claimed.target_id },
    { $set: { display_name: claimed.draft_name, updated_by: actorId } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  claimed.status = 'saved';
  await claimed.save();
  return { telegram_id: claimed.target_id, display_name: claimed.draft_name };
}

export async function listTicketsAssignedTo(telegramId: string): Promise<number[]> {
  const rows = await Supportee.find({ assigned_to: telegramId, staff_card_message_id: { $ne: null } }).select('ticketId').lean<Array<{ticketId:number}>>();
  return rows.map((row) => row.ticketId);
}

// --- Human-recorded solved-ticket cases ---
const RESOLUTION_PURGE_MS = 24 * 60 * 60 * 1000;
export async function getTicketResolution(ticketId: number) {
  return TicketResolution.findOne({ ticketId }) as Promise<ITicketResolution | null>;
}

export async function startResolutionIntent(token: string, actorId: string, chatId: string, threadId: number | null,
  ticketId: number, expiresAt: Date, mode: ResolutionMode = 'record', expectedOwner: string | null = null, expectedRoutingVersion?: number) {
  const existing = await TicketResolution.findOne({ ticketId }) as ITicketResolution | null;
  // A closure explanation is written fresh for this closure; only «record» edits start from the saved case.
  const latest = mode === 'record' ? existing?.versions?.[existing.versions.length - 1] : undefined;
  return ResolutionIntent.findOneAndUpdate(
    { actor_id: actorId, chat_id: chatId, thread_id: threadId },
    { $set: { token, ticketId, status: 'input', step: 'cause', base_version: existing?.current_version || 0,
      cause: latest?.cause || null, actions: latest?.actions || null, check: latest?.check || null,
      last_consumed_message_id: null, edit_return: false, expires_at: expiresAt, mode, expected_owner: expectedOwner, expected_routing_version: expectedRoutingVersion ?? null,
      purge_at: new Date(expiresAt.getTime() + RESOLUTION_PURGE_MS) }, $inc: { version: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: false },
  ) as Promise<IResolutionIntent>;
}

export async function findResolutionIntent(actorId: string, chatId: string, threadId: number | null) {
  return ResolutionIntent.findOne({ actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: { $in: ['input','preview','saving'] }, expires_at: { $gt: new Date() } }) as Promise<IResolutionIntent | null>;
}

export async function getResolutionIntent(token: string) {
  return ResolutionIntent.findOne({ token }) as Promise<IResolutionIntent | null>;
}

export async function transitionResolutionIntent(token: string, actorId: string, chatId: string, threadId: number | null,
  version: number, expected: Record<string, unknown>, set: Record<string, unknown>, expiresAt: Date) {
  return ResolutionIntent.findOneAndUpdate(
    { token, actor_id: actorId, chat_id: chatId, thread_id: threadId, version, expires_at: { $gt: new Date() }, ...expected },
    { $set: { ...set, expires_at: expiresAt }, $inc: { version: 1 } }, { new: true },
  ) as Promise<IResolutionIntent | null>;
}

export async function consumeResolutionInput(token: string, actorId: string, chatId: string, threadId: number | null,
  version: number, step: Exclude<ResolutionStep, null>, messageId: number, value: string, nextStep: ResolutionStep, expiresAt: Date,
  quickActions?: string) {
  return ResolutionIntent.findOneAndUpdate(
    { token, actor_id: actorId, chat_id: chatId, thread_id: threadId, version, status: 'input', step,
      expires_at: { $gt: new Date() }, $or: [{ last_consumed_message_id: null },
        { last_consumed_message_id: { $exists: false } }, { last_consumed_message_id: { $lt: messageId } }] },
    { $set: { [step]: value, ...(quickActions ? { actions:quickActions, check:'' } : {}), step: nextStep, status: nextStep ? 'input' : 'preview', edit_return: false,
      last_consumed_message_id: messageId, expires_at: expiresAt }, $inc: { version: 1 } }, { new: true },
  ) as Promise<IResolutionIntent | null>;
}

export async function cancelResolutionIntent(actorId: string, chatId: string, threadId: number | null, version?: number) {
  return ResolutionIntent.findOneAndUpdate({ actor_id: actorId, chat_id: chatId, thread_id: threadId,
    status: { $in: ['input','preview'] }, ...(version === undefined ? {} : { version }) },
  { $set: { status: 'cancelled' }, $inc: { version: 1 } }, { new: true });
}

export async function claimResolutionSave(token: string, actorId: string, chatId: string, threadId: number | null, version: number) {
  return ResolutionIntent.findOneAndUpdate({ token, actor_id: actorId, chat_id: chatId, thread_id: threadId,
    version, status: { $in: ['preview','saving'] }, expires_at: { $gt: new Date() }, cause: { $type: 'string' }, actions: { $type: 'string' }, check: { $type: 'string' } },
  { $set: { status: 'saving' } }, { new: true }) as Promise<IResolutionIntent | null>;
}

export async function abandonClaimedResolution(token: string, actorId: string, version: number) {
  return ResolutionIntent.findOneAndUpdate({ token, actor_id: actorId, version, status: 'saving' },
    { $set: { status: 'cancelled' }, $inc: { version: 1 } }, { new: true });
}

/**
 * Append exactly one immutable version; base_version is the edit CAS fence and token is the replay fence.
 * A closure intent stays `saving` until the ticket really closes (completeResolutionIntent), so a crash
 * between the two writes is retried by the same confirmation instead of closing without its explanation.
 */
export async function saveClaimedResolution(intent: Pick<IResolutionIntent, 'mode'|'ticketId'|'token'|'actor_id'|'base_version'|'cause'|'actions'|'check'>) {
  const closure = intent.mode === 'close';
  const replay = await TicketResolution.findOne({ ticketId: intent.ticketId, 'versions.intent_token': intent.token });
  if (replay) return replay as ITicketResolution;
  const next = intent.base_version + 1; const savedAt = new Date();
  let result = await TicketResolution.findOneAndUpdate(
    { ticketId: intent.ticketId, current_version: intent.base_version, 'versions.intent_token': { $ne: intent.token } },
    { $push: { versions: { version: next, cause: intent.cause!, actions: intent.actions!, check: intent.check!,
      author_id: intent.actor_id, saved_at: savedAt, intent_token: intent.token, closure } }, $set: { current_version: next } }, { new: true },
  ) as ITicketResolution | null;
  if (!result && intent.base_version === 0) {
    try { result = await TicketResolution.create({ ticketId: intent.ticketId, current_version: 1, versions: [{ version: 1,
      cause: intent.cause!, actions: intent.actions!, check: intent.check!, author_id: intent.actor_id, saved_at: savedAt,
      intent_token: intent.token, closure }] }); } catch (err) { if ((err as {code?:number}).code !== 11000) throw err; }
  }
  if (!result) result = await TicketResolution.findOne({ ticketId: intent.ticketId, 'versions.intent_token': intent.token }) as ITicketResolution | null;
  if (!result) return null;
  if (!closure) await ResolutionIntent.updateOne({ token: intent.token, status: 'saving' }, { $set: { status: 'saved' } });
  return result;
}

export async function completeResolutionIntent(token: string) {
  await ResolutionIntent.updateOne({ token, status: 'saving' }, { $set: { status: 'saved' } });
}

// --- Export models for use in other modules ---

export { TicketMessage, AnalyticsEvent, WebhookCursor, InternalNote, TicketCounter, UserBan, ManualIntakeDraft,
  StaffDisplayNameOverride, StaffNameEditIntent, ResolutionIntent, TicketResolution, ClientProfile };

/** Includes outstanding routing offers, not only accepted assignments. */
export async function hasActiveStaffAssignments(telegramId: string): Promise<boolean> {
  return Boolean(await Supportee.exists({ status: { $ne: 'closed' }, $or: [
    { assigned_to: telegramId }, { 'routing.offered_to': telegramId, 'routing.state': 'offered' },
  ] }));
}
