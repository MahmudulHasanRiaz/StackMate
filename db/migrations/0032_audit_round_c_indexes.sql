-- 0032 — Audit Round C M1/M2: hot-list (created_at,id) indexes,
-- remaining FK indexes, and pg_trgm search indexes.
-- Additive + idempotent. Every index uses IF NOT EXISTS; no table or
-- column is dropped. Trigram indexes back the server-side ILIKE %q%
-- searches (audit/tracking/customers/orders/products/licenses/
-- subscriptions/tickets/leads/users/sites) so a substring search does
-- not seq-scan as those tables grow. Media filename trigram already
-- exists (0022) and is not duplicated.

CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- M1: keyset/list ordering indexes (created_at DESC, id DESC).
CREATE INDEX IF NOT EXISTS "idx_audit_logs_created_id" ON "audit_logs" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_logs_actor_type_created" ON "audit_logs" ("actor_type", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_tracking_events_created_id" ON "tracking_events" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_tracking_events_status_created" ON "tracking_events" ("status", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_tracking_events_site_created" ON "tracking_events" ("integrated_site_id", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_tracking_events_dedupe" ON "tracking_events" ("integrated_site_id", "event_name", "event_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "idx_webhook_deliveries_created_id" ON "webhook_deliveries" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_webhook_deliveries_status_created" ON "webhook_deliveries" ("status", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_outbox_events_created_id" ON "outbox_events" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_outbox_events_claim" ON "outbox_events" ("status", "available_at", "created_at", "id");
CREATE INDEX IF NOT EXISTS "idx_license_events_created_id" ON "license_events" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_license_events_license_created_id" ON "license_events" ("license_id", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_orders_created_id" ON "orders" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_customers_created_id" ON "customers" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_licenses_created_id" ON "licenses" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_subscriptions_created_id" ON "subscriptions" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_invoices_created_id" ON "invoices" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_payment_transactions_created_id" ON "payment_transactions" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_payment_submissions_submitted_id" ON "payment_submissions" ("submitted_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_sessions_expires_at" ON "sessions" ("expires_at");
CREATE INDEX IF NOT EXISTS "idx_sessions_user_expires" ON "sessions" ("user_id", "expires_at");
CREATE INDEX IF NOT EXISTS "idx_scheduled_job_runs_started_id" ON "scheduled_job_runs" ("started_at" DESC, "id" DESC);

-- M2: FK indexes that were still missing (parent-delete / join scans).
-- currency_code FKs are intentionally skipped: currencies is a tiny
-- reference table that is never deleted from, so those indexes would
-- only tax writes. created_by_user_id audit columns are indexed only
-- where a staff-delete SET NULL scan would otherwise walk a hot table.
CREATE INDEX IF NOT EXISTS "idx_accounts_user_id" ON "accounts" ("user_id");
CREATE INDEX IF NOT EXISTS "idx_audit_logs_site_id" ON "audit_logs" ("integrated_site_id") WHERE "integrated_site_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_customer_reports_customer_id" ON "customer_reports" ("customer_id");
CREATE INDEX IF NOT EXISTS "idx_expenses_payment_method_id" ON "expenses" ("payment_method_id") WHERE "payment_method_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_expenses_receipt_media_id" ON "expenses" ("receipt_media_id") WHERE "receipt_media_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_invoice_items_order_item_id" ON "invoice_items" ("order_item_id") WHERE "order_item_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_leads_source_site_id" ON "leads" ("source_site_id") WHERE "source_site_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_leads_product_id" ON "leads" ("product_id") WHERE "product_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_leads_converted_customer_id" ON "leads" ("converted_customer_id") WHERE "converted_customer_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_license_snapshots_source_order_item" ON "license_entitlement_snapshots" ("source_order_item_id") WHERE "source_order_item_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_license_snapshots_source_period" ON "license_entitlement_snapshots" ("source_subscription_period_id") WHERE "source_subscription_period_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_license_events_activation_id" ON "license_events" ("activation_id") WHERE "activation_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_licenses_source_order_item_id" ON "licenses" ("source_order_item_id") WHERE "source_order_item_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_order_installments_order_id" ON "order_installments" ("order_id");
CREATE INDEX IF NOT EXISTS "idx_order_item_snapshots_source_version" ON "order_item_entitlement_snapshots" ("source_package_version_id") WHERE "source_package_version_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_order_items_package_id" ON "order_items" ("package_id") WHERE "package_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_order_items_package_version_id" ON "order_items" ("package_version_id") WHERE "package_version_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_order_items_package_price_id" ON "order_items" ("package_price_id") WHERE "package_price_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_orders_payment_method_id" ON "orders" ("payment_method_id") WHERE "payment_method_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_orders_lead_id" ON "orders" ("lead_id") WHERE "lead_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_package_version_features_product_id" ON "package_version_features" ("product_id");
CREATE INDEX IF NOT EXISTS "idx_package_version_features_feature_id" ON "package_version_features" ("product_feature_id");
CREATE INDEX IF NOT EXISTS "idx_payment_methods_logo_asset_id" ON "payment_methods" ("logo_asset_id") WHERE "logo_asset_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_payment_submissions_proof_asset_id" ON "payment_submissions" ("proof_asset_id") WHERE "proof_asset_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_payment_submissions_installment_id" ON "payment_submissions" ("installment_id") WHERE "installment_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_payment_transactions_payment_method_id" ON "payment_transactions" ("payment_method_id") WHERE "payment_method_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_products_logo_asset_id" ON "products" ("logo_asset_id") WHERE "logo_asset_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_role_permissions_permission_id" ON "role_permissions" ("permission_id");
CREATE INDEX IF NOT EXISTS "idx_signing_keys_supersedes_key_id" ON "signing_keys" ("supersedes_key_id") WHERE "supersedes_key_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_site_products_product_id" ON "site_products" ("product_id");
CREATE INDEX IF NOT EXISTS "idx_subscription_periods_renewal_order_id" ON "subscription_periods" ("renewal_order_id") WHERE "renewal_order_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_subscription_periods_invoice_id" ON "subscription_periods" ("invoice_id") WHERE "invoice_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_subscription_periods_transaction_id" ON "subscription_periods" ("payment_transaction_id") WHERE "payment_transaction_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_subscriptions_source_order_item_id" ON "subscriptions" ("source_order_item_id") WHERE "source_order_item_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_subscriptions_source_package_version_id" ON "subscriptions" ("source_package_version_id") WHERE "source_package_version_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_support_tickets_customer_id" ON "support_tickets" ("customer_id") WHERE "customer_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_support_tickets_order_id" ON "support_tickets" ("order_id") WHERE "order_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_support_tickets_subscription_id" ON "support_tickets" ("subscription_id") WHERE "subscription_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_support_tickets_license_id" ON "support_tickets" ("license_id") WHERE "license_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_support_tickets_product_id" ON "support_tickets" ("product_id") WHERE "product_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_ticket_comments_ticket_id" ON "ticket_comments" ("ticket_id");
CREATE INDEX IF NOT EXISTS "idx_user_roles_role_id" ON "user_roles" ("role_id");
CREATE INDEX IF NOT EXISTS "idx_webhook_deliveries_event_id" ON "webhook_deliveries" ("event_id");
CREATE INDEX IF NOT EXISTS "idx_webhook_endpoint_secrets_endpoint_id" ON "webhook_endpoint_secrets" ("webhook_endpoint_id");

-- M1: pg_trgm substring-search indexes for ILIKE %q% list searches.
CREATE INDEX IF NOT EXISTS "idx_customers_name_trgm" ON "customers" USING gin ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_customers_email_trgm" ON "customers" USING gin ("email" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_customers_company_trgm" ON "customers" USING gin ("company_name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_orders_number_trgm" ON "orders" USING gin ("order_number" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_orders_public_reference_trgm" ON "orders" USING gin ("public_reference" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_products_name_trgm" ON "products" USING gin ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_products_code_trgm" ON "products" USING gin ("code" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_licenses_number_trgm" ON "licenses" USING gin ("license_number" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_subscriptions_number_trgm" ON "subscriptions" USING gin ("subscription_number" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_support_tickets_number_trgm" ON "support_tickets" USING gin ("ticket_number" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_support_tickets_title_trgm" ON "support_tickets" USING gin ("title" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_leads_name_trgm" ON "leads" USING gin ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_leads_email_trgm" ON "leads" USING gin ("email" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_users_name_trgm" ON "users" USING gin ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_users_email_trgm" ON "users" USING gin ("email" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_audit_logs_action_trgm" ON "audit_logs" USING gin ("action" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_audit_logs_resource_id_trgm" ON "audit_logs" USING gin ("resource_id" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_tracking_events_event_name_trgm" ON "tracking_events" USING gin ("event_name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_tracking_events_event_id_trgm" ON "tracking_events" USING gin ("event_id" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_integrated_sites_name_trgm" ON "integrated_sites" USING gin ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_site_domains_domain_trgm" ON "site_domains" USING gin ("domain" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_expenses_vendor_trgm" ON "expenses" USING gin ("vendor" gin_trgm_ops);
