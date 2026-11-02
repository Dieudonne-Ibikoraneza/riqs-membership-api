BEGIN;

ALTER TABLE financial_transactions ADD COLUMN activity_at TIMESTAMPTZ;

-- Reused invoices retain their creation date. Recover the later payment activity
-- from the proof/CPD upload or clearance without changing any financial records.
-- Compare document IDs as text: legacy receipt URLs are not necessarily UUIDs.
UPDATE financial_transactions AS payment
SET activity_at = GREATEST(
  COALESCE(payment.created_at, CURRENT_TIMESTAMP),
  payment.cleared_at,
  (SELECT uploaded_at FROM uploaded_documents WHERE id::text = payment.receipt_url),
  (SELECT uploaded_at FROM uploaded_documents WHERE id::text = payment.cpd_document_url)
);

ALTER TABLE financial_transactions
  ALTER COLUMN activity_at SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN activity_at SET NOT NULL;

CREATE FUNCTION track_payment_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Preserve the dates of backdated/imported records as well as new invoices.
    NEW.activity_at := COALESCE(NEW.created_at, NEW.activity_at, statement_timestamp());
  ELSIF ROW(NEW.status, NEW.transaction_reference, NEW.provider_transaction_id,
            NEW.payment_method, NEW.cleared_at)
        IS DISTINCT FROM
        ROW(OLD.status, OLD.transaction_reference, OLD.provider_transaction_id,
            OLD.payment_method, OLD.cleared_at)
     OR (NEW.status = 'Pending_Verification' AND
         ROW(NEW.receipt_url, NEW.cpd_document_url)
         IS DISTINCT FROM ROW(OLD.receipt_url, OLD.cpd_document_url)) THEN
    NEW.activity_at := statement_timestamp();
  END IF;
  RETURN NEW;
END;
$$;

-- Centralize this rule so manual submissions, gateway retries/callbacks and
-- staff decisions all keep the queue current, including older API deployments.
CREATE TRIGGER track_payment_activity
  BEFORE INSERT OR UPDATE ON financial_transactions
  FOR EACH ROW EXECUTE FUNCTION track_payment_activity();

CREATE INDEX financial_transactions_activity_at_id_idx
  ON financial_transactions(activity_at DESC, id DESC);

COMMIT;
