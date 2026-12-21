-- Fase 9-B: "kies je naam" (provisioning van testnet-ID's).
--
-- Eén rij per QR die onze site toont. De QR is een GenericRequest van Arcade@
-- met ProvisionIdentityDetails; `request_id` is zijn requestID (i-adres-vorm),
-- dat Verus Mobile als challenge_id terugstuurt naar de webhook.
--
-- Levensloop:
--   open        QR gemaakt, nog geen aanvraag uit Mobile
--   requested   Mobile stuurde een geldige aanvraag (naam + R-adres); wacht op goedkeuring
--   approved    Simon keurde deze naam goed (stap 2: operator-script)
--   committed   naamreservering (registernamecommitment) uitgezonden
--   registered  registratie (registeridentity) uitgezonden
--   complete    de ID staat op de chain met het R-adres van de speler
--   failed      gestopt, met error_key/error_desc (voor Mobile)
--   expired     QR verlopen zonder aanvraag
--
-- `recovery` is de keuze van de speler: 'self' (revocation en recovery = de ID
-- zelf) of 'arcade' (revocation én recovery = Arcade@). Verus Mobile heeft er
-- geen veld voor; daarom hoort ze bij de QR.
CREATE TABLE provisioning_requests (
  request_id TEXT PRIMARY KEY,
  request_hex TEXT NOT NULL,
  wallet_uri TEXT NOT NULL,
  recovery TEXT NOT NULL CHECK (recovery IN ('self', 'arcade')),
  status TEXT NOT NULL CHECK (status IN ('open', 'requested', 'approved', 'committed', 'registered', 'complete', 'failed', 'expired')),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  name TEXT,
  identity_address TEXT,
  primary_address TEXT,
  wallet_request_json TEXT,
  requested_at_ms INTEGER,
  approved_at_ms INTEGER,
  commitment_json TEXT,
  commitment_txid TEXT,
  registration_txid TEXT,
  registered_height INTEGER,
  completed_at_ms INTEGER,
  error_key TEXT,
  error_desc TEXT,
  updated_at_ms INTEGER NOT NULL,
  -- Een open QR heeft nog geen naam; vanaf de aanvraag altijd wel (verlopen kan beide).
  CHECK (status <> 'open' OR name IS NULL),
  CHECK (status IN ('open', 'expired') OR name IS NOT NULL),
  CHECK ((name IS NULL) = (identity_address IS NULL) AND (name IS NULL) = (primary_address IS NULL) AND (name IS NULL) = (wallet_request_json IS NULL))
);

-- Hoogstens één lopende aanvraag per naam en per R-adres (mislukte en verlopen tellen niet).
CREATE UNIQUE INDEX provisioning_active_name
  ON provisioning_requests(identity_address)
  WHERE identity_address IS NOT NULL AND status NOT IN ('failed', 'expired');
CREATE UNIQUE INDEX provisioning_active_address
  ON provisioning_requests(primary_address)
  WHERE primary_address IS NOT NULL AND status NOT IN ('failed', 'expired');
CREATE INDEX provisioning_status ON provisioning_requests(status, created_at_ms);
