-- Annual membership is now the canonical price for both joining and renewing.
-- Keep the legacy database column for compatibility with older deployments, but
-- hide it from the Prisma client so new application code cannot read two prices.
UPDATE membership_categories SET first_year_fee = annual_renewal_fee;
ALTER TABLE membership_categories ALTER COLUMN first_year_fee SET DEFAULT 0;
CREATE FUNCTION sync_legacy_membership_fee() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.first_year_fee := NEW.annual_renewal_fee;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_legacy_membership_fee
  BEFORE INSERT OR UPDATE ON membership_categories
  FOR EACH ROW EXECUTE FUNCTION sync_legacy_membership_fee();

ALTER TABLE financial_transactions
  ADD COLUMN invoice_items JSONB,
  ADD COLUMN membership_years INTEGER,
  ADD COLUMN membership_coverage_until TIMESTAMPTZ,
  ADD COLUMN upgrade_assessment_id UUID;
CREATE UNIQUE INDEX financial_transactions_upgrade_assessment_id_key
  ON financial_transactions(upgrade_assessment_id);
ALTER TABLE financial_transactions ADD CONSTRAINT membership_years_nonnegative
  CHECK (membership_years IS NULL OR membership_years >= 0);
