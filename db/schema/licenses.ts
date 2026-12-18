import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  varchar,
  text,
  integer,
  jsonb,
  timestamp,
  unique,
  index,
  check,
} from "drizzle-orm/pg-core";
import { users } from "./auth.ts";
import { customers } from "./customers.ts";
import { products } from "./catalog.ts";
import { orderItems } from "./orders.ts";
import { subscriptions, subscriptionPeriods } from "./subscriptions.ts";

export const signingKeyMetadata = pgTable("signing_key_metadata", {
  id: uuid("id").primaryKey(),
  keyId: varchar("key_id", { length: 80 }).notNull().unique(),
  algorithm: varchar("algorithm", { length: 24 }).notNull().default("EdDSA"),
  publicKeyJwk: jsonb("public_key_jwk").notNull(),
  status: text("status").notNull().default("active"), // active | retiring | retired | revoked
  activatedAt: timestamp("activated_at", { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
},
(table) => [
  check("signing_key_metadata_status_check", sql`"status" IN ('active', 'retiring', 'retired', 'revoked')`),
]);

export const licenses = pgTable(
  "licenses",
  {
    id: uuid("id").primaryKey(),
    licenseNumber: varchar("license_number", { length: 60 }).notNull().unique(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "restrict" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "restrict" }),
    // NOTE (migration 0002): integration_profile_id was NOT NULL in 0000,
    // but the service model (LicenseRecord) never carries an integration
    // profile — license issuance sets no value, so persisting a license
    // could never satisfy the constraint. 0002 relaxes it to nullable;
    // license validation resolves its profile from the request instead.
    // NOTE (migration 0027, OD-09): the FK to product_integration_profiles
    // was dropped with that dead table (licenses_integration_profile_id_fkey).
    // The column is deliberately KEPT (nullable uuid, no FK) as the OD-09
    // remainder: the service never supplies a value, but
    // apps/api/src/platform/db/drizzle-store.ts has a nullability guard
    // referencing it, and that file is owned by the pending LV-03 push
    // batch — dropping the column would mix batches.
    integrationProfileId: uuid("integration_profile_id"),
    sourceOrderItemId: uuid("source_order_item_id").references(() => orderItems.id, {
      onDelete: "restrict",
    }),
    subscriptionId: uuid("subscription_id").references(() => subscriptions.id, {
      onDelete: "restrict",
    }),
    licenseKeyHash: text("license_key_hash").notNull().unique(),
    licenseKeyHint: varchar("license_key_hint", { length: 24 }).notNull(),
    // 0037: AES-256-GCM envelope of the current raw key (admin reveal/copy).
    // NULL = legacy hashed-only key, not recoverable until regenerated.
    licenseKeyCiphertext: text("license_key_ciphertext"),
    licenseKeyRegeneratedAt: timestamp("license_key_regenerated_at", { withTimezone: true }),
    licenseKeyLastRevealedAt: timestamp("license_key_last_revealed_at", { withTimezone: true }),
    status: text("status").notNull().default("pending"), // pending | active | expired | suspended | revoked
    activationLimit: integer("activation_limit").notNull().default(1),
    // 0038: max distinct domains this licence may run on. Existing
    // rows backfilled to activation_limit; new licences default the
    // same way in the service (manual grant may override).
    maxDomains: integer("max_domains").notNull().default(1),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    graceUntil: timestamp("grace_until", { withTimezone: true }),
    // NOTE (migration 0014, audit F-14): the FK to
    // license_entitlement_snapshots lives ONLY in migration 0014 SQL
    // (licenses_current_entitlement_snapshot_id_fkey, ON DELETE SET
    // NULL). It is NOT declared here with .references():
    // licenses and licenseEntitlementSnapshots reference each other,
    // and a column-level .references() closure makes TypeScript's
    // inference circular (TS7022/TS7024) — same SQL-only precedent as
    // productPackages.current_version_id (entitlements.ts),
    // signingKeys.supersedes_key_id, and leads.converted_order_id.
    // See also the SQL-only CHECKs/triggers note in db/schema/README.md.
    currentEntitlementSnapshotId: uuid("current_entitlement_snapshot_id"),
    issuedAt: timestamp("issued_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_licenses_customer_created").on(table.customerId, table.createdAt.desc()),
    index("idx_licenses_product_status_expires").on(table.productId, table.status, table.expiresAt),
    index("idx_licenses_subscription_id").on(table.subscriptionId).where(sql`"subscription_id" IS NOT NULL`),
    check("licenses_status_check", sql`"status" IN ('pending', 'active', 'expired', 'suspended', 'revoked')`),
    check("licenses_activation_limit_check", sql`"activation_limit" >= 1`),
    check("licenses_max_domains_check", sql`"max_domains" >= 1 AND "max_domains" <= 10000`),
  ]
);

export const licenseEntitlementSnapshots = pgTable(
  "license_entitlement_snapshots",
  {
    id: uuid("id").primaryKey(),
    licenseId: uuid("license_id")
      .notNull()
      .references(() => licenses.id, { onDelete: "restrict" }),
    versionNumber: integer("version_number").notNull(),
    sourceType: text("source_type").notNull(), // order_item | subscription_period | manual_grant | admin_adjustment
    sourceOrderItemId: uuid("source_order_item_id").references(() => orderItems.id, {
      onDelete: "restrict",
    }),
    sourceSubscriptionPeriodId: uuid("source_subscription_period_id").references(
      () => subscriptionPeriods.id,
      { onDelete: "restrict" }
    ),
    effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull().defaultNow(),
    reason: text("reason"),
    snapshotHash: varchar("snapshot_hash", { length: 64 }).notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_license_entitlement_snapshot_ver").on(table.licenseId, table.versionNumber),
    check("license_entitlement_snapshots_source_type_check", sql`"source_type" IN ('order_item', 'subscription_period', 'manual_grant', 'admin_adjustment')`),
    check("license_entitlement_snapshots_version_number_check", sql`"version_number" >= 1`),
  ]
);

export const licenseEntitlementSnapshotItems = pgTable(
  "license_entitlement_snapshot_items",
  {
    id: uuid("id").primaryKey(),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => licenseEntitlementSnapshots.id, { onDelete: "restrict" }),
    featureKeySnapshot: varchar("feature_key_snapshot", { length: 120 }).notNull(),
    valueTypeSnapshot: text("value_type_snapshot").notNull(),
    entitlementValue: jsonb("entitlement_value").notNull(),
    unitSnapshot: varchar("unit_snapshot", { length: 50 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_license_snapshot_item_feature").on(table.snapshotId, table.featureKeySnapshot),
  ]
);

export const licenseActivations = pgTable(
  "license_activations",
  {
    id: uuid("id").primaryKey(),
    licenseId: uuid("license_id")
      .notNull()
      .references(() => licenses.id, { onDelete: "restrict" }),
    installationIdHash: varchar("installation_id_hash", { length: 128 }).notNull(),
    domainNormalized: varchar("domain_normalized", { length: 253 }),
    environment: text("environment").notNull().default("production"), // production | staging | development | other
    status: text("status").notNull().default("active"), // active | deactivated | blocked
    activatedAt: timestamp("activated_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_license_activations_installation").on(table.licenseId, table.installationIdHash),
    index("idx_license_activations_license_status").on(table.licenseId, table.status),
    check("license_activations_environment_check", sql`"environment" IN ('production', 'staging', 'development', 'other')`),
    check("license_activations_status_check", sql`"status" IN ('active', 'deactivated', 'blocked')`),
  ]
);

export const licenseEvents = pgTable("license_events", {
  id: uuid("id").primaryKey(),
  licenseId: uuid("license_id")
    .notNull()
    .references(() => licenses.id, { onDelete: "restrict" }),
  eventType: varchar("event_type", { length: 80 }).notNull(),
  actorType: text("actor_type").notNull(), // system | staff | client
  actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  activationId: uuid("activation_id").references(() => licenseActivations.id, {
    onDelete: "set null",
  }),
  metadata: jsonb("metadata").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
},
(table) => [
  // Migration 0021 (audit C-02): event history is read per license,
  // newest first; license deletes scan the child table.
  index("idx_license_events_license_created").on(table.licenseId, table.createdAt.desc()),
  check("license_events_actor_type_check", sql`"actor_type" IN ('system', 'staff', 'client')`),
]);

/**
 * 0038: registered domains for a licence. source=pre_registered rows
 * (manual grant / admin add) lock the licence to exactly the
 * registered set — nothing auto-registers. With no pre_registered
 * row, the first max_domains activation domains auto-register
 * (source=auto) and the next domain is blocked. Unique
 * (license_id, domain_normalized) is the race backstop under the
 * writer advisory lock. Development hosts are never stored here.
 */
export const licenseDomains = pgTable(
  "license_domains",
  {
    id: uuid("id").primaryKey(),
    licenseId: uuid("license_id")
      .notNull()
      .references(() => licenses.id, { onDelete: "restrict" }),
    domainNormalized: varchar("domain_normalized", { length: 253 }).notNull(),
    source: text("source").notNull().default("auto"), // pre_registered | auto
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_license_domains_license_domain").on(table.licenseId, table.domainNormalized),
    index("idx_license_domains_license_created").on(table.licenseId, table.createdAt),
    check("license_domains_source_check", sql`"source" IN ('pre_registered', 'auto')`),
  ]
);
