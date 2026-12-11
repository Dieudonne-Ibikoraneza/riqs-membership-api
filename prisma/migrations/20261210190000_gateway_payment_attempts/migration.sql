BEGIN;

ALTER TABLE financial_transactions ADD COLUMN requires_payment_review BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "gateway_payment_attempts" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "transaction_id" UUID NOT NULL REFERENCES "financial_transactions"("id") ON DELETE CASCADE,
    "provider_reference" VARCHAR(100) NOT NULL UNIQUE,
    "amount" DECIMAL(12,2) NOT NULL CHECK (amount > 0),
    "currency" VARCHAR(3) NOT NULL,
    "status" "TransactionStatus" NOT NULL DEFAULT 'Pending_Verification',
    "failure_reason" TEXT,
    "confirmed_at" TIMESTAMPTZ,
    "last_checked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX "gateway_payment_attempts_transaction_id_status_idx"
    ON "gateway_payment_attempts" ("transaction_id", "status");

-- Keep existing provider references resolvable after an invoice is retried or paid manually.
INSERT INTO "gateway_payment_attempts"
    ("transaction_id", "provider_reference", "amount", "currency", "status", "failure_reason", "confirmed_at", "created_at")
SELECT id, provider_transaction_id, amount, currency,
       CASE WHEN cleared_at IS NOT NULL THEN 'Paid'::"TransactionStatus"
            ELSE coalesce(status, 'Pending_Verification'::"TransactionStatus") END,
       rejection_reason, cleared_at, coalesce(created_at, now())
FROM financial_transactions
WHERE provider_transaction_id IS NOT NULL AND amount > 0;

-- Existing duplicate receipts require a human reconciliation of the actual transfers.
UPDATE financial_transactions payment
SET requires_payment_review = true
WHERE payment.tx_type = 'Processing_Fee' AND payment.status = 'Paid' AND payment.amount > 0
  AND payment.application_id IS NOT NULL
  AND EXISTS (
      SELECT 1 FROM financial_transactions other
      WHERE other.id <> payment.id AND other.member_id = payment.member_id
        AND other.application_id = payment.application_id AND other.tx_type = 'Processing_Fee'
        AND other.status = 'Paid' AND other.amount = payment.amount AND other.currency = payment.currency
  );

COMMIT;
