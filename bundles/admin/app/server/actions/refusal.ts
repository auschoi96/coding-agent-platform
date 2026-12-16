export class ActionRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly nextAction: string,
    readonly code?: string
  ) {
    super(message);
  }
}
