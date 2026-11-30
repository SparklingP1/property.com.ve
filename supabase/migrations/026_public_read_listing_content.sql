-- Migration 026: the public key may read listing descriptions and agent contacts again.
--
-- Owner decision 27 Nov 2026 (#503): property.com.ve shows full listings
-- (the source's description, every photo, the agent's name and contacts),
-- replacing the 21 Nov link-out rules behind migration 025. Listing pages
-- read with the anon key, so these columns need anon/authenticated SELECT.
--
-- Unchanged from 025: no public INSERT/UPDATE/DELETE, and the street
-- address, postal code and coordinates stay unreadable (not shown anywhere).
--
-- Undo: REVOKE SELECT (description_full, description_full_es,
--   description_full_en, agent_name, agent_phone, agent_email, agent_whatsapp)
--   ON public.listings FROM anon, authenticated;

GRANT SELECT (
  description_full,
  description_full_es,
  description_full_en,
  agent_name,
  agent_phone,
  agent_email,
  agent_whatsapp
) ON public.listings TO anon, authenticated;
