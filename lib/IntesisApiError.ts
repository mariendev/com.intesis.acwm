export default class IntesisApiError extends Error {
  public readonly code?: number;
  public readonly statusCode?: number;

  constructor(message: string, code?: number, statusCode?: number) {
    super(message);
    this.name = 'IntesisApiError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
