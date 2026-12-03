export class UnencodableValueError extends TypeError {}

export function encode(value: unknown, scope: string): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new UnencodableValueError(
      `Cannot encode SQLite ${scope} as JSON: ${String(error)}`,
    );
  }
  if (json === undefined)
    throw new UnencodableValueError(`Cannot encode SQLite ${scope} as JSON`);
  return json;
}
