# Registry database

One D1 database, `zpkg-registry`, shared by `registry-proxy` and `accounts`.

- **D1 decides who may write:** users, sessions, tokens, orgs, members, the package catalogue and an audit log.
- **R2 decides what exists.** A version is claimed by one create-if-absent write, and installs read only R2. If D1 is down, publishing stops and installs continue.
- Tokens and sessions are stored as SHA-256 hashes. There are no passwords.

## Set it up once

1. `npx wrangler d1 create zpkg-registry`, then put the printed id into `registry-proxy/wrangler.toml` and `accounts/wrangler.toml`.
2. Give the deploy token (`CLOUDFLARE_WORKERS_DEPLOY_TOKEN`) the "D1 Edit" permission.
3. Create a GitHub OAuth app with the callback `https://auth.zpkg.net/callback`. Put its client id into `accounts/wrangler.toml` and its secret into the repository secret `ZPKG_OAUTH_CLIENT_SECRET`.

Each deploy applies new files in `migrations/`. A migration may only add, because the previous Workers still run while it is applied.

## Orgs

An org goes to the first person who claims it and shows as unverified. `isReservedOrg` in `shared/registry-db.js` holds the names nobody can claim: ours, other registries, well-known hosts and top-level domains. An org that already has packages in R2 cannot be claimed either; an operator adds its owner by hand.

## Publishing

A publisher must control the GitHub repository that the manifest names. The repository, or its owner's `.github` repository, holds `.well-known/zpkg-verify.txt` with the line `zpkg-verify=<org id>`. A refused publish prints the exact line. A repository that was renamed must be declared by its current name. Other Git hosts are not checked yet. `published_at` is always the registry's own time.

To go back to the API server, set `REGISTRY_BACKEND` to `"origin"` and deploy.
