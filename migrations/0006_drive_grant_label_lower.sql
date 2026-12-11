-- Pending grants are matched by email case-insensitively (lower(grantee_label) =
-- lower($email)); the raw-label index cannot serve that, so every Drive read
-- through a grant scanned drive_grant. Expression index for the lower() lookup.
create index if not exists drive_grant_label_lower_idx on drive_grant (lower(grantee_label));
