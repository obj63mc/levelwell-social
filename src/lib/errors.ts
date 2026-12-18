/** A ConvexError's message for the user, or whatever else was thrown. */
export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "data" in e && typeof e.data === "string") return e.data;
  return e instanceof Error ? e.message : String(e);
}
