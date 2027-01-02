# Registry database

One D1 database, `zpkg-registry`, shared by `registry-proxy`, `accounts`, `mcp` and `scanner`.

- **D1 decides who may write:** users, sessions, tokens, orgs, members, the package catalogue and an audit log.
- **R2 decides what exists.** A version is claimed by one create-if-absent write, and installs read only R2. If D1 is down, publishing stops and installs continue.
- **R2 also keeps how each version got there** in the object's metadata: when it was received, the org id, the user, the token, and how the repository was checked. `versions` can be rebuilt from it.
- Tokens and sessions are stored as SHA-256 hashes. There are no passwords.

## Set it up once

1. `npx wrangler d1 create zpkg-registry`, then put the printed id into the `wrangler.toml` of `registry-proxy`, `accounts`, `mcp`, `scanner` and `registry-backup`.
2. Give the deploy token (`CLOUDFLARE_WORKERS_DEPLOY_TOKEN`) the "D1 Edit" permission.
3. Create a GitHub OAuth app with the callback `https://auth.zpkg.net/callback`. Put its client id into `accounts/wrangler.toml` and `registry-proxy/wrangler.toml`, and its secret into the repository secret `ZPKG_OAUTH_CLIENT_SECRET`.
4. For each other provider you want, make an OAuth app with the same callback. Put its client id into `accounts/wrangler.toml` and its secret into the repository secret. A provider without both is not offered.

   | Provider | Where | Permissions | Repository secret |
   |---|---|---|---|
   | GitLab | a group's Settings, Applications; "Confidential" | `openid`, `profile`, `email` | `ZPKG_GITLAB_CLIENT_SECRET` |
   | Google | Google Cloud console, OAuth client of type "Web application"; publish the consent screen | `openid`, `email`, `profile` | `ZPKG_GOOGLE_CLIENT_SECRET` |
   | Atlassian | developer.atlassian.com, OAuth 2.0 integration; switch on sharing under "Distribution", or only you can use it | User identity API, `read:me` | `ZPKG_ATLASSIAN_CLIENT_SECRET` |
   | Bitbucket | a workspace's settings, OAuth consumers; "private consumer" | Account: Email and Read | `ZPKG_BITBUCKET_CLIENT_SECRET` |
   | Hugging Face (sign-in only, proves no org name) | huggingface.co/settings/applications/new | `openid`, `profile`, `email` | `ZPKG_HUGGINGFACE_CLIENT_SECRET` |

   Atlassian is switched off: its page refuses the sign-in with "This app requires access to a User identity site", although the app is account-level and shared. Nobody has signed in with it. To try again, put the id back into `accounts/wrangler.toml`.

5. Make the key that encrypts the secrets of authenticator apps with `openssl rand -base64 32`, and put it into the repository secret `ZPKG_TOTP_KEY`. Keep a copy in a password manager, because GitHub and Cloudflare never show it again. With another key no code is right any more, and nobody can sign in. The deploy stops if it is missing.
6. `npx wrangler r2 bucket create zpkg-registry-backups`. Keep it private, and bind no other Worker to it. Then lock new copies for 30 days, so that not even the backup Worker or the deploy token's bucket access can delete them: `npx wrangler r2 bucket lock add zpkg-registry-backups recent d1/ --retention-days 30`.

Each deploy applies new files in `migrations/`. A migration may only add, because the previous Workers still run while it is applied.

## Accounts

People sign in with GitHub, GitLab, Bitbucket, Atlassian, Google or Hugging Face. `identities` holds the provider's permanent id, and that decides who somebody is from the second sign-in on.

`/login` finds the accounts that a sign-in may open: those it has opened before, and those with an address that the provider has verified for this person. GitHub and Bitbucket can name several addresses. `/choose` shows each with its picture, its name and those of its addresses that this person has just shown, and the person confirms one, also when there is only one. It shows nothing else, because no code was entered yet, and whoever controls one address must not learn the others. Without any, `/signup` shows who they are at that provider and asks for a username for the new account. Then `/verify` asks for a code ("Second step" below). Until that is done, `signups` keeps what the provider said and what the person chose, for ten minutes after each step.

A new account needs an email address that the service has verified. Otherwise nothing is created, and the page suggests another service first; this one can be added under "Account" afterwards. Atlassian does not document that it verifies addresses, so count on that path there. Accounts from before this rule keep working.

Somebody who signs up and has an account already may create another one. There are two limits, each counted by itself (`MAX_ACCOUNTS`): five accounts for one verified email address, whichever services it comes from, and five for one account at a service, such as one GitHub account, whichever addresses that has. They hold for creating an account and for adding a service under "Account". Somebody who opens an account by its address is stopped only by the second one, because the account exists already. Nobody loses an account that they have: when a service reports a new address, an address can get more than five, and then it creates no others. The publishing limits count all accounts that share a sign-in or an address together, so this gives nobody more room.

`identity_emails` keeps the verified addresses as text, to show them under "Account". The primary one is the main address of the oldest sign-in, unless the person chose another. Before 0011 we kept only hashes: such a sign-in still finds its account, and its addresses appear after the next sign-in with it. An unverified address never leads to an account, because anybody can type somebody else's. If such an address already has an account here, the sign-in is refused and the page explains how to add the provider under "Account".

Whoever controls an email address, also by buying an expired domain, can choose its accounts, but needs the code to get in. "Account" lists all ways to sign in, and `user.link` in `audit_log` records each new one. If one of the accounts is switched off, the sign-in opens only accounts that it has opened before, and creates none.

#### Changing the addresses

The inbox of the primary address decides who can reach an account, so that nobody adds a private address to a work account with a borrowed session (`shared/account-emails.js`, `accounts/src/emails.js`). Each change takes the authenticator app or a passkey, and codes from these inboxes:

| Change | Primary address | New address |
| --- | --- | --- |
| Add an address | yes | yes |
| Add a service, also when the account has its address already | yes | no, the service has verified it |
| Add an address that waits (below) | yes | no, the service has verified it |
| Choose another primary address | yes | yes |
| Choose another one without the inbox of the present one | no, but 7 days of waiting | yes, twice |
| Sign in with a service that never opened the account and finds it by an address ("Second step" below) | yes | no |

- **Addresses that wait:** a service can have more addresses than the account, for example a GitHub account with the work address and a private one. The others go to `held_emails`. There they open nothing, count for no limit and cannot become the primary one, until the person adds them under "Account". A new account has all addresses of its first service at once, and so does an account that had none.
- **Codes** have six digits and work for ten minutes, five tries, one change and one account. Asking takes a sign-in from the last 10 minutes. We send at most 10 a day for one person, 5 to one address and 200 in all. Codes for a sign-in are counted apart, with 1,000 in all, so neither kind can use up the other's. A recovery code does not do in place of the app.
- **Without mail:** messages need `DOMAIN_MAIL_FROM` ("Domain codes" below). Until it is set, the app or the passkey is all that a change takes, and an address that no service has verified cannot be added.
- An address that a person types becomes a row in `identities` with the provider `email`. It counts like the verified address of a service, but is no way to sign in by itself.
- `users.primary_email` holds the choice. It stops counting when the account no longer has that address.
- **A lost inbox:** somebody who cannot read the inbox of the primary address picks another one under "Account" and waits 7 days (`shared/lost-inbox.js`). The start and the end each take a code from the new inbox, and the app or a passkey. At the start we warn the old address. Its link, which shows a button, stops the wait without signing in, and so does the button that every page of the account shows meanwhile. Another authenticator app or another primary address ends the wait too. Whoever does not finish within 14 days after it starts again.
  - If the warning cannot be sent, nothing starts, except when Cloudflare holds back mail to that address after it bounced (`E_RECIPIENT_SUPPRESSED`), because that is what a lost inbox looks like.
  - The warning does not name the new address, because the old inbox may belong to somebody else by now.

### Usernames

Every new account picks a username, such as `alex-work` (`shared/usernames.js`). An account from before is asked after its next sign-in, and shows its name at the service until then.

- **It proves nothing.** An org still takes the proofs below. So that nobody takes a username for an org, the name of an org is left to its members, and reserved names are left to nobody.
- **Names that differ only in `-` are the same one.** `usernames` keeps every name that an account has had, so nobody can take an old one and pass for its holder.
- **It can be changed** once in 30 days. The first choice does not count.
- Authenticator apps show the username from when they were connected.

Pictures are drawn from the account's id (`accounts/src/avatar.js`). `users.avatar` says which of 120 the person picked.

### Second step

Every sign-in with a service takes six digits from an authenticator app, such as Authy (`shared/second-factor.js`, `accounts/src/second-factor.js`). Cloudflare's own authenticator support belongs to Access, which is for the members of a company, so this is our own.

- **A new account** is created by the first right code. **An account from before this** gets its app at its next sign-in, and all sessions from before have ended. Until then, whoever can sign in with one of its addresses and reads the inbox of its primary one can connect theirs.
- **The first time with another service** also takes six digits from the inbox of the account's primary address, because a service may have verified an address years ago. Once the service has opened the account, the app is enough. The app's code comes first, so strangers cannot make us send mail; an account without an app takes the code from the inbox before it gets one. The page names the primary address only to somebody who has shown it or given the app's code. If the message cannot be sent, nothing opens. Without `DOMAIN_MAIL_FROM` this step is left out.
- **Nothing changes before the code is right:** the sign-in is not added to the account, and no session starts. A session without a code (`sessions.second_factor` is 0) is not accepted.
- **Each code works once**, within 30 seconds of its time. From the fifth wrong code in a row, each has to wait twice as long as the one before, from one minute up to a day. D1 counts this for the account, because Cloudflare's rate limits are separate in each of its locations.
- **Recovery codes:** ten, shown once, each works once. They are not held up by somebody else's wrong codes. We keep only their hashes.
- **"Account"** connects another app or makes new recovery codes, with a sign-in from the last 10 minutes that took a code. Another app ends all other sessions.
- **Access tokens** are not affected. They work in `zed` and CI without a code, and only somebody who is signed in can make one.

- **A passkey** replaces both the service and the code (`shared/passkeys.js`). The device keeps the key and checks a fingerprint, face or PIN before it signs; we insist on that. Adding one takes a code from the app, not a recovery code, and removing one a sign-in from the last 10 minutes. An account can have ten. Whoever signed in with one cannot replace the authenticator app or make recovery codes (`sessions.second_factor` is 2), because that would also open what takes the app, such as the primary email. Each signature is for a challenge that works once, for five minutes and for one purpose. Passkeys belong to the host in `PUBLIC_URL`: if that changes, nobody can use theirs any more.

- **A program** such as `zed` gets a token that its person allows in the browser (`shared/cli-requests.js`, after RFC 8628). `POST /cli/start` names it and what it asks for: permissions, one organization or all, and up to 365 days. The person opens `/cli`, compares the code, and confirms with a passkey or a code from the app, because a session alone would let a stranger's link do it. One network can have ten requests open (`cli_requests.network_sha256`), and requests that are over are deleted every hour. The program asks `POST /cli/token` until then, and the token is made when it is fetched. A passkey always needs a person, so what runs on its own uses such a token.

`authenticators.secret` is encrypted with the Worker secret `TOTP_KEY` (AES-GCM), so the database or a backup alone gives nobody a code.

Somebody who has lost both the phone and the recovery codes writes to the operator. Check well that it is them, for example with a file in a repository of theirs, because this opens the account to whoever controls its address. Then the next sign-in connects a new app:

```sh
npx wrangler d1 execute zpkg-registry --remote --config registry-proxy/wrangler.toml --command "
  DELETE FROM sessions WHERE user_id = '<id>';
  DELETE FROM recovery_codes WHERE user_id = '<id>';
  DELETE FROM passkeys WHERE user_id = '<id>';
  DELETE FROM authenticators WHERE user_id = '<id>';"
```

## Orgs

There are two kinds of names. No domain starts with `@`, so they never meet, whatever endings domains get (`shared/package-segment.js`).

**`com.foo`** belongs to the owner of foo.com, and its packages are `com.foo.net.http`. It takes that domain alone, shown in the last hour. It does not matter for it whether `foo` is reserved or taken. Only the registered domain counts, not a subdomain. An account cannot stand in for it: on some hosts, accounts can be called `com.foo`. If somebody had the org `foo` before `.foo` became a domain ending, nobody gets `foo.shop`, because its packages would pass for theirs.

**`foo`**, written `@foo` as in `@foo.net.http`, takes two proofs, shown by one person within an hour:

- an account or organization `foo` on GitHub, GitLab or Bitbucket, which they own (`accounts/src/providers.js`);
- either a domain `foo.<any ending>`, by a TXT record at `_zpkg.<domain>` or a code mailed to its administrator (`accounts/src/domains.js`), or the name `foo` on a second of these hosts. Subdomains such as foo.github.io do not count, and neither do two domains.

One alone is not enough, because foo.com, foo.org and github.com/foo can be three different owners. With two, the org is plain `foo`, whatever the ending of the domain. If two people each have two, the first to claim gets it. Two hosts are the weaker way: a name that is still free on both costs nothing to register. `verified_by` shows which way was used. npm cannot be a proof, because it has no sign-in for other sites.

We read the list of organizations once, and GitHub's and GitLab's access is given back right after. Members who are not owners cannot claim. A GitLab group must be public, because GitLab tells us only its name and we look up its permanent id. `account_proofs` holds the proofs. `orgs.verified_by` keeps both, such as `github:123 dns:foo.org` or `github:123 gitlab:456`; an org from before this rule has only the first. A person who renames the account or loses the domain later keeps the org, and the next holder of the name cannot take it. The operator settles disputes.

`isReservedOrg` in `shared/registry-db.js` holds the names nobody can claim: ours, other registries, well-known hosts, and top-level domains (`shared/top-level-domains.js`), because `@com.acme.http` would read as a package of acme.com's owner. An org that already has packages in R2 cannot be claimed either, in any spelling; an operator gives it to its owner.

The table `reserved_orgs` adds well-known companies and projects. The list is in `migrations/0006_reserved_orgs.sql`, without `-` and `_`, so `red-hat` is as reserved as `redhat`. It leaves out companies whose name is an ordinary word that many projects use. To change it, add a migration. An org that has an owner already keeps its name.

**Codes.** The owner of a reserved name writes to the operator (`shared/contact.js`), from an address at the company's own domain. Anybody can write any sender into an email, so always answer to that address and never to another one they mention. An operator makes a code at https://app.zpkg.net/codes and sends it there. Whoever signs in and enters it under "Your organizations" gets the name. It works once and for 20 days, a newer code replaces it, and it never takes a name from somebody who has it (`shared/org-codes.js`). We keep only the hash. `OPERATORS` in `accounts/wrangler.toml` lists who can make codes.

**Domain codes.** Instead of the TXT record, a person can have a code sent to `admin@`, `administrator@`, `webmaster@`, `hostmaster@` or `postmaster@` at the domain, the addresses that certificate authorities use for the same purpose. No other address counts, because it may belong to any user of the domain. The code works for a day, and only for the person who asked and that domain (`shared/domain-codes.js`). We send at most 5 a day for one person, 3 to one domain and 200 in all.

`DOMAIN_MAIL_FROM` in `accounts/wrangler.toml` is the sender, the only one that the binding allows. Empty switches off these codes and those for accounts. It needs the Workers Paid plan, because the free one sends only to addresses that confirmed it, and `mail.zpkg.net` under Email Service, Email Sending in the Cloudflare account. The records for zpkg.net itself, which refuse all mail, stay as they are.

There is an older way without a code, for a person who has signed in with GitHub: an administrator of this repository starts the workflow `give an organization to a person`. The first run only shows what it would write; tick `write` in the second. It refuses an org that has members, and it finds the person by the permanent GitHub number. A reviewer of the environment `registry-operator` has to approve each run. That environment holds `CLOUDFLARE_D1_TOKEN`, which can only change D1.

### Members

`shared/org-members.js` has the rules. An org can have any number of owners, admins and members. The limit of five accounts is for one person's email address and has nothing to do with this.

| | Member | Admin | Owner |
| --- | --- | --- | --- |
| Publish packages, withdraw and restore versions | yes | yes | yes |
| Invite and remove members | | yes | yes |
| Invite and remove admins, change roles | | | yes |
| Move packages, change signing keys, change the contact and the privacy, hand the org on | | | yes |

- **Whoever claims an org is its owner.** There is always one whose account works: the last one cannot leave or take another role.
- **Everybody else is invited by email,** as a member unless the inviter chooses admin. To be an owner takes a second step, when it is known which account it is. Somebody who owns as many orgs as one person may (`MAX_ORGS_PER_USER`) cannot be made an owner of another.
- **An invitation is for an address, not for whoever has the link.** Only an account with that verified address can accept it, and sees it on every page. It works for 7 days, and only while the person who made it could still make it. At most 20 a day by one person, 5 to one address and 200 in all.
- **Without mail** (`DOMAIN_MAIL_FROM` is empty, see "Domain codes" above), the page shows the link to pass on. Set the sender in `accounts/wrangler.toml` and `registry-proxy/wrangler.toml`, because a token can invite people too.
- Every change on the website takes a sign-in from the last 10 minutes. Removing somebody also revokes their tokens that are only for this org.

An owner can make somebody else an owner and leave. That hands the org on without the waiting time, the proofs and the new org id of a transfer, so installers do not notice. `audit_log` records it.

### Contact and privacy

`shared/org-privacy.js` has the rules, and owners change them at `/settings?org=<org>` on app.zpkg.net, with a sign-in from the last 10 minutes.

**Contact.** An org has a primary contact email and up to five `https:` links, such as Discord or Slack. The email is an address of the owner's own account, so it is proved and nobody can name a stranger's. Claiming on the website asks for one. An org from before this, one claimed with a token or a code, and one that changed hands have none until an owner chooses it; the website reminds them. We never publish the address of an account by ourselves. The contact is shown only while somebody in the org has that address.

**Privacy.** Each thing that people outside the org can see is a box of its own, and a level is only a name for some of them (`LEVELS`):

| | Org in search and lists | Packages in search, lists and the feed | Packages on the org's page | Email | Links | Comments |
| --- | --- | --- | --- | --- | --- | --- |
| Public | yes | yes | yes | yes | yes | yes |
| Unlisted | | | yes | yes | yes | yes |
| Semi-private | yes | | | yes | yes | |
| Private | yes | yes | yes | | | |
| Super private | | | | | | |

One more box shows the contact only to people who are signed in. With nothing ticked, the page of the org looks like a name that does not exist. An org that hides its packages is found only by its name, because finding it by meaning would tell what they do.

This counts on the website, in `/v1/search` and `/v1/packages` at the registry, and in the MCP server. It hides and does not lock: whoever knows the full name of a package can open its page and install it, and `/v1/changes` names every version for those who keep copies.

### Releases and comments

`/releases` on app.zpkg.net lists new versions, the newest first, and goes on when people scroll. Each version has a page at `/releases/<org>/<name>/<version>`, where people ask questions and comment (`shared/release-comments.js`).

- **Anybody can read, and whoever has an account with a username can write.** The username is shown next to it. Somebody in the org can choose, each time, to show that they belong to it; otherwise nothing tells.
- **Two levels of nesting:** a comment takes replies, and those take replies (`MAX_DEPTH`).
- **Plain text** of up to 2,000 characters, without links or pictures. An account can write 10 an hour and 50 a day, and a release holds 500.
- **Removing:** the author, an owner or admin of the org, or an operator (`OPERATORS`). The text is deleted, also from D1, and stays only in backups until they expire. An empty place is left while there are answers. `audit_log` records it when it was somebody else's.
- **Switching off:** an owner unticks the box under "Contact and privacy". The comments come back when it is ticked again.
- Members see the last comments of others on the page of their org. We send no mail about them.

A release that is withdrawn has no page, and its comments come back when it is restored.

### Transfers

`shared/org-transfers.js` hands an org to somebody else. An owner names an account by its username, and that person has five days to prove the org's name, with both proofs, and approve. Then either side can still stop it for seven days, unless the org never published. `finishTransfers` then replaces all members with the new holder, revokes the org's tokens and gives the org a new id, so the old repositories no longer vouch for it. It also removes the contact, which was the old holder's. Names given by the operator cannot be transferred this way.

**Nothing happens halfway.** Each step is one D1 transaction that checks everything again. A version is also a file in R2, which no transaction covers, so there is a lock for each org too: the Durable Object `OrgLock` in the registry Worker (`shared/org-lock.js`). Publishing and withdrawing share it, and a handover takes it alone. A handover that cannot get it runs an hour later, and a publish gets 503 `org_busy`. The lock is renewed for as long as the work takes. If a Worker crashes, its lock ends after 30 seconds. If a publish loses its lock without noticing, D1 refuses to record the version, and the publish removes it from R2. Withdrawing or restoring a version is undone in the same way.

Before you switch transfers on, `zed` has to warn people when a package they use comes from a new owner. It notes `owner_id` in the lockfile, but a release that compares it is still missing.

The pages are under `/transfers` on app.zpkg.net, and the accounts Worker finishes due transfers every hour. Both are off until `TRANSFERS_ENABLED` in `accounts/wrangler.toml` is `"true"`; setting it back holds transfers that are under way, and they get a new week when it is on again. Starting and approving need a sign-in from the last 10 minutes. Everybody concerned sees a notice on every page. An org can have several owners now, and the co-owners need that notice after the transfer too, which is still missing.

### Moving one package

`shared/package-moves.js` gives a package another name, in the same org or in another one. The org is part of the name, and the name is in every archive, so the old versions cannot go along:

- **The old name** keeps its versions, and they still install. It takes no new ones (409 `package_moved`), its page points to the new name, and the registry's listing says so in `moved_to`, such as `"@acme.net.http"`, once a version can be installed there. Withdrawing a version there still works.
- **The new name** gets the next versions. It may be a package that exists already, but not one that has moved away itself.
- **Nobody is moved without noticing.** A project gets code from the new org only after somebody writes the new name into it. So this does not wait for `TRANSFERS_ENABLED`, but `zed` does not show `moved_to` yet.

Somebody who owns both orgs moves a package at once. Otherwise an owner of the new org has five days to approve, and then either side can stop it for seven days. An owner of the old org can open the old name again at any time. Starting and approving need a sign-in from the last 10 minutes, and one person can start five a day.

The last step is one D1 transaction under the lock of the old org, as for a transfer. The accounts Worker runs it every hour for moves that are due. `packages.moved_to_org` and `moved_to_name` say where a package is now, and `package_moves` is the history. The listing is the one answer about a move that installers read, and it leaves `moved_to` out when D1 does not answer within half a second.

## Publishing

A publisher must control the repository that the manifest names. On GitHub and GitLab it holds `.well-known/zpkg-verify.txt` with the line `zpkg-verify=<org id>`; on GitHub the owner's `.github` repository can hold it for all of them. A refused publish prints the exact line. A repository that was renamed must be declared by its current name. Other Git hosts are not checked yet, and are recorded as `unchecked_host`. A manifest without a repository is refused. `repo_id` is the permanent id at the host that the address names.

The registry opens every archive and checks the Atto manifest at its root (`shared/artifact-manifest.js`). `zed publish` and `zed pack` check the same, but anybody can send an archive without them, and a checksum or signature says only that the archive is the one somebody sent.

- `.atto.toml` and `.atto.app.toml` describe an app, and an app cannot be published.
- `.atto.pkg.toml`, `.atto.cli.toml` and `.atto.daemon.toml` must have the name of the package, and its version if they give one. An archive has at most one of them.
- Each of their `[dependencies]` has an exact version such as `1.4.2`. A range, or a path without a version, is refused.
- The older `.ores.pkg.toml` is checked for its name only. What was published before these rules stays as it is.

`shared/atto-published-manifests-v1.json` has the cases. zed-cli tests against a copy of it, so change both together.

### From the website

`app.zpkg.net/publish` takes a file, a Git tag or an address, and follows the same rules (`registry-proxy/src/web-publish.js`). The accounts Worker passes the form on and cannot write packages itself.

- **File:** a `.zip` or `.tar.gz` of up to 10 MB, 32 MB unpacked.
- **Tag:** of a public repository on GitHub or GitLab. We look up the commit and fetch its code, and leave out what `zed publish` leaves out (`shared/default-excludes.js`, a copy of the list in zed-interfaces). A repository with its own rules for that is refused, because only `zed` can follow them.
- **Address:** any `https` address, together with the SHA-256 of the file.

We pack the files again in the form that installers expect, so the published checksum is always our own. What `zed pack` made is the exception and keeps its bytes. If such a file comes from `<base>/artifacts/<sha256>.tar.gz`, then `<base>` is recorded as a mirror. Installers look for that address and no other, so an ordinary download link cannot be a mirror. The hourly copies on GitHub (below) are the second source for every package.

A signature needs the publisher's private key, so only `zed publish` can make one.

`published_at` is the time the publisher wrote, because signatures cover it. `registry_received_at` is the registry's own time. Use that one to decide how old a release is.

Publishing always takes an account. One account may publish:

| | Limit |
|---|---|
| New packages | 3 in 20 minutes, 10 a day, 20 a week |
| Versions, the first one of a package included | 5 an hour, 100 a week |
| Size of all files | 1 GiB a day |

The numbers are in `shared/registry-db.js`, and each window ends now: "a day" is the last 24 hours. `uploads` counts a version before its file is stored, in the same statement that checks the limit, so parallel uploads cannot pass it. An upload that fails after that still counts; one that is refused, or a version that exists already, does not. The answer is 429 with `retry-after`. The limits are for the account and not for the org, so each member has their own. The operator token has no limit. It works only in orgs that have no members.

One address may search at the registry, or open the public pages of app.zpkg.net, 60 times a minute. The lists of packages and orgs have a budget of their own, 240 a minute (`BROWSE_LIMIT` in `accounts`), because their search asks while people type. `READ_LIMIT` in the `wrangler.toml` of `registry-proxy` and `accounts` is one budget, because both have the same `namespace_id`.

Installing takes no account. One address may make 3,000 requests a minute to the registry and the CDN together (`INSTALL_LIMIT` in both `wrangler.toml` files), which is some 1,000 packages. It is this large because an office, a VPN or a CI service can share one address, and we cannot tell which addresses those are. For IPv6, a /64 counts as one address. Cloudflare counts in each of its locations separately and not exactly. If counting fails, installs go on.

The public pages show an org once it has a version that can be installed: its packages, its contact, and whether its name was proved, as far as its privacy allows ("Contact and privacy" above). Before that it looks like a name that does not exist. Members, changes, publishers and the proofs themselves are shown only to members.

"Files" next to a version shows what is inside it, without signing in. It covers packages of up to 1 MB, or 5 MB unpacked, and shows UTF-8 files of up to 256 kB as plain text. Invisible characters and those that turn the direction of text are written out, such as `U+202E`. A withdrawn version shows nothing. The registry Worker reads the archive (`registry-proxy/src/package-files.js`).

Repository and mirror addresses must be `https` with a public host name, or `git@github.com:owner/repo`.

Every version carries `checks`. `checks.repository` is `proven` when the repository names the org, `unchecked_host` for a host we cannot ask, `operator`, or `none` for a version from before these checks. Tags, commits and signatures are the publisher's word and say `unchecked`; the registry stores them without comparing them to anything. Only when we fetched the code by its tag do the tag and the commit say `checked`.

A token may do only what was ticked when it was made (`shared/token-scopes.js`), and never more than its person's role in the org allows at that moment. Installing and searching at the registry take no token.

| Permission | Allows | Route |
| --- | --- | --- |
| `packages:create` | the first version of a new package | `PUT /v1/packages/<org>/<name>/versions/<version>` |
| `packages:publish` | more versions of a package | the same |
| `packages:modify` | withdrawing and restoring a version | `POST .../versions/<version>/yank` |
| `packages:admin` | moving a package to another name, and back | `POST` and `DELETE /v1/packages/<org>/<name>/move` |
| `orgs:create` | claiming an org | `POST /v1/orgs` |
| `orgs:modify` | listing everybody, inviting and removing members | `GET /v1/orgs/<org>/members`, `DELETE .../members/<username>`, `POST .../invites`, `DELETE .../invites/<id>` |
| `orgs:admin` | the same for admins and owners too, and changing roles | also `PUT /v1/orgs/<org>/members/<username>` |
| `mcp:read` | the MCP server, to search and read | `https://mcp.zpkg.net/mcp` |
| `mcp:write` | the MCP server, also for the changes that the other permissions allow | the same |

Making a token with `packages:admin`, `orgs:modify` or `orgs:admin` takes a sign-in from the last 10 minutes, as the same changes do on the website. Handing an org on, changing signing keys, and agreeing to a move from somebody else's org have no permission: they always take a person on the website.

Tokens from before have `upload` (now `packages:create` and `packages:publish`), `yank` (`packages:modify`), `claim` (`orgs:create`) or `read` (`mcp:read`). They keep working, and a program may still ask for these names.

**Signatures.** An org can register the public keys it signs with (`org_keys`, `shared/org-keys.js`). As long as it has an active one, the registry refuses every upload without a good signature of an active key (`signature_required`, `invalid_signature`, 422), whatever the token, and also an upload from the website. So a stolen token is not enough. That is also why no token can change keys: an owner does it at `app.zpkg.net/keys?org=…`, at most 10 minutes after signing in with the second factor.

- A retired key signs nothing new, and its older versions stay good. A revoked one was stolen: `zed` takes no version signed with it into a project any more. Neither can be undone, and no key is ever deleted.
- When an org changes hands, its active keys are retired.
- `GET /v1/orgs/{org}/keys` and `signing_keys` of a package show all keys. `zed` checks each version with them and keeps the key in the lockfile. Without the database a package answers 503, because `zed` could not tell that a signature is missing. Locked versions still install.
- `enrolled_at` is rounded up, and the keys are read after `received_at` is set. So a version without a signature is always older than the first key, and `zed` refuses a newer one.
- `shared/signed-versions-v1.json` has samples of the signed bytes. zed-cli has the same file.

**Circular dependencies.** Packages that depend on each other compile and install, with a warning, but nobody can publish them: with exact versions, no one of them can be released or checked alone. `shared/circular.js` follows everything a new version depends on, through the versions an installer would take now. It refuses when it finds any circle, also one that the new version only leads to, and names up to ten of them. `zed publish` does the same before it uploads, and also looks at packages in local folders. What the registry cannot see:

- The first package of a circle passes, because the others do not exist yet. The one that closes the circle is refused, so no circle can be complete.
- Withdrawing a version always works, and can make a range take an older one that closes a circle. Restoring a version is checked like publishing it.
- Two uploads at the same moment can close a circle together. The next version of anything that leads to it is refused.
- Packages that are not in our bucket, such as those found on GitHub only, are not followed.

A version keeps its `dependencies` in its document in R2. They come from the archive, and not from what the client says about it. A version from before this check has none in its document, so its archive is read then. A version that leads to more than 400 dependencies is refused, because it cannot be checked.

## Security scan

The registry scans every new version while it is published (`shared/package-scan.js`). The rules are fixed patterns: nothing is run and no model is asked, so a package cannot talk its way out. They look at the first 2 MB of each file, and at 48 MB in all; if that leaves something out, the result says so.

| Level | What |
|---|---|
| high | a live token; a program that is named like a picture or a text; the address of a mining pool; an npm install script that downloads something; code that names both stored credentials and a place where stolen data is often sent |
| medium | a private key, or a file that usually holds secrets; invisible or direction-changing characters; code that is unpacked and run, or downloaded and run; stored credentials or such a place alone |
| low | any other npm install script; a compiled program |

**Only a live token stops a publish** (`secret_in_package`, 422), because a version can never be changed and everybody could read it. It has to fit the exact form of a token of GitHub, npm, zpkg, GitLab, PyPI, Anthropic, OpenAI, Stripe, Slack or AWS, for GitHub and npm with its checksum. Everything else can have a good reason, so it is only shown: on the package's page and by the MCP server. Nothing is withdrawn by itself.

`version_scans` keeps the findings: the rule, the file and the line, and never the secret. Where a secret is, only members of the org can see; others see only that there is one.

`scanner` scans every five minutes what has no scan by the current rules, 20 versions at a time and the newest first: versions from before there were scans, and those whose scan could not be saved. After a change of the rules, raise `SCAN_RULES`, and it scans everything again.

To see what needs a look: `SELECT org, name, version, findings FROM version_scans WHERE level = 'high'`.

## Search by meaning

The website, `/v1/search` at the registry and the MCP server find packages and orgs by what they do. Only `mcp` has the model and the index. The other two ask it through the entry point `finder`, which has no address. They get names back and look each up in D1, so a withdrawn version never appears. All of them together may ask 600 times a minute (`PUBLIC_LIMIT`). Above that, after 2.5 seconds, or when `mcp` is down, they show what matches the text.

On the website the results follow what people type (`accounts/src/live-search.js`), and the meaning counts from three letters on. The script asks twice, with `by=text` for what matches the text, which is there in a moment, and then for everything. A search shows its best 100: a package with exactly this name, then names with the text in them, then descriptions, then what is similar. Both lists go on when people scroll, 50 at a time, and a search ends after those 100. Without the script, the form and a "More" link do the same.

- **Packages:** `/packages` on the website and `/v1/search` list first what matches the text, in the order as before, and then what is near in meaning. In `/v1/search` those are only on the first page, and only as many as `limit` leaves room for.
- **Orgs:** an org has no description of its own, so it is as near as its nearest package (`findOrgs` in `shared/catalogue-search.js`). There are no vectors of orgs. The website and the MCP server say which packages were the reason.

`LEAST_SCORE` in `mcp/src/search.js` decides what is near enough. It was measured with the real model; measure it again with another one.

## Search for AI tools

`mcp` serves `https://mcp.zpkg.net/mcp` with seven tools that only read: `search_packages`, `search_organizations`, `get_organization`, `get_package`, `check_package_security`, `read_package_files` and `my_packages`. It takes a token with `mcp:read` or `mcp:write`, and no other.

With `mcp:write` there are more (`mcp/src/changes.js`), each only if the token has the permission for it: `set_version_withdrawn`, `move_package`, `claim_organization`, `list_members`, `invite_member`, `remove_member` and `change_member_role`. They send the person's own token to the registry's public routes, so the rules are in one place. An agent also reads what strangers write, so its instructions say to change something only when the user asks, and the tools are marked as making changes, so that clients can ask first. Neither is a guarantee. The permissions of the token are the real limit.

**Agents that run on their own** use a token too. A passkey always needs a person, so a person allows the token once, for up to 365 days, and the agent keeps it. `POST /cli/start` ("A program" above) does that without copying anything: the agent shows a code, and the person confirms with a passkey on any device.

 Descriptions and files come from strangers and go to a model, so characters that people cannot see are taken out of descriptions, and written out as `<U+202E>` in files. One account may send 60 requests a minute, with all its tokens together (`ACCOUNT_LIMIT`).

A search joins two lists: the text search of the registry, and the packages nearest in meaning in the Vectorize index `zpkg-packages`. A package's vector comes from its name, its description and the start of its README. What the index finds is looked up in D1 before it is shown, so a withdrawn version never appears. When the model or the index is down, the text search answers alone and says so.

Publishing knows nothing of the index. Every five minutes the Worker looks for packages whose newest version is not in `package_vectors`, 20 at a time. What fails waits five minutes, then twice as long each time, up to a day.

Another model in `mcp/src/embed.js` indexes everything again. Vectors of two models cannot be compared, so make a new index for it and change `index_name` too. To rebuild the index, empty `package_vectors`.

Set it up once, before the first deploy of `mcp`, which fails otherwise:

1. `npx wrangler vectorize create zpkg-packages --dimensions=768 --metric=cosine`
2. Check that the deploy token may bind Vectorize and Workers AI, and may create the hostname `mcp.zpkg.net`.

## Versions from before accounts

The operator token published these without a repository check. They have no `receivedAt` in their R2 metadata, and `repo_check` is `none` if they are recorded. List every stored version with an R2 key that can only read:

```sh
aws s3 ls s3://zed-pkg-artifacts/metadata/ --recursive --endpoint-url https://<account id>.r2.cloudflarestorage.com
```

## Logos of orgs and packages

Owners upload a square PNG, JPEG or WebP on the page of their org or package (`accounts/src/icon-pages.js`). `shared/icon-image.js` checks it without decoding and keeps only the parts that make up the picture. It is stored in `icons` under its SHA-256 and served at `/icons/<sha256>`, which browsers keep for a day. The search and all lists show it.

Without an upload, `accounts/src/logos.js` decides:

- **An org** has the mark of zed. If an operator gave it a name from `reserved_orgs`, it has that company's logo from `accounts/public/brands/`. Those files come from `scripts/brand-logos.mjs`; look at each new one before you commit it. The logos are trademarks of their owners, so no other org may show them.
- **A package** shows where its source and its mirrors are: GitHub, GitLab, Bitbucket, Codeberg, Gitea, SourceHut, SourceForge, Hugging Face, another Git host, or any set of these in one picture. `packages.hosts` holds the set, written with each version. It is NULL for packages from before, and then `repo_url` says it.

To take a picture down everywhere, clear it and then delete it:

```sql
UPDATE orgs SET icon = NULL WHERE icon = '<sha256>';
UPDATE packages SET icon = NULL WHERE icon = '<sha256>';
DELETE FROM icons WHERE sha256 = '<sha256>';
```

## Backups

`registry-backup` copies the database to the bucket `zpkg-registry-backups` every day at 07:17 UTC and keeps 90 days. A copy has every table except `sessions`, `account_proofs`, `org_invites`, `uploads`, `package_vectors`, `version_scans` and `reserved_orgs`, which the migrations fill. A failed run shows as an error on the Worker's Cron Events page, and old copies are removed only after a new one is stored.

The same run copies the version documents, `metadata/` in `zed-pkg-artifacts`, to `documents/<key>/<etag>` and never removes or replaces a copy. Signatures, mirrors and dependencies are nowhere else. To restore one, copy the newest copy that is right back to `<key>` with a client that keeps the custom metadata, such as `CopyObject` of the S3 API.

To restore, create a new database, apply the migrations, and then:

```sh
npx wrangler r2 object get zpkg-registry-backups/<key> --remote --file backup.jsonl.gz
node scripts/restore-registry-backup.mjs backup.jsonl.gz > restore.sql
npx wrangler d1 execute <new database> --remote --file restore.sql
```

The restore marks every token revoked, because a token revoked after the backup would otherwise work again. People create new ones.

Before you point the `wrangler.toml` files at the new database id, repeat what happened after the backup was taken. The old database's `audit_log` lists token, org and publishing changes; disabled accounts are only in its `users.disabled_at`:

- disable the accounts that were disabled since (`UPDATE users SET disabled_at = ... WHERE id = ...`);
- copy `authenticators`, `recovery_codes` and `passkeys` from the old database, or a replaced app, used recovery codes and removed passkeys work again;
- set `org_keys.state` again for signing keys that were revoked since, or `zed` trusts whoever has them;
- add the orgs that were claimed since, with their owners, before anyone can sign in. Otherwise somebody else can claim one that has no packages yet;
- add members who joined an org since, and take out those who were removed;
- record versions that were published, and yank versions that were yanked. R2 has both.
- set `removed_at` again on versions that were taken down, or the copy job publishes them once more. The old database's `versions.removed_at` lists them.

If the old database cannot be read, check the accounts by hand before anyone can sign in.

D1 Time Travel (`npx wrangler d1 time-travel`) is quicker for a mistake in the last few days, but it brings back revoked tokens and disabled accounts in the same way. Right after it, run `UPDATE tokens SET revoked_at = unixepoch() WHERE revoked_at IS NULL`, `DELETE FROM sessions`, and the list above.

## Package files on GitHub

`scripts/copy-to-github-releases.mjs` copies every published file to the releases of the public repository `zpkg-files/package-files`, at an address that follows from its SHA-256:

```text
https://github.com/zpkg-files/package-files/releases/download/files-<first 3 hex>/<sha256>.tar.gz
```

A release holds 1000 files. A file that no longer fits goes to a release of its own, `file-<sha256>`, under the same file name.

With a lockfile, a client can install from there when zpkg.net, the Workers and R2 are all down. The copies hold no list of versions, so choosing a new version still needs the registry.

It runs every hour in that repository, with the repository's own token, so the registry holds no GitHub credential. The workflow to put there is `docs/package-files-workflow.yml`. GitHub turns off the schedule of a repository without commits for 60 days; it sends an email first.

The text of the release `copy-state` says how far it got and which files wait for another try. After a restore of the database, start the workflow by hand with `from_start`, because the numbers it counts by may have changed.

A yanked version keeps its copy. To take a file down:

1. Yank the version, and run `UPDATE versions SET removed_at = unixepoch() WHERE org = ... AND name = ... AND version = ...`. Keep the row, because the copy job counts by it.
2. Delete `<sha256>.tar.gz` or `.zip` from R2 and from the release. Keep the version's JSON document in R2, so nobody can publish other bytes under the same version.

## Going back to the API server

Import every version in R2 into the API server first. Its 404 is final, so a package it does not know disappears. Then set `REGISTRY_BACKEND` to `"origin"` and deploy.
