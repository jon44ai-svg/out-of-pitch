import { version } from "../package.json";

/** Shown in the UI so a stale cached PWA is obvious at a glance (bug #5:
 *  screenshots were taken on a pre-update build with no way to tell).
 *  Derived from package.json — the single source of truth — so the header
 *  can never drift from the shipped version again (it sat at 0.4.2 through
 *  v0.6.1 when this was a hand-edited literal). */
export const APP_VERSION: string = version;
