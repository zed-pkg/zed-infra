import { checkCode } from "../../shared/second-factor.js";
import { codeProblem } from "./second-factor-pages.js";

/**
 * Null when `typed` is the present code of the person's authenticator app, or
 * `{ reason, status }`. A recovery code does not do: it is for signing in
 * without the phone, and this is for changes that take the app itself.
 */
export async function appCodeProblem(env, user, typed) {
  const code = String(typed ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return { reason: "Enter the six digits that your authenticator app shows now.", status: 400 };
  const result = await checkCode(env.DB, env.TOTP_KEY, user.id, code);
  return result.error ? { reason: codeProblem(result), status: result.error === "wait" ? 429 : 400 } : null;
}

/** For a form that takes this code. */
export const APP_CODE_FIELD = `<label>Code from your authenticator app <input class="code" name="code" required inputmode="numeric"
  autocomplete="one-time-code" pattern="[0-9]{3} ?[0-9]{3}" maxlength="7" title="Six digits"></label>`;
