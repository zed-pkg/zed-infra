/**
 * Showing that a domain is yours, by a TXT record that only its holder can make.
 *
 * The record names a code that belongs to one person and one domain. So nobody
 * else can use a record that they see in the public DNS, and the code need not
 * be secret or kept.
 */

import { isLevel } from "../../shared/package-segment.js";
import { saveDomainProof, sha256Text } from "../../shared/registry-db.js";
import { TOP_LEVEL_DOMAINS } from "../../shared/top-level-domains.js";
import { askJson } from "./ask.js";
import { domainPage, problem, redirect } from "./pages.js";

const TXT = 16;
/**
 * Endings of two parts under which anybody can register. All other names with
 * three parts are somebody's subdomain: whoever has foo.github.io does not own
 * the name foo.
 */
const LONG_ENDINGS = new Set(
  `co.uk org.uk me.uk ltd.uk com.au net.au org.au co.nz net.nz org.nz co.za org.za co.jp or.jp ne.jp co.kr or.kr
   com.br net.br org.br com.ar com.mx com.co com.pe com.tr org.tr com.cn net.cn org.cn com.hk com.tw org.tw com.sg
   com.my co.id or.id co.in net.in org.in co.il org.il co.th com.ph com.vn com.ua com.pl com.pt com.gr`.trim().split(/\s+/),
);

/** `{ domain, name }` for a registered domain such as foo.org, otherwise null. People may paste an address. */
export function parseDomain(text) {
  const domain = String(text ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[./]$/, "");
  const [name, ...rest] = domain.split(".");
  const ending = rest.join(".");
  const known = rest.length === 1 ? TOP_LEVEL_DOMAINS.has(ending) || /^xn--[a-z0-9-]+$/.test(ending) : LONG_ENDINGS.has(ending);
  // A label of a domain has no `_`, and neither has the key of an org name.
  return known && isLevel(name) && /^[a-z0-9-]*[a-z0-9]$/.test(name) ? { domain, name } : null;
}

export async function recordFor(userId, domain) {
  return { host: `_zpkg.${domain}`, text: `zpkg-verify=${(await sha256Text(`zpkg-domain:${userId}:${domain}`)).slice(0, 40)}` };
}

/** Whether the DNS has this record now, or null when it did not answer. */
async function isPublished({ host, text }) {
  const answer = await askJson(`https://cloudflare-dns.com/dns-query?name=${host}&type=TXT`, {
    headers: { accept: "application/dns-json" },
  });
  // 3 means that the name does not exist.
  if (answer?.Status !== 0 && answer?.Status !== 3) return null;
  // By name, so that an alias to somebody else's domain does not count.
  return (answer.Answer ?? []).some(
    ({ name, type, data }) => type === TXT && name.toLowerCase().replace(/\.$/, "") === host && textOf(data) === text,
  );
}

/** A long record comes as several quoted parts. */
const textOf = (data) => [...String(data).matchAll(/"([^"]*)"/g)].map(([, part]) => part).join("");

const notADomain = (user) =>
  problem("That is not a domain we can check", "Write the domain as you registered it, such as foobar.org, without a subdomain.", "/orgs", user);

export async function showRecord({ url, user }) {
  const parsed = parseDomain(url.searchParams.get("domain"));
  return parsed ? domainPage(user, parsed, await recordFor(user.id, parsed.domain)) : notADomain(user);
}

export async function checkRecord({ env, form, user }) {
  const parsed = parseDomain(form?.get("domain"));
  if (!parsed) return notADomain(user);
  const record = await recordFor(user.id, parsed.domain);
  const published = await isPublished(record);
  if (published) {
    await saveDomainProof(env.DB, user.id, parsed);
    return redirect("/orgs");
  }
  const reason = published === null ? "The DNS did not answer. Try again shortly." : "The record is not there yet. A new one can take some minutes, sometimes an hour.";
  return domainPage(user, parsed, record, reason);
}
