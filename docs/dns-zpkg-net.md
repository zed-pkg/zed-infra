# zpkg.net DNS cutover runbook

The public domain is **zpkg.net**. `zpkg.tech` is parked for a future purpose
and must not accumulate app records. Both zones are on Cloudflare
(`maya`/`memphis` nameservers); zone ids (per the 2026-08-07 audit backup doc
in Linear): zpkg.net `b559136046dcffc550ee8b3ed49cdf09`, zpkg.tech
`4fbe6fea03ef155acfaabb906fe7489c`, account `62b833940607839add74bd2379cac303`.

State inherited from the 2026-08-07 Cloudflare audit/hardening pass (Linear
docs "Cloudflare — 2026-08-07 audit…" and "…DNS backup — pre-change
snapshot"): both zpkg zones already run `ssl: strict`, `min_tls_version: 1.2`,
`always_use_https: on`; zpkg.net carries SPF/DMARC/null-MX anti-spoofing
records (now declared in this module — import them) plus the live registry
tunnel CNAME; zpkg.tech carries only its three anti-spoofing records, which
deliberately stay dashboard-managed.

## Hostname map

| Hostname | Serves | Backed by |
| --- | --- | --- |
| `zpkg.net` (+ `www`) | Marketing site | GitHub Pages (`zed-pkg/zed-pkg.github.io`) |
| `user.zpkg.net` | Signed-in web UI | `zed-web-server.rs` on k8s; Worker `user-proxy` |
| `api.zpkg.net` | Full JSON API | `zed-api-server.rs` on k8s (port 8080); Worker `api-proxy` converts raw origin 52x failures to typed, cache-disabled 503s without substituting data. |
| `registry.zpkg.net` | Registry slice only | Same API process; Worker transition table and API Host guard allow only current machine-registry method/path pairs. On origin outage, npm and crates.io coordinates are answered from their public registries; a GitHub repository never answers for a package. |
| `web.zpkg.net` / `app.zpkg.net` | Aliases of `user.zpkg.net` | Same `zed-web-server` Service |
| `cdn.zpkg.net` | Public artifacts | Exact `cdn.zpkg.net/*` Worker Route for `zpkg-cdn`, with a private `zed-pkg-artifacts` binding. **Not** an R2 custom domain or k8s origin. |
| `org.zpkg.net` | Organization login | Originless `zpkg-org-proxy` Custom Domain. Cloudflare creates DNS and TLS; redirects are confined to the fixed app sign-in origin and validated local org paths. |
| `api./registry./web.<cloud>.zpkg.net` | Per-cloud canary/debug | `k8s/overlays/{aws,hetzner}` in the app repos |
| `origin-hetzner.zpkg.net`, `origin-aws.zpkg.net` | Origin A records, never proxied | Cluster edge nodes (ORESoftware/k8s-cluster) |

Defaults that already point here: `zed-cli` ships with
`registry.zpkg.net` (zed-cli#228), and `zed-interfaces`
`DEFAULT_REGISTRY_URL` is `https://registry.zpkg.net`
(`src/rust/registry.rs` after the polyglot layout move).
`DEFAULT_R2_PUBLIC_BASE` is `https://cdn.zpkg.net` — that hostname is the
Worker boundary above, not a rewrite of the registry origin.

## Status and deployment gate

The cluster/app records are declared in Terraform and checked by the drift
script. `cdn.zpkg.net` is allowlisted separately because its existing proxied
record is intercepted by a Worker Route; `org.zpkg.net` is allowlisted because
its Worker Custom Domain owns the record. On 2026-08-29 the apex still served
GitHub Pages, `api.zpkg.net` and `registry.zpkg.net` returned an origin 502,
and the CDN Worker answered through both the zone route and Workers.dev. The
2026-08-08 publish → install →
`--frozen` round trip is useful historical evidence, but it is not current
deployment proof and must not be reported as such.

**All three app hostnames currently resolve to the `zpkg-registry-local`
tunnel, not a cluster** — the Hetzner origin is down pending billing
reinstatement and neither cluster installs the zed apps yet (DEN-2881). The
`registry_origin` / `api_origin` / `web_origin` overrides carry that state
explicitly; clear them once DEN-534/DEN-535 promote a cluster origin. The
tunnel connector runs on the operator workstation and does not survive a
reboot — see the operational note in DEN-2831.

The steps below are therefore the *reference* procedure (and what a rebuild
or a second operator would follow), not outstanding work.

## One-time apply

1. **Token.** Create a Cloudflare API token scoped to Zone:DNS:Edit on
   `zpkg.net` (plus account R2 write if you want terraform to manage the
   buckets in the same apply). Export it as `CLOUDFLARE_API_TOKEN` — it is
   deliberately not a terraform variable. The athleto/fiducia/sonus tokens on
   disk are zone-scoped elsewhere; a broader DNS-edit token was granted
   temporarily during the 2026-08-07 audit (see the audit doc) — if it is
   still live, prefer minting the narrow zone token anyway.
2. **tfvars.** `cp terraform.tfvars.example terraform.tfvars` — the example
   already carries the real `account_id` and `zpkg.net` `zone_id`.
3. **Import the existing registry record — it is LIVE, not stray.** The
   manually created, proxied `registry.zpkg.net` record is a CNAME to the
   `zpkg-registry-local` Cloudflare tunnel
   (`2eb5c6d9-a2b7-4c5e-9222-2f43e91f90e1.cfargotunnel.com`), which serves
   the real registry (with published packages) from the operator
   workstation's docker container `zpkg-r2-api-1` on `localhost:8080`
   (DEN-2760; zed-cli's shipped default resolves through it). Import the
   three zpkg.net anti-spoofing records (SPF, DMARC, null MX) the same way —
   they exist live from the audit's hardening pass and are declared in this
   module. Applying with defaults
   repoints it at the cluster, which serves nothing until DEN-534/DEN-535
   promote the public API — so either accept that gap, or set
   `registry_origin` in tfvars to the tunnel hostname
   (`<tunnel-id>.cfargotunnel.com`, visible in the record you import) to
   keep the tunnel serving through the transition, and clear it at
   promotion. While the override is set, the drift check reports the
   registry record as DIFFERS — that is the expected transitional state.
   Import so the first plan is an update rather than a create conflict:

   ```sh
   # list records to get <record_id>
   curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
     "https://api.cloudflare.com/client/v4/zones/<zone_id>/dns_records?name=registry.zpkg.net" | jq '.result[] | {id, type, content, proxied}'
   terraform import cloudflare_dns_record.registry <zone_id>/<record_id>
   ```

   Import all four existing R2 buckets too (for example,
   `terraform import cloudflare_r2_bucket.artifacts <account_id>/zed-pkg-artifacts`);
   see `docs/r2-buckets.md` for the complete inventory.
4. **Plan/apply** with `proxy_app_records = false` (the default). Verified by
   a live dry-run on 2026-08-08 (imports into scratch state + plan, no
   mutations): with `registry_origin` set to the tunnel, the plan is
   14 creates + 1 in-place change (only the registry record's freeform
   comment) + 0 destroys — the email-record imports are exact no-ops, and
   the registry stays proxied on the tunnel (a `cfargotunnel.com` target
   only works proxied; the module forces that while the override is set).
   Caveat: the R2 bucket resources need a token with account R2 read/write —
   with a DNS-only token, import the four existing buckets separately or
   `-target` the DNS records.
5. **GitHub Pages custom domain.** After the apex record resolves:

   ```sh
   gh api -X PUT repos/zed-pkg/zed-pkg.github.io/pages \
     -f "cname=zpkg.net" -F "https_enforced=false"
   # wait for GitHub to issue the cert (Settings → Pages shows progress), then:
   gh api -X PUT repos/zed-pkg/zed-pkg.github.io/pages -F "https_enforced=true"
   ```

   The repo also carries `public/CNAME` so a settings wipe self-heals on the
   next deploy. Optionally verify the domain org-wide (Org → Settings →
   Verified domains) to protect against takeover.
6. **Cluster certs.** With DNS-only records resolving to the Hetzner edge,
   cert-manager (`letsencrypt-prod`, HTTP-01) issues `zed-api-server-tls` /
   `zed-web-server-tls` once the app Ingresses are synced. Note: the API
   Ingress is deliberately excluded while bootstrap bypasses
   (`ZED_AUTH_DISABLED`, `ZED_RATE_LIMIT_DISABLED`) are active — public API
   promotion is DEN-534/DEN-535. `web.zpkg.net` can go live first.
7. **Flip the proxy** (optional, after certs exist): set
   `proxy_app_records = true` and re-apply. Origin and per-cloud records stay
   DNS-only forever.

## Keeping the zone synced with the repo

CI runs `scripts/check-cloudflare-drift.sh` (workflow `cloudflare drift`) on
terraform PRs, weekly, and on dispatch — it compares the live zone against
the records declared in `terraform/cloudflare/main.tf` and fails on missing,
divergent, or unmanaged records. To arm it, add:

- repo secret `CLOUDFLARE_DNS_READ_TOKEN` — a second, read-only token
  (Zone:DNS:Read on zpkg.net only), never the edit token;
- repo variable `ZPKG_NET_ZONE_ID`.

Until both exist the job succeeds with a "not configured" notice. When the
edit token gains a second operator or CI applies, enable the commented R2
`backend "s3"` block in `main.tf` first — two concurrent local states against
one zone will silently fight.

## Verification

```sh
dig +short zpkg.net            # GitHub Pages IPs (185.199.108-111.153)
dig +short web.zpkg.net        # origin-hetzner (or CF proxy IPs once flipped)
dig +short org.zpkg.net        # Cloudflare edge IPs after org-proxy deployment
curl -sI https://zpkg.net | head -3
curl -s https://web.zpkg.net/healthz
curl -s https://api.zpkg.net/healthz        # only after DEN-534/535 promotion
curl -s https://registry.zpkg.net/healthz   # same root as api.zpkg.net today
curl -sI 'https://org.zpkg.net/login?org=zed-pkg'
# After workers/cdn-proxy is deployed:
curl -sI https://cdn.zpkg.net/ | head -5    # 404 on missing key is success; not an origin error
```

As of 2026-08-07 the Hetzner edge (95.217.171.250) did not answer on 80/443
from the public internet — check the node and `hcloud firewall` rules before
debugging DNS.
