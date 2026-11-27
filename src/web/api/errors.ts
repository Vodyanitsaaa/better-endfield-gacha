export type ApiTransport = (
  path: string,
  init: { method?: string; body?: unknown },
) => Promise<unknown>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}
