/**
 * Looks through a package for what people should know before they use it:
 * secrets that were left in, code that hides what it does, and programs that
 * cannot be read.
 *
 * Every rule is a fixed pattern. Nothing is run, and no model is asked, so the
 * same bytes always give the same answer, and nothing that a package says about
 * itself can change it. A package without findings is not proven to be safe.
 *
 * A finding says where something is and never what it is. For a secret, even
 * the place is only for the members of the org (`publicFindings`).
 */

import { crc32 } from "node:zlib";

import { MAX_LOOK_BYTES, readManifest } from "./artifact-manifest.js";
import { packageName } from "./package-segment.js";

/** Another number scans every version again. Raise it with every change of the rules. */
export const SCAN_RULES = 1;
export const LEVELS = ["none", "low", "medium", "high"];

const MAX_FINDINGS = 50;
const MAX_PER_RULE = 10;
const MAX_TEXT_BYTES = 48 * 1024 * 1024;
const MAX_PATH = 300;

/** `secret`: only members see where. `refuse`: a new version with it is not published. */
export const RULES = {
  "live-token": { level: "high", secret: true, refuse: true, text: "a token that gives access to an account" },
  "private-key": { level: "medium", secret: true, text: "a private key" },
  "secret-file": { level: "medium", secret: true, text: "a file that usually holds secrets" },
  "disguised-program": { level: "high", text: "a program with the name of another kind of file" },
  "crypto-miner": { level: "high", text: "the address of a mining pool" },
  "install-download": { level: "high", text: "a script that downloads and runs something during installation" },
  "secrets-sent-out": { level: "high", text: "code that reads stored credentials and names a place where stolen data is often sent" },
  "hidden-text": { level: "medium", text: "invisible characters that can make code or text look different from what it is" },
  "hidden-code": { level: "medium", text: "code that is unpacked from data and then run" },
  "download-and-run": { level: "medium", text: "code that downloads something and runs it at once" },
  "reads-credentials": { level: "medium", text: "code that names files where credentials are stored" },
  "drop-address": { level: "medium", text: "the address of a service where stolen data is often sent" },
  "install-script": { level: "low", text: "a script that runs during installation" },
  program: { level: "low", text: "a compiled program, which cannot be read as code" },
};

// --- Secrets -----------------------------------------------------------------

/** Patterns that only a real token fits. Everything less certain must not stop a publish. */
const TOKENS = [
  // The last six characters are a checksum, so a made-up example does not count.
  { pattern: /\b(?:gh[pousr]|npm)_([A-Za-z0-9]{36})\b/g, isReal: ([, body]) => base62(crc32(body.slice(0, 30))) === body.slice(30) },
  { pattern: /\bgithub_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}\b/g },
  { pattern: /\bzpkg_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20}(?![A-Za-z0-9_-])/g },
  { pattern: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g },
  { pattern: /\bsk-ant-(?:api|admin|oat)\d{2}-[A-Za-z0-9_-]{80,}/g },
  // It looks for the middle first. From the start, a text full of `sk-` takes very long.
  { pattern: /(?<=\b(sk-[A-Za-z0-9_-]{20,120}))T3BlbkFJ[A-Za-z0-9_-]{20,}/g, isReal: ([rest]) => !isPlaceholder(rest) },
  { pattern: /\b[rs]k_live_[A-Za-z0-9]{24,}\b/g },
  { pattern: /\bxox[bpars]-\d{9,}-\d{9,}-[A-Za-z0-9-]{20,}/g },
  { pattern: /\baws_?secret_?access_?key["']?\s{0,4}[=:]\s{0,4}["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi },
];
/** `xxxx…` and the like, and the examples that AWS has in its documentation. */
const isPlaceholder = (text) => /EXAMPLE|(.)\1{7}|0123456789|abcdefghij/i.test(text);
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]{1,12} ){0,2}PRIVATE KEY(?: BLOCK)?-----\s{0,4}(?:[A-Za-z0-9+/=:,-]|\\n|\s){64}/g;
const SECRET_FILE = /(?:^|\/)(?:\.env(?:\.(?:local|production|prod|staging))?|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|service-account[^/]*\.json)$/i;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function base62(number) {
  let text = "";
  for (let rest = number; rest > 0; rest = Math.floor(rest / 62)) text = BASE62[rest % 62] + text;
  return text.padStart(6, "0");
}

// --- Code --------------------------------------------------------------------

/** Text that changes its own direction, and letters that only a machine sees. */
const HIDDEN_TEXT = /[\u202a-\u202e\u2066-\u2069]|\u{1f3f4}?[\u{e0020}-\u{e007f}]+/gu;
/** Flags such as Scotland's are a black flag and up to six of those letters. */
const isFlag = (text) => text.startsWith("\u{1f3f4}") && [...text].length <= 7;
const HIDDEN_CODE = [
  /\b(?:eval|Function|execScript)\s{0,4}\(\s{0,4}(?:atob|unescape|Buffer\.from)\s{0,4}\(/g,
  /\b(?:exec|eval)\s{0,4}\(\s{0,4}(?:compile\s{0,4}\(\s{0,4})?(?:__import__\(["'](?:base64|zlib|marshal|codecs)["']\)|base64|zlib|marshal|codecs)\s{0,4}\.\s{0,4}\w{1,20}/g,
  /\bbase64\s{1,4}(?:-d|-D|--decode)\b[^\n|]{0,80}\|\s{0,4}(?:ba|z|da)?sh\b/g,
];
/** What the usual tool for making JavaScript unreadable calls its variables. */
const OBFUSCATED_NAME = /\b_0x[0-9a-f]{4,6}\b/g;
const OBFUSCATED_NAMES = 50;
const DOWNLOAD_AND_RUN = [
  /\b(?:curl|wget)\s[^\n|;]{0,200}\|\s{0,4}(?:sudo\s{1,4})?(?:ba|z|da)?sh\b/g,
  /\b(?:ba|z|da)?sh\s{1,4}(?:-c\s{1,4})?["']?(?:<\(|\$\()\s{0,4}(?:curl|wget)\b/g,
  /\b(?:iex|invoke-expression)\b[^\n]{0,80}\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b/gi,
  /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b[^\n|]{0,200}\|\s{0,4}(?:iex|invoke-expression)\b/gi,
];
const READS_CREDENTIALS =
  /\.ssh[/\\]{1,2}id_(?:rsa|dsa|ecdsa|ed25519)\b|\.aws[/\\]{1,2}credentials\b|\.config[/\\]{1,2}gh[/\\]{1,2}hosts\.yml|\.docker[/\\]{1,2}config\.json|\.kube[/\\]{1,2}config\b|\.git-credentials\b|[/\\]Login Data\b|\.ethereum[/\\]{1,2}keystore|\b169\.254\.169\.254\b/g;
const DROP_ADDRESS =
  /\bdiscord(?:app)?\.com\/api\/webhooks\/\d|\bapi\.telegram\.org\/bot|\bwebhook\.site\/|\b(?:[a-z0-9-]{1,63}\.)(?:oast\.(?:fun|pro|live|site|online|me)|interact\.sh|requestbin\.(?:com|net)|burpcollaborator\.net|ngrok(?:-free)?\.(?:io|app))\b/gi;
const MINER = /\bstratum\+(?:tcp|ssl|tls):\/\//g;

/** Instructions for people often show `curl … | sh`, and nobody runs them. */
const DOCUMENT = /\.(?:md|markdown|rst|txt|adoc|html?)$|(?:^|\/)(?:readme|changelog|license|licence|notice|authors)$/i;
const INSTALL_HOOKS = ["preinstall", "install", "postinstall"];
const FETCHES = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|bitsadmin|certutil)\b|\bhttps?:\/\//i;

// --- Programs ----------------------------------------------------------------

const PROGRAMS = [
  [0x7f, 0x45, 0x4c, 0x46], // Linux
  [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], // macOS
];
/** What nobody expects to be a program. */
const HARMLESS_NAME = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|pdf|txt|md|json|ya?ml|toml|csv|xml|html?|css|woff2?|ttf|otf|mp[34]|wav|[cm]?[jt]sx?|py|rb|rs|go|java|atto)$/i;

function isProgram(data) {
  if (PROGRAMS.some((start) => start.every((byte, at) => data[at] === byte))) return true;
  // Windows: "MZ" alone could begin a text, so look where it says "PE" is.
  if (data[0] !== 0x4d || data[1] !== 0x5a || data.byteLength < 64) return false;
  const at = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(60, true);
  return at + 4 <= data.byteLength && data[at] === 0x50 && data[at + 1] === 0x45 && data[at + 2] === 0 && data[at + 3] === 0;
}

// --- Looking -----------------------------------------------------------------

/** What is in one file, as `{ rule, line? }`. */
export function scanFile(path, data) {
  const found = [];
  const add = (rule, line) => found.push({ rule, ...(line !== undefined && { line }) });
  if (isProgram(data)) {
    add(HARMLESS_NAME.test(path) ? "disguised-program" : "program");
    return found;
  }
  if (SECRET_FILE.test(path) && data.byteLength > 0) add("secret-file");
  // Text has no zero bytes; a picture or a font nearly always has one early.
  if (data.subarray(0, 8192).includes(0)) return found;
  const text = new TextDecoder("utf-8").decode(data);
  const all = (rule, pattern, accept = () => true) => {
    // A file made of nothing else must not keep us busy.
    let left = MAX_PER_RULE;
    for (const match of text.matchAll(pattern)) {
      if (!accept(match)) continue;
      add(rule, lineAt(text, match.index));
      left -= 1;
      if (left === 0) return;
    }
  };

  for (const { pattern, isReal = () => true } of TOKENS) all("live-token", pattern, (match) => !isPlaceholder(match[1] ?? match[0]) && isReal(match));
  all("private-key", PRIVATE_KEY, ([key]) => !isPlaceholder(key.replace(/-----[^-]+-----/, "")));
  all("hidden-text", HIDDEN_TEXT, ([hidden]) => !isFlag(hidden));
  if (DOCUMENT.test(path)) return found;

  for (const pattern of HIDDEN_CODE) all("hidden-code", pattern);
  const names = text.matchAll(OBFUSCATED_NAME).take(OBFUSCATED_NAMES).toArray();
  if (names.length === OBFUSCATED_NAMES) add("hidden-code", lineAt(text, names[0].index));
  for (const pattern of DOWNLOAD_AND_RUN) all("download-and-run", pattern);
  all("crypto-miner", MINER);
  const before = found.length;
  all("reads-credentials", READS_CREDENTIALS);
  const reads = found[before];
  const beforeDrop = found.length;
  all("drop-address", DROP_ADDRESS);
  if (reads && found.length > beforeDrop) add("secrets-sent-out", reads.line);
  if (/(?:^|\/)package\.json$/.test(path)) found.push(...installScripts(text));
  return found;
}

function installScripts(text) {
  let scripts;
  try {
    scripts = JSON.parse(text)?.scripts;
  } catch {
    return [];
  }
  if (typeof scripts !== "object" || scripts === null) return [];
  return INSTALL_HOOKS.filter((hook) => typeof scripts[hook] === "string").map((hook) => {
    const at = text.search(new RegExp(`"${hook}"\\s*:`));
    const rule = FETCHES.test(scripts[hook]) ? "install-download" : "install-script";
    return { rule, ...(at >= 0 && { line: lineAt(text, at) }) };
  });
}

function lineAt(text, index) {
  let line = 1;
  for (let at = text.indexOf("\n"); at >= 0 && at < index; at = text.indexOf("\n", at + 1)) line += 1;
  return line;
}

/**
 * `{ problem, dependencies, level, findings, complete }`. `problem` says why the archive cannot
 * be published as this package, or is null. `complete` is false when a part was
 * too large to look at or the archive could not be read to its end.
 */
export async function scanArchive(bytes, { org, name, version }) {
  const findings = [];
  const counts = new Map();
  let complete = true;
  let seen = 0;
  const { problem, dependencies = {} } = await readManifest(bytes, packageName(org, name), version, ({ path, size, data }) => {
    if (data === null || size > data.byteLength) complete = false;
    // What could not be unpacked took as much work as the largest that can.
    seen += data?.byteLength ?? MAX_LOOK_BYTES;
    if (seen > MAX_TEXT_BYTES) {
      complete = false;
      return false;
    }
    if (data === null) return true;
    const own = path.replace(/^(?:\.\/)*pkg\//, "").slice(0, MAX_PATH);
    for (const { rule, line } of scanFile(own, data)) {
      const count = (counts.get(rule) ?? 0) + 1;
      counts.set(rule, count);
      if (count <= MAX_PER_RULE) findings.push({ rule, path: own, ...(line && { line }) });
    }
    return true;
  });
  const sorted = findings.sort((a, b) => rank(b) - rank(a)).slice(0, MAX_FINDINGS);
  return { problem, dependencies, level: levelOf(sorted), findings: sorted, complete: complete && problem === null };
}

const rank = ({ rule }) => LEVELS.indexOf(RULES[rule].level);
const levelOf = (findings) => (findings.length === 0 ? "none" : RULES[findings[0].rule].level);

/** Why a new version with these findings is not published, or null. */
export function refusalOf({ findings }) {
  const [first] = findings.filter(({ rule }) => RULES[rule].refuse);
  if (!first) return null;
  const where = first.line ? `${first.path}, line ${first.line}` : first.path;
  return `${where} has ${RULES[first.rule].text}. Everybody could read it, and a version cannot be changed later. `
    + "Revoke it where you got it, take it out of the package, and publish again";
}

/** For everybody: what was found and where, and of secrets only that there are some. */
export function publicFindings(findings) {
  const open = findings.filter(({ rule }) => !RULES[rule].secret);
  const closed = [...new Set(findings.filter(({ rule }) => RULES[rule].secret).map(({ rule }) => rule))];
  return [...closed.map((rule) => ({ rule })), ...open].sort((a, b) => rank(b) - rank(a));
}
