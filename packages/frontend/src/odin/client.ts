import { OdinConnect, type OdinLang } from "odin-connect";
import { loadInitialLocale } from "../i18n/locale";
import type { Locale } from "../i18n/translate";

/**
 * Odin environments this app supports. Kept as a runtime array so the value
 * from `.env` can be validated; the `satisfies` clause makes the build fail if
 * the SDK's environment union ever changes.
 */
const ODIN_ENVS = [
  "prod",
  "staging",
  "dev",
  "local",
  "legacy",
] as const satisfies readonly OdinConnect["currentEnv"][];
export type OdinEnv = (typeof ODIN_ENVS)[number];

/**
 * Validate `VITE_ODIN_ENV`. A typo here would otherwise reach the SDK
 * unchecked and surface later as `new URL('undefined/...')` inside
 * `connect()`, so fail loudly at module load instead.
 */
export function parseOdinEnv(raw: string | undefined): OdinEnv {
  if (raw === undefined || raw === "") return "dev";
  if ((ODIN_ENVS as readonly string[]).includes(raw)) return raw as OdinEnv;
  throw new Error(
    `VITE_ODIN_ENV="${raw}" is not a valid Odin environment. ` +
      `Expected one of: ${ODIN_ENVS.join(", ")}`,
  );
}

const APP_NAME = import.meta.env.VITE_ODIN_APP_NAME ?? "Red Sail Stakes";
const APP_ENV = parseOdinEnv(import.meta.env.VITE_ODIN_ENV);

/**
 * Popup language per app locale. A `Record` so adding a locale the SDK does
 * not support fails the build instead of silently falling back to English.
 */
export const ODIN_LANGS: Record<Locale, OdinLang> = { en: "en", zh: "zh" };

/**
 * Stored/detected locale for this page load, read once. Seeds both the Odin
 * popup language below and `LocaleProvider`, so the two always agree.
 */
export const initialLocale: Locale = loadInitialLocale();

/**
 * The one `OdinConnect` instance for this page load (odin-connect 2.x).
 *
 * Created at module level, not per render: the constructor immediately
 * restores the stored session and, when the page is coming back from an Odin
 * redirect (wallet in-app browsers), reads and verifies that result. Every
 * part of the app reads the outcome from this instance's state store — see
 * `useOdinState`.
 *
 * `lang` starts from the same stored/detected locale as the UI, so the first
 * popup (or a redirect page) matches before React mounts; `LocaleProvider`
 * keeps it in step with the header toggle. The SDK does not persist it.
 *
 * `mode` is left at the default `"auto"`: popups in normal browsers, a
 * full-page redirect inside wallet in-app browsers (OKX, Xverse, …).
 *
 * `sessionKey: "p256"` keeps the session key as a non-extractable ECDSA
 * P-256 key in IndexedDB (odin-connect 2.2+). Odin must accept P-256 keys in
 * `APP_ENV`, or connect ends `"unverified"`; the SDK falls back to Ed25519
 * only on `legacy` and in browsers without WebCrypto or IndexedDB. With a
 * P-256 session stored, `status` stays `"initializing"` until IndexedDB is
 * read, so read the identity from `state.user`, never right after
 * construction.
 *
 * `sessionCheckIntervalMs` asks odin-api whether the stored session is
 * still alive on page load and tab focus at most once a minute (default:
 * every 5 minutes; the timer is shared by all tabs), so a logout on odin.fun
 * shows up here sooner. Not `0`: every Odin popup hands focus back when it
 * closes, so that would add a request per action. An action Odin rejects
 * with `session_revoked` logs the user out at once anyway. The SDK checks
 * only sessions with an API key: `connectWallet` asks for one
 * (`requires_api: true`). A session stored before that has no key, so it is
 * not checked until the user connects again.
 */
/** Minimum time between two odin-api session checks (load / focus). */
const SESSION_CHECK_INTERVAL_MS = 60_000;

export const odin = new OdinConnect({
  name: APP_NAME,
  env: APP_ENV,
  lang: ODIN_LANGS[initialLocale],
  sessionKey: "p256",
  sessionCheckIntervalMs: SESSION_CHECK_INTERVAL_MS,
});
