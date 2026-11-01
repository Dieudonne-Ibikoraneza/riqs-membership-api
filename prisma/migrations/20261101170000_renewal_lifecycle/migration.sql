ALTER TABLE members ADD COLUMN renewal_deactivated_at TIMESTAMPTZ;
ALTER TABLE financial_transactions
  ADD COLUMN renewal_year INTEGER,
  ADD COLUMN renewal_due_at TIMESTAMPTZ,
  ADD COLUMN renewal_base_amount DECIMAL(12,2),
  ADD COLUMN late_fee_months INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN late_fee_amount DECIMAL(12,2) NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX financial_transactions_member_id_renewal_year_key ON financial_transactions(member_id, renewal_year);
ALTER TABLE financial_transactions ADD CONSTRAINT renewal_fee_values_valid CHECK (
  late_fee_months >= 0 AND late_fee_amount >= 0 AND (renewal_base_amount IS NULL OR renewal_base_amount >= 0)
);
CREATE TABLE renewal_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id UUID NOT NULL REFERENCES financial_transactions(id) ON DELETE CASCADE,
  stage INTEGER NOT NULL,
  claimed_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  last_error TEXT,
  UNIQUE(transaction_id, stage)
);
