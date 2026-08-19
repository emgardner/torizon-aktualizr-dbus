import type { ConsentOffer, ConsentState } from "./types.js";

export class AktualizrError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class AktualizrConnectionError extends AktualizrError {}

export class ClosedClientError extends AktualizrError {
  constructor() {
    super("The Aktualizr client is closed");
  }
}

export class UnsupportedAktualizrApiError extends AktualizrError {}

export class InvalidPropertyValueError extends AktualizrError {
  readonly propertyName: string;
  readonly expected: string;
  readonly actual: unknown;

  constructor(propertyName: string, expected: string, actual: unknown) {
    super(`D-Bus property ${propertyName} must be ${expected}`);
    this.propertyName = propertyName;
    this.expected = expected;
    this.actual = actual;
  }
}

export class ConsentPayloadError extends AktualizrError {
  readonly path: string;
  readonly rawValue: string;

  constructor(
    message: string,
    path: string,
    rawValue: string,
    options?: ErrorOptions,
  ) {
    super(`${message} at ${path}`, options);
    this.path = path;
    this.rawValue = rawValue;
  }
}

export class InvalidArgumentError extends AktualizrError {}

export class UnsupportedInstallPolicyError extends InvalidArgumentError {}

export class UnrecognizedConsentOfferError extends InvalidArgumentError {
  constructor() {
    super("The consent offer was not produced by this client");
  }
}

export class ConsentDecisionInProgressError extends AktualizrError {
  constructor() {
    super("A consent decision for this offer is already in progress");
  }
}

export class DbusCallError extends AktualizrError {
  readonly operation: string;
  readonly dbusErrorName: string | undefined;

  constructor(operation: string, cause: unknown, dbusErrorName?: string) {
    super(
      dbusErrorName === undefined
        ? `D-Bus operation ${operation} failed`
        : `D-Bus operation ${operation} failed with ${dbusErrorName}`,
      { cause },
    );
    this.operation = operation;
    this.dbusErrorName = dbusErrorName;
  }
}

export class StaleConsentOfferError extends AktualizrError {
  readonly submittedOffer: ConsentOffer;
  readonly latestState: ConsentState;

  constructor(
    submittedOffer: ConsentOffer,
    latestState: ConsentState,
    options?: ErrorOptions,
  ) {
    super("The consent offer is no longer current", options);
    this.submittedOffer = submittedOffer;
    this.latestState = latestState;
  }
}

export class NoPendingConsentError extends AktualizrError {
  readonly latestState: ConsentState;

  constructor(latestState: ConsentState, options?: ErrorOptions) {
    super("Aktualizr has no pending consent request", options);
    this.latestState = latestState;
  }
}
