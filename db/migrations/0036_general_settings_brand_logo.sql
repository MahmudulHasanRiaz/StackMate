-- 0036: brand identity config (Boss 2026-12-17). App logo, dark-theme
-- logo and brand color become Settings -> General configuration.
-- No surface may hardcode the brand mark; absent config = fallback.
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "logo_object_key" text;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "logo_content_type" text;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "logo_byte_size" integer;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "logo_dark_object_key" text;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "logo_dark_content_type" text;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "logo_dark_byte_size" integer;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "brand_color" text NOT NULL DEFAULT '';
