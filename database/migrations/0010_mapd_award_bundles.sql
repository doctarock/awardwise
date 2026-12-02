-- 0010_mapd_award_bundles
-- FWC MAPD per-award bundles and the `as_stated` rate basis (ADR-0015).
--
-- 1. A pay component may have the rate basis `as_stated`: the amount is known
--    but its basis is wording that does not reduce to one of the structured
--    bases (MAPD examples: "per day or shift", "for each meal", "minimum payment
--    per day or shift"). The wording must be kept in conditions_text. The rules
--    engine must not apply such a component automatically; a person has to
--    structure it first.
-- 2. A feed may use the connector `fwc_mapd_award`, which retrieves one award's
--    six MAPD operations as one preserved document.

ALTER TABLE kb.pay_components
  DROP CONSTRAINT pay_components_rate_basis_check,
  ADD CONSTRAINT pay_components_rate_basis_check CHECK (rate_basis IN (
    'per_hour', 'per_week', 'per_year', 'per_day', 'per_shift',
    'per_occasion', 'per_km', 'percentage_of_rate', 'as_stated')),
  ADD CONSTRAINT pay_components_as_stated_wording CHECK (rate_basis <> 'as_stated' OR conditions_text IS NOT NULL);

COMMENT ON COLUMN kb.pay_components.rate_basis IS
  'How amount or percentage applies. as_stated = the basis is only the source wording in conditions_text; never applied automatically.';

ALTER TABLE ingest.feeds
  DROP CONSTRAINT feeds_connector_check,
  ADD CONSTRAINT feeds_connector_check CHECK (connector IN ('http_document', 'fwc_mapd', 'fwc_mapd_award'));
