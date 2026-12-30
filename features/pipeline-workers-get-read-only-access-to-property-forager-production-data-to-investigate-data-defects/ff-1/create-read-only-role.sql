-- FF-1: Create read-only Postgres role for pipeline workers
-- Database: taxharvest (grimm)
-- Purpose: Allow pipeline workers to SELECT from investigation tables only
-- Created: 2026-12-07 (feature request e17e22fb)
--
-- EXCLUDED TABLES (deliberate):
--   - "User" (user data)
--   - "SupportTicket" (support data)
--   - "cletus_*" (internal data)
--   - "payment" (payment data)
--   - "contact" (contact data)
--
-- USAGE:
--   1. Run as owner on grimm (prod data-store change)
--   2. Set password separately (not in this file)
--   3. Credential written to owner-only file on grimm
--   4. Copy to wok per node-ops protocol

-- Create role with connection limit of 2
CREATE ROLE pipeline_workers_readonly LOGIN CONNECTION LIMIT 2;

-- Set statement timeout (seconds)
ALTER ROLE pipeline_workers_readonly SET statement_timeout = '30s';

-- Grant schema usage
GRANT USAGE ON SCHEMA public TO pipeline_workers_readonly;

-- Grant SELECT on allowlisted investigation tables
GRANT SELECT ON TABLE property TO pipeline_workers_readonly;
GRANT SELECT ON TABLE county TO pipeline_workers_readonly;
GRANT SELECT ON TABLE county_config TO pipeline_workers_readonly;
GRANT SELECT ON TABLE ingest_source TO pipeline_workers_readonly;

-- NOTE: Password is NOT set here. Owner sets it via:
--   ALTER ROLE pipeline_workers_readonly PASSWORD '<secure-password>';
-- Then writes credential to owner-only file on grimm.
