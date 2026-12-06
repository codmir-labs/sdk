// Kept apart from `types.ts`: that module builds the zod schemas when it loads, and the API client only needs this class.
// Import nothing here, or a bundle that uses the client carries what it imports.
export class CodmirApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public statusCode?: number,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "CodmirApiError";
  }
}
