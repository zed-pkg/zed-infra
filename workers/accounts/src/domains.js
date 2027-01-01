/**
 * Showing that a domain is yours, by a TXT record that only its holder can make
 * or by a code that we mail to its administrator (shared/domain-codes.js).
 *
 * The record names a code that belongs to one person and one domain. So nobody
 * else can use a record that they see in the public DNS, and the code need not
 * be secret or kept.
 */

import { MAILBOXES, newDomainCode, useDomainCode } from "../../shared/domain-codes.js";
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

/** The page for a domain. Mail is offered once there is an address to send it from. */
const show = async ({ env, user }, parsed, notice) =>
  domainPage(user, parsed, await recordFor(user.id, parsed.domain), { notice, mailboxes: env.DOMAIN_MAIL_FROM ? MAILBOXES : [] });

export async function showRecord(context) {
  const parsed = parseDomain(context.url.searchParams.get("domain"));
  return parsed ? show(context, parsed) : notADomain(context.user);
}

/** Runs `handler` with the domain that the form names. */
const forDomain = (handler) => async (context) => {
  const parsed = parseDomain(context.form?.get("domain"));
  return parsed ? handler(context, parsed) : notADomain(context.user);
};

export const checkRecord = forDomain(async (context, parsed) => {
  const { env, user } = context;
  const published = await isPublished(await recordFor(user.id, parsed.domain));
  if (published) {
    await saveDomainProof(env.DB, user.id, parsed);
    return redirect("/orgs");
  }
  return show(context, parsed, published === null ? "The DNS did not answer. Try again shortly." : "The record is not there yet. A new one can take some minutes, sometimes an hour.");
});

/** Mail a code to one of the mailboxes that belong to whoever runs the domain. */
export const sendCode = forDomain(async (context, parsed) => {
  const { env, form, user } = context;
  const mailbox = form.get("mailbox");
  if (!env.DOMAIN_MAIL_FROM || !MAILBOXES.includes(mailbox)) return show(context, parsed, "Choose one of the addresses below.");
  const code = await newDomainCode(env.DB, user.id, parsed.domain);
  if (!code) return show(context, parsed, "Enough messages were sent today. Use the TXT record, or try again tomorrow.");
  const to = `${mailbox}@${parsed.domain}`;
  try {
    await env.EMAIL.send({ to, from: { email: env.DOMAIN_MAIL_FROM, name: "zpkg" }, subject: `Code for ${parsed.domain} on zpkg`, text: message(env, parsed.domain, code) });
  } catch (error) {
    console.error("domain mail failed", error.code ?? error);
    return show(context, parsed, `We could not send a message to ${to}. Try another address, or use the TXT record.`);
  }
  return show(context, parsed, `We sent a code to ${to}. It can take some minutes. Enter it below.`);
});

/** It names nobody, because people choose their own names, and those could say anything. */
const message = (env, domain, code) => `Somebody who signed in at ${env.PUBLIC_URL} wants to show that ${domain} is theirs.

If that is you or a colleague, this is the code:

${code}

It works for one day, only for ${domain}, and only in the account that asked for it. To enter it, sign in and open:
${env.PUBLIC_URL}/domains?domain=${domain}

If you do not know about this, do nothing and do not pass the code on. Nothing happens without it.
`;

export const checkCode = forDomain(async (context, parsed) =>
  (await useDomainCode(context.env.DB, context.user.id, parsed, context.form.get("code")))
    ? redirect("/orgs")
    : show(context, parsed, "This code does not work. It may be mistyped, older than a day, for another domain, or asked for from another account."));
