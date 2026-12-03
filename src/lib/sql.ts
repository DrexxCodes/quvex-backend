/**
 * Builds the SET clause for a partial UPDATE. `columns` maps patch keys to column names and is the whitelist,
 * so request data never becomes SQL text. Keys that are `undefined` in the patch are skipped (null still writes null).
 * Returns null when there is nothing to update.
 */
export function buildSet(
  patch: Record<string, unknown>,
  columns: Record<string, string>,
  firstParam = 1,
): { sql: string; values: unknown[] } | null {
  const parts: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    const value = patch[key];
    if (value === undefined) continue;
    values.push(value);
    parts.push(`${column} = $${firstParam + values.length - 1}`);
  }
  return parts.length ? { sql: parts.join(', '), values } : null;
}

/** Escapes % _ and \ so user text is matched literally inside LIKE ... ESCAPE '\'. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Postgres error code helpers. */
export const isUniqueViolation = (err: unknown) => (err as { code?: string }).code === '23505';
export const isForeignKeyViolation = (err: unknown) => (err as { code?: string }).code === '23503';
