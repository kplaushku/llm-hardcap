-- IF NOT EXISTS alone can collide when two gateways start
SELECT pg_advisory_xact_lock(hashtext('llm-hardcap schema'));

CREATE TABLE IF NOT EXISTS tenants (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text   NOT NULL UNIQUE,
  key_sha256   bytea  NOT NULL UNIQUE,
  limit_micros bigint NOT NULL CHECK (limit_micros >= 0),
  spent_micros bigint NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
  held_micros  bigint NOT NULL DEFAULT 0 CHECK (held_micros >= 0)
);

-- open while charged_micros is null
CREATE TABLE IF NOT EXISTS holds (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      bigint NOT NULL REFERENCES tenants,
  model          text   NOT NULL,
  held_micros    bigint NOT NULL CHECK (held_micros >= 0),
  charged_micros bigint CHECK (charged_micros >= 0),
  basis          text,
  opened_at      timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  closed_at      timestamptz,
  CHECK (num_nulls(charged_micros, basis, closed_at) IN (0, 3))
);

CREATE INDEX IF NOT EXISTS holds_open ON holds (expires_at) WHERE charged_micros IS NULL;
