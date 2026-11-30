export class WorkerUnavailable extends Error {
  constructor(
    message: string,
    readonly retryAt = 0,
  ) {
    super(message);
  }
}

export class WorkerOperationError extends Error {}
