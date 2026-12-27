-- Only the Drive function writes Drive rows.
-- Do not apply this file to the live project from CI. cloud/DEPLOY.md is the operator step.
--
-- With CUMULUS_AUTH_MODE=supabase a signed-in user could write these tables directly through
-- PostgREST, bypassing the function. Quota accounting trusts the rows: an object inserted with a
-- negative size, or a size or version row edited and then deleted through the API, changed
-- used_bytes and so lifted the tenant's cap. authenticated keeps SELECT (row level security
-- still applies); the function writes as service_role and filters by tenant.
-- Deploy the function from the same revision first: an older one writes as the user.

revoke insert, update, delete, truncate on table
  cumulus.objects,
  cumulus.shares,
  cumulus.versions,
  cumulus.grants,
  cumulus.activity
from anon, authenticated;
