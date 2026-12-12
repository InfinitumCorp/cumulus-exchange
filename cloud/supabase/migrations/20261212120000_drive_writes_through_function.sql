-- Drive rows are written only by the drive Edge Function (service_role, explicit tenant filter).
-- Signed-in users kept insert/update/delete on these tables through PostgREST, so in supabase auth
-- mode a user could PATCH an object's size_bytes (the quota trigger counts only inserts and deletes)
-- or delete object/version rows while the ciphertext stayed in storage: a quota bypass.
-- Reads stay as they were (RLS policies unchanged).
revoke insert, update, delete on table cumulus.objects from anon, authenticated;
revoke insert, update, delete on table cumulus.shares from anon, authenticated;
revoke insert, update, delete on table cumulus.versions from anon, authenticated;
revoke insert, update, delete on table cumulus.grants from anon, authenticated;
revoke insert, update, delete on table cumulus.activity from anon, authenticated;
