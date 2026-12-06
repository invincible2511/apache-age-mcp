/** An error caused by the caller's input; its message is safe to show as-is. */
export class UserError extends Error {
  override name = "UserError";
}

interface PgErrorFields {
  message: string;
  code?: string;
  detail?: string;
  hint?: string;
  position?: string;
}

export function isPgError(error: unknown): error is Error & PgErrorFields {
  return error instanceof Error && typeof (error as PgErrorFields).code === "string" && "severity" in error;
}

/** Turns an error into a message for the MCP client, keeping PostgreSQL's detail and hint. */
export function formatError(error: unknown): string {
  if (error instanceof UserError) return error.message;
  if (isPgError(error)) {
    const lines = [`PostgreSQL error ${error.code}: ${error.message}`];
    if (error.detail) lines.push(`Detail: ${error.detail}`);
    if (error.hint) lines.push(`Hint: ${error.hint}`);
    return lines.join("\n");
  }
  if (error instanceof Error && "syscall" in error) return `Could not connect to PostgreSQL: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}
