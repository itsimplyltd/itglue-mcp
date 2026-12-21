/**
 * Makes a create tool's preview_token single-use.
 *
 * The token is an HMAC over the arguments with a 10 minute expiry, so on its own
 * it can be presented any number of times inside that window. Pressing Confirm
 * twice on the same preview card (for example after the card is re-rendered) then
 * creates the same record twice. Each token is now recorded when a create is
 * attempted with it and refused if presented again before it would have expired.
 *
 * The record is in-process memory: it covers one server process, which is the
 * deployment shape this server runs in. A restart forgets it; the HMAC expiry
 * still bounds a replay to the token's lifetime.
 */
const used = new Map<string, number>(); // token -> unix seconds after which it has expired anyway

function prune(nowSeconds: number): void {
  for (const [t, until] of used) if (until < nowSeconds) used.delete(t);
}

/**
 * Records `token` as used. Returns a refusal message if it was already used,
 * otherwise null. Call it after the token's signature and expiry have been
 * checked and immediately before the write, so a double click cannot slip a
 * second write in between.
 */
export function consumePreviewToken(token: string, nowSeconds: number, ttlSeconds: number, action = "create a record"): string | null {
  prune(nowSeconds);
  if (used.has(token)) {
    return `this preview_token has already been used to ${action}; run the preview again. Nothing was written`;
  }
  used.set(token, nowSeconds + ttlSeconds + 60);
  return null;
}

/** Test hook. */
export function resetUsedPreviewTokens(): void {
  used.clear();
}
