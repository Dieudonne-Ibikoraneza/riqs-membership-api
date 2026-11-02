CREATE TABLE certificate_signatories (
  role VARCHAR(20) PRIMARY KEY CHECK (role IN ('registrar', 'chairman')),
  name VARCHAR(150) NOT NULL,
  signature_path TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO certificate_signatories (role, name) VALUES
  ('registrar', 'QS. David Louis Mugabe'), ('chairman', 'QS. Charles Lugira');
