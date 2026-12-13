# Cumulus://Cloud MIL

Sovereign edition of Cumulus Drive for a government region, a forward edge node, and air-gapped operation. It is a separate process from commercial Cloud. `cloud/src/main.mjs` is unchanged and still defaults to Cumulus://ID.

The MIL process verifies bearers with a local public JWKS. It does not call Cumulus://ID `/userinfo`, does not use Supabase, and does not fetch geo datasets. `fetch` to any host outside loopback and the names in the profile throws.

This is a software posture. Close egress on the host as well. The classification field is an operator label the import check enforces. It is not an accreditation.

## What boots

| Variable | Required | Meaning |
| --- | --- | --- |
| `CUMULUS_EDITION` | `mil` | Refuses to start otherwise. |
| `CUMULUS_MIL_AIRGAP` | `1` | Explicit air-gap switch. |
| `CUMULUS_MIL_REGION` | `gov-east`, `gov-west`, `gov-central`, or `gov-isolated` | Residency label. `gov-isolated` cannot run `CUMULUS_MIL_ROLE=edge`. |
| `CUMULUS_MIL_ROLE` | `region` or `edge` | A region node is the enclave store. An edge node is a forward Drive with its own disk. |
| `CUMULUS_MIL_SITE` | short name | Required on an edge. Defaults to `region` on a region node. |
| `CUMULUS_MIL_CLASSIFICATION` | `unclassified`, `cui`, or `restricted` | A backup sealed at a higher label cannot be verified here. |
| `CUMULUS_ROOT_DOMAIN` | enclave domain | `cumuluscloud.app` and other public SaaS names are refused. There is no commercial default. |
| `CUMULUS_MIL_ISSUER` | enclave issuer URL | https, or http only on loopback or a private address. |
| `CUMULUS_MIL_AUDIENCE` | exact audience | No wildcard. |
| `CUMULUS_MIL_JWKS_FILE` | public JWK Set | A key that contains `d` or another private field is refused. Remote JWKS URLs are refused. |
| `CUMULUS_KMS_MASTER_KEY` | 32 bytes, base64 or hex | Same rule as commercial Drive. Not written into backups. |
| `CUMULUS_BOOTSTRAP_TOKEN` | at least 16 characters | Creates tenants. |
| `CUMULUS_SHARE_SECRET` | at least 16 characters | Share-link HMAC. |
| `CUMULUS_MIL_TRANSFER_KEY` | at least 32 characters | Sneakernet seal. Must differ from the bootstrap token and the share secret. |

`CUMULUS_AUTH_MODE=cid`, `keycloak`, and `supabase` are refused, as are `CID_ISSUER`, `CUMULUS_KEYCLOAK_JWKS_URL`, `CUMULUS_SUPABASE_URL`, `CUMULUS_ALLOW_SUPABASE`, and `INFINITUM_GEO_ENABLED`.

Storage is the local filesystem, or S3 only when the endpoint host is loopback, a private address, the enclave domain, or a single-label name in `CUMULUS_MIL_ALLOW_HOSTS`. File and project caps can be lowered with `CUMULUS_MIL_MAX_FILE_BYTES` and `CUMULUS_MIL_PROJECT_BYTES`. They cannot be raised above the Drive caps.

Tokens must be RS256 or ES256, carry `cid` and the same `sub`, list only `drive.read`, `drive.write`, and `drive.share`, and live at most `CUMULUS_MIL_MAX_TOKEN_SECONDS` (default 900, range 60–3600). A header with `jku`, `x5u`, or `jwk` is rejected.

`GET /healthz` adds the edition posture to the commercial body. `GET /v1/edition` returns that posture and no secrets.

## Edge node

`cloud/deploy/docker-compose.mil.yml` runs Postgres and the MIL Drive. It does not start Keycloak and does not pull a public identity image. Secrets come from the shell (`${VAR:?...}`), not from the file.

Load the images on a connected build host, carry them across, then:

```sh
docker load -i node-22-alpine.tar
docker load -i postgres-16-alpine.tar
docker compose -f cloud/deploy/docker-compose.mil.yml build
docker save cumulus-mil-drive > cumulus-mil-drive.tar
```

On the disconnected host:

```sh
docker load -i postgres-16-alpine.tar
docker load -i cumulus-mil-drive.tar
docker compose -f cloud/deploy/docker-compose.mil.yml up -d --pull never
```

Set `CUMULUS_MIL_ROLE=edge`, `CUMULUS_MIL_SITE` to the forward site, and `CUMULUS_MIL_REGION` to the enclave the node belongs to (`gov-east`, `gov-west`, or `gov-central`). Ports are published on `127.0.0.1` only. `CUMULUS_MIL_ALLOW_HOSTS=postgres` is the compose service name and must stay a single label.

There is no live replication between the edge and the region. Move bytes with the seal below.

## Air-gap install

On the connected build machine, from `cloud/`:

```sh
npm ci
npm run licenses
node mil/pack.mjs --out /tmp/cumulus-mil-bundle --with-deps
```

The command prints `MANIFEST.sha256`. Carry that digest by a path other than the bundle. `--with-deps` refuses the bundle if `npm run licenses` would fail (GPL, AGPL, LGPL, or MinIO).

On the disconnected host:

```sh
node mil/pack.mjs --verify --dir /path/to/cumulus-mil-bundle --digest <carried hex>
cd /path/to/cumulus-mil-bundle/cloud
node mil/main.mjs
```

A source-only bundle omits `--with-deps`. The image path above is the one that does not run a package install on the far side.

Placeholders live in `cloud/mil/env.example`. Generate keys on the enclave.

## Sneakernet

Seal a backup made by `scripts/backup.mjs`. The master key stays off the media. The receiving node must use the same master key or the blobs will not open, the same transfer key, and the same region. A higher classification cannot be verified on a lower node. Moving from `unclassified` onto `cui` is allowed.

```sh
node scripts/backup.mjs backup --sqlite <drive.sqlite> --blobs <blob dir> --dir <backup dir>
node mil/transfer.mjs seal --dir <backup dir>
node mil/transfer.mjs verify --dir <backup dir>
node scripts/restore.mjs --sqlite <empty drive.sqlite> --blobs <blob dir> --dir <backup dir>
```

Verify before restore. A bad seal does not modify the backup.

## Tests

```sh
cd cloud
npm ci
npm run test:mil
npm run licenses
```

`npm test` runs the same MIL tests with the rest of the Drive suite. Commercial `/healthz` stays `{ "ok": true, "service": "cumulus-drive" }`.
