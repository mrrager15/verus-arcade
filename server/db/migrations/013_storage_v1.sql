-- V1: opslag-ID per speler ("Bewaar automatisch"). Ontwerp: werkmap/plan/v1-opslag-id.md (privé).
--
-- Vier tabellen, los van de bestaande (er verandert niets aan bestaande tabellen):
--   storage_gifts            de voorraad lege opslag-ID's die als cadeau in een koppel-QR gaan
--   storage_pairings         één rij per koppel-QR, en daarna de koppeling zelf
--   storage_record_writes    welk record van welke speler in welke nachtelijke schrijfactie zat
--   storage_writes           de nachtelijke schrijfacties van D (partijen per nacht)
--
-- Geen sleutels in deze tabellen, met één uitzondering: `channel_ivk`, de leessleutel van het
-- kanaal van de speler (geen spending key). Die staat alleen hier, onder server/data/.

-- Voorraad. Levensloop:
--   committed   naamreservering uitgezonden (registernamecommitment)
--   available   geregistreerd en bevestigd, leeg, nog van ons (primair = de cadeausleutel)
--   reserved    in een open koppel-QR gezet; vrij na `reserved_until_ms` als niemand ze opeiste
--   claimed     op de chain: primair is nu een sleutel van de speler (opgeëist via Mobile)
--   retired     niet meer te gebruiken (bv. iemand anders eiste ze op, of de vorm klopt niet meer)
CREATE TABLE storage_gifts (
  identity_address TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent TEXT NOT NULL,
  gift_primary_address TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('committed', 'available', 'reserved', 'claimed', 'retired')),
  commitment_txid TEXT,
  registration_txid TEXT,
  registered_height INTEGER,
  reserved_request_id TEXT,
  reserved_until_ms INTEGER,
  claimed_by TEXT,
  claimed_at_ms INTEGER,
  retired_reason TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (name, parent),
  CHECK ((status = 'reserved') = (reserved_request_id IS NOT NULL AND reserved_until_ms IS NOT NULL)),
  CHECK ((status = 'claimed') = (claimed_by IS NOT NULL)),
  CHECK (status IN ('committed', 'retired') OR registration_txid IS NOT NULL)
);
CREATE INDEX storage_gifts_status ON storage_gifts(status, created_at_ms);

-- Koppelingen. Levensloop:
--   open       koppel-QR gemaakt (met of zonder cadeau), nog geen antwoord
--   active     antwoord nagekeken: de opslag-ID heeft de sleutel van D, de server mag schrijven
--   rejected   de speler weigerde in Mobile (geldig antwoord, geen opslag)
--   stopped    de speler stopte (in de app), of de sleutel van D staat niet meer op de opslag-ID
--   failed     het antwoord klopte niet (reden in failure_reason)
--   expired    de QR verliep zonder antwoord
-- `visibility` is de keuze van de speler; ze hoort niet in de QR maar bij het request-ID.
CREATE TABLE storage_pairings (
  request_id TEXT PRIMARY KEY,
  player_i_address TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'public')),
  delegate_i_address TEXT NOT NULL,
  gift_identity_address TEXT REFERENCES storage_gifts(identity_address),
  request_hex TEXT NOT NULL,
  wallet_uri TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'active', 'rejected', 'stopped', 'failed', 'expired')),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  response_hex TEXT,
  answered_at_ms INTEGER,
  storage_i_address TEXT,
  channel_address TEXT,
  channel_ivk TEXT,
  activated_at_ms INTEGER,
  stopped_at_ms INTEGER,
  stop_reason TEXT,
  failure_reason TEXT,
  updated_at_ms INTEGER NOT NULL,
  CHECK (status <> 'active' OR (storage_i_address IS NOT NULL AND channel_address IS NOT NULL AND channel_ivk IS NOT NULL AND activated_at_ms IS NOT NULL)),
  CHECK ((channel_address IS NULL) = (channel_ivk IS NULL)),
  CHECK (status <> 'stopped' OR (stopped_at_ms IS NOT NULL AND stop_reason IS NOT NULL)),
  CHECK (status <> 'failed' OR failure_reason IS NOT NULL)
);
-- Hoogstens één actieve koppeling per speler en per opslag-ID, en één open QR per speler.
CREATE UNIQUE INDEX storage_pairings_active_player ON storage_pairings(player_i_address) WHERE status = 'active';
CREATE UNIQUE INDEX storage_pairings_active_storage ON storage_pairings(storage_i_address) WHERE status = 'active';
CREATE UNIQUE INDEX storage_pairings_open_player ON storage_pairings(player_i_address) WHERE status = 'open';
CREATE INDEX storage_pairings_status ON storage_pairings(status, created_at_ms);

-- Nachtelijke schrijfacties van D. Eén nacht kan meerdere partijen hebben (fee ≤ 0,01 per
-- transactie); een partij wacht op de bevestiging van de vorige. Levensloop zoals het journaal:
--   planned → signed → submitted → confirmed, of expired (opnieuw bouwen) / failed.
CREATE TABLE storage_writes (
  night TEXT NOT NULL CHECK (night GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  batch INTEGER NOT NULL CHECK (batch >= 1),
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  status TEXT NOT NULL CHECK (status IN ('planned', 'signed', 'submitted', 'confirmed', 'expired', 'failed')),
  delegate_i_address TEXT NOT NULL,
  txid TEXT,
  signed_hex TEXT,
  expiry_height INTEGER,
  fee_sats INTEGER CHECK (fee_sats IS NULL OR (fee_sats >= 0 AND fee_sats <= 1000000)),
  confirmed_height INTEGER,
  error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (night, batch, attempt),
  CHECK (status IN ('planned', 'failed') OR (txid IS NOT NULL AND signed_hex IS NOT NULL)),
  CHECK (status <> 'confirmed' OR confirmed_height IS NOT NULL)
);
CREATE INDEX storage_writes_status ON storage_writes(status, night);

-- Welk record van welke speler in welke partij zat. Een record (speler, ronde, soort) wordt
-- hoogstens één keer met succes geschreven; een verlopen of mislukte poging telt niet.
CREATE TABLE storage_record_writes (
  player_i_address TEXT NOT NULL,
  round_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('result', 'attestation')),
  storage_i_address TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES storage_pairings(request_id),
  key_id TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'public')),
  record_sha256 TEXT NOT NULL CHECK (length(record_sha256) = 64),
  night TEXT NOT NULL,
  batch INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'dropped')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (player_i_address, round_id, kind, night, batch, attempt),
  FOREIGN KEY (night, batch, attempt) REFERENCES storage_writes(night, batch, attempt)
);
CREATE UNIQUE INDEX storage_record_writes_once
  ON storage_record_writes(player_i_address, round_id, kind) WHERE status <> 'dropped';
CREATE INDEX storage_record_writes_batch ON storage_record_writes(night, batch, attempt);
