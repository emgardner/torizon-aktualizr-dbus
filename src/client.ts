import {
  DBusError,
  Variant,
  systemBus,
  type ClientInterface,
  type MessageBus,
} from "@jellybrick/dbus-next";

import { parseConsentOffer } from "./consent.js";
import { AKTUALIZR_DBUS } from "./constants.js";
import {
  AktualizrConnectionError,
  AktualizrError,
  ClosedClientError,
  ConsentDecisionInProgressError,
  ConsentPayloadError,
  DbusCallError,
  InvalidArgumentError,
  InvalidPropertyValueError,
  NoPendingConsentError,
  StaleConsentOfferError,
  UnrecognizedConsentOfferError,
  UnsupportedAktualizrApiError,
  UnsupportedInstallPolicyError,
} from "./errors.js";
import type {
  AktualizrClientOptions,
  AktualizrErrorListener,
  ConsentAcknowledgement,
  ConsentDecision,
  ConsentOffer,
  ConsentProtocol,
  ConsentState,
  ConsentStateListener,
  ConsentSubscriptionOptions,
  ConsentWatchOptions,
  InstallPolicy,
  WritableInstallPolicy,
} from "./types.js";
import { isValidDbusString } from "./validation.js";

interface AktualizrInterface extends ClientInterface {
  Cancel(): Promise<null>;
  CheckForUpdates(): Promise<null>;
  Consent(granted: boolean, reason: string): Promise<null>;
  Consent(
    granted: boolean,
    reason: string,
    correlationId: string,
  ): Promise<null>;
  OfflineUpdate(rootDirectory: string): Promise<null>;
}

interface PropertiesInterface extends ClientInterface {
  Get<T = unknown>(
    interfaceName: string,
    propertyName: string,
  ): Promise<Variant<T>>;
  Set(
    interfaceName: string,
    propertyName: string,
    value: Variant,
  ): Promise<null>;
}

interface ErrorEmitter {
  on(eventName: "error", listener: (error: unknown) => void): unknown;
  off(eventName: "error", listener: (error: unknown) => void): unknown;
}

function guardTeardownErrors(
  emitter: ErrorEmitter,
  teardown: () => void,
): void {
  const absorbTeardownError = (): void => undefined;
  emitter.on("error", absorbTeardownError);
  try {
    teardown();
  } finally {
    const teardownGuard = setTimeout(() => {
      emitter.off("error", absorbTeardownError);
    }, 1_000);
    teardownGuard.unref();
  }
}

interface PendingNext<T> {
  reject(error: Error): void;
  resolve(result: IteratorResult<T>): void;
}

class LatestValueQueue<T> {
  private buffered: T | undefined;
  private closed = false;
  private failure: Error | undefined;
  private readonly pending: PendingNext<T>[] = [];

  push(value: T): void {
    if (this.closed || this.failure !== undefined) {
      return;
    }

    const pending = this.pending.shift();
    if (pending !== undefined) {
      const { resolve } = pending;
      resolve({ done: false, value });
      return;
    }

    // Consent is live state, so a slow consumer only needs the newest snapshot.
    this.buffered = value;
  }

  close(): void {
    if (this.closed || this.failure !== undefined) {
      return;
    }
    this.closed = true;
    this.buffered = undefined;
    for (const { resolve } of this.pending.splice(0)) {
      resolve({ done: true, value: undefined });
    }
  }

  fail(error: Error): void {
    if (this.closed || this.failure !== undefined) {
      return;
    }
    this.failure = error;
    this.buffered = undefined;
    for (const { reject } of this.pending.splice(0)) {
      reject(error);
    }
  }

  next(): Promise<IteratorResult<T>> {
    if (this.failure !== undefined) {
      return Promise.reject(this.failure);
    }
    if (this.buffered !== undefined) {
      const value = this.buffered;
      this.buffered = undefined;
      return Promise.resolve({ done: false, value });
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.pending.push({ resolve, reject });
    });
  }
}

class ConsentWatcher<T> implements AsyncIterableIterator<T> {
  private finished = false;

  constructor(
    private readonly queue: LatestValueQueue<T>,
    private readonly onFinish: () => void,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this;
  }

  next(): Promise<IteratorResult<T>> {
    return this.queue.next();
  }

  return(): Promise<IteratorResult<T>> {
    this.close();
    return Promise.resolve({ done: true, value: undefined });
  }

  throw(error?: unknown): Promise<IteratorResult<T>> {
    const normalized = asError(error);
    this.fail(normalized);
    return Promise.reject(normalized);
  }

  push(value: T): void {
    this.queue.push(value);
  }

  close(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.queue.close();
    this.onFinish();
  }

  fail(error: Error): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.queue.fail(error);
    this.onFinish();
  }
}

const NONE_STATE: ConsentState = Object.freeze({ kind: "none" });

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function dbusErrorName(error: unknown): string | undefined {
  if (error instanceof DBusError) {
    return error.type;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    typeof error.type === "string"
  ) {
    return error.type;
  }
  return undefined;
}

function assertDbusString(value: unknown, argumentName: string): asserts value is string {
  if (!isValidDbusString(value)) {
    throw new InvalidArgumentError(
      `${argumentName} must be a valid D-Bus string without NUL or unpaired surrogate characters`,
    );
  }
}

function expectVariant<T>(
  value: unknown,
  propertyName: string,
  signature: string,
  validateValue: (candidate: unknown) => candidate is T,
  valueDescription: string,
): T {
  if (
    typeof value !== "object" ||
    value === null ||
    !("signature" in value) ||
    value.signature !== signature ||
    !("value" in value) ||
    !validateValue(value.value)
  ) {
    throw new InvalidPropertyValueError(
      propertyName,
      `a Variant(${signature}) containing ${valueDescription}`,
      value,
    );
  }
  return value.value;
}

function detectConsentProtocol(
  aktualizr: AktualizrInterface,
  allowLegacyConsent: boolean,
): ConsentProtocol {
  const requiredMethods = new Map([
    [AKTUALIZR_DBUS.methods.cancel, ""],
    [AKTUALIZR_DBUS.methods.checkForUpdates, ""],
    [AKTUALIZR_DBUS.methods.offlineUpdate, "s"],
  ]);

  for (const [methodName, expectedSignature] of requiredMethods) {
    const method = aktualizr.$methods.find((candidate) => candidate.name === methodName);
    if (method?.inSignature !== expectedSignature || method.outSignature !== "") {
      throw new UnsupportedAktualizrApiError(
        `Aktualizr method ${methodName} does not have the expected ${expectedSignature || "(no arguments)"} signature`,
      );
    }
  }

  const consent = aktualizr.$methods.find(
    (candidate) => candidate.name === AKTUALIZR_DBUS.methods.consent,
  );
  if (consent?.outSignature !== "") {
    throw new UnsupportedAktualizrApiError(
      "Aktualizr Consent method is missing or has an unexpected return value",
    );
  }
  if (consent.inSignature === "bss") {
    return "correlated-v2";
  }
  if (consent.inSignature === "bs") {
    if (!allowLegacyConsent) {
      throw new UnsupportedAktualizrApiError(
        "Aktualizr exposes legacy Consent(bs), which was disabled by the client options",
      );
    }
    return "legacy-v1";
  }
  throw new UnsupportedAktualizrApiError(
    `Unsupported Aktualizr Consent signature: ${consent.inSignature}`,
  );
}

function validateProperties(aktualizr: AktualizrInterface): void {
  const consentRequired = aktualizr.$properties.find(
    (candidate) => candidate.name === AKTUALIZR_DBUS.properties.consentRequired,
  );
  if (consentRequired?.type !== "s" || consentRequired.access !== "read") {
    throw new UnsupportedAktualizrApiError(
      "Aktualizr ConsentRequired must be a read-only string property",
    );
  }

  const installPolicy = aktualizr.$properties.find(
    (candidate) =>
      candidate.name === AKTUALIZR_DBUS.properties.installUpdatesAutomatically,
  );
  if (installPolicy?.type !== "i" || installPolicy.access !== "readwrite") {
    throw new UnsupportedAktualizrApiError(
      "Aktualizr InstallUpdatesAutomatically must be a read/write int32 property",
    );
  }
}

export class AktualizrClient {
  readonly consentProtocol: ConsentProtocol;

  private readonly aktualizr: AktualizrInterface;
  private readonly bus: MessageBus;
  private readonly busErrors: ErrorEmitter;
  private readonly disconnectOnClose: boolean;
  private readonly properties: PropertiesInterface;
  private readonly stateListeners = new Set<ConsentStateListener>();
  private readonly subscriptionCleanups = new Set<() => void>();
  private readonly errorListeners = new Set<AktualizrErrorListener>();
  private readonly watchers = new Set<ConsentWatcher<ConsentState>>();
  private readonly offerSignals = new WeakMap<ConsentOffer, AbortSignal>();
  private readonly inFlightOfferSignals = new WeakSet<AbortSignal>();
  private readonly lifetimeController = new AbortController();

  private activeOfferController: AbortController | undefined;
  private closed = false;
  private connectionFailure: AktualizrConnectionError | undefined;
  private consentRawValue: string | undefined;
  private consentState: ConsentState = NONE_STATE;
  private lastRefreshOutcome:
    | Readonly<{ error: Error | null; generation: number }>
    | undefined;
  private refreshGeneration = 0;
  private refreshTail: Promise<void> = Promise.resolve();

  private readonly handleBusError = (cause: unknown): void => {
    if (this.closed) {
      return;
    }
    const error = new AktualizrConnectionError("The D-Bus connection failed", {
      cause,
    });
    this.connectionFailure ??= error;
    this.lifetimeController.abort(error);
    this.invalidateActiveOffer(error);
    this.reportError(error);
  };

  private readonly handlePropertiesChanged = (...args: unknown[]): void => {
    if (args[0] !== AKTUALIZR_DBUS.interfaceName || this.closed) {
      return;
    }

    if (this.consentProtocol === "legacy-v1") {
      // Legacy Consent(bs) cannot atomically reject a stale offer. Stop user
      // actions synchronously as soon as a change is observed, before Get runs.
      this.invalidateActiveOffer(
        new Error("A legacy Aktualizr consent property changed"),
      );
    }

    // Always re-read. The changed-values map may omit invalidated properties,
    // and ConsentRequired can be replaced while it is already non-empty.
    void this.enqueueConsentRefresh().catch((error: unknown) => {
      const normalized = asError(error);
      this.invalidateActiveOffer(normalized);
      this.reportError(normalized);
    });
  };

  private constructor(
    bus: MessageBus,
    aktualizr: AktualizrInterface,
    properties: PropertiesInterface,
    consentProtocol: ConsentProtocol,
    disconnectOnClose: boolean,
  ) {
    this.bus = bus;
    this.busErrors = bus as unknown as ErrorEmitter;
    this.aktualizr = aktualizr;
    this.properties = properties;
    this.consentProtocol = consentProtocol;
    this.disconnectOnClose = disconnectOnClose;
    this.busErrors.on("error", this.handleBusError);
  }

  static async connect(
    options: AktualizrClientOptions = {},
  ): Promise<AktualizrClient> {
    if (options.bus === undefined && options.disconnectOnClose === false) {
      throw new InvalidArgumentError(
        "disconnectOnClose cannot be false when the client creates the bus",
      );
    }
    const ownsBus = options.bus === undefined;
    const bus = options.bus ?? systemBus();
    const disconnectOnClose = options.disconnectOnClose ?? ownsBus;
    const busErrors = bus as unknown as ErrorEmitter;
    const earlyErrors: unknown[] = [];
    const captureEarlyError = (error: unknown): void => {
      earlyErrors.push(error);
    };
    busErrors.on("error", captureEarlyError);

    let client: AktualizrClient | undefined;
    try {
      const proxy = await bus.getProxyObject(
        AKTUALIZR_DBUS.serviceName,
        AKTUALIZR_DBUS.objectPath,
      );
      const aktualizr = proxy.getInterface<AktualizrInterface>(
        AKTUALIZR_DBUS.interfaceName,
      );
      const properties = proxy.getInterface<PropertiesInterface>(
        AKTUALIZR_DBUS.propertiesInterfaceName,
      );

      validateProperties(aktualizr);
      const consentProtocol = detectConsentProtocol(
        aktualizr,
        options.allowLegacyConsent ?? true,
      );
      client = new AktualizrClient(
        bus,
        aktualizr,
        properties,
        consentProtocol,
        disconnectOnClose,
      );
      busErrors.off("error", captureEarlyError);

      if (earlyErrors.length > 0) {
        throw new AktualizrConnectionError(
          "The D-Bus connection failed while connecting to Aktualizr",
          { cause: earlyErrors[0] },
        );
      }

      await client.initialize();
      return client;
    } catch (cause) {
      busErrors.off("error", captureEarlyError);
      if (client !== undefined) {
        client.close();
      } else if (disconnectOnClose) {
        try {
          guardTeardownErrors(busErrors, () => bus.disconnect());
        } catch {
          // Preserve the connection/introspection failure as the primary error.
        }
      }

      if (cause instanceof AktualizrError) {
        throw cause;
      }
      throw new AktualizrConnectionError(
        "Could not connect to the Aktualizr D-Bus API",
        { cause },
      );
    }
  }

  get currentConsentState(): ConsentState {
    return this.consentState;
  }

  async getInstallPolicy(): Promise<InstallPolicy> {
    this.assertAvailable();
    const variant = await this.dbusOperation(
      `Get ${AKTUALIZR_DBUS.properties.installUpdatesAutomatically}`,
      () =>
        this.properties.Get(
          AKTUALIZR_DBUS.interfaceName,
          AKTUALIZR_DBUS.properties.installUpdatesAutomatically,
        ),
    );
    const rawValue = expectVariant(
      variant,
      AKTUALIZR_DBUS.properties.installUpdatesAutomatically,
      "i",
      (candidate): candidate is number =>
        typeof candidate === "number" &&
        Number.isInteger(candidate) &&
        candidate >= -2_147_483_648 &&
        candidate <= 2_147_483_647,
      "a signed 32-bit integer",
    );

    if (rawValue === 0) {
      return Object.freeze({ kind: "automatic", dbusValue: 0 });
    }
    if (rawValue === 1) {
      return Object.freeze({ kind: "require-consent", dbusValue: 1 });
    }
    return Object.freeze({ kind: "unknown", dbusValue: rawValue });
  }

  async setInstallPolicy(policy: WritableInstallPolicy): Promise<void> {
    this.assertAvailable();
    let rawValue: 0 | 1;
    if (policy === "automatic") {
      rawValue = 0;
    } else if (policy === "require-consent") {
      rawValue = 1;
    } else {
      throw new UnsupportedInstallPolicyError(
        `Unsupported install policy: ${String(policy)}`,
      );
    }

    await this.dbusOperation(
      `Set ${AKTUALIZR_DBUS.properties.installUpdatesAutomatically}`,
      () =>
        this.properties.Set(
          AKTUALIZR_DBUS.interfaceName,
          AKTUALIZR_DBUS.properties.installUpdatesAutomatically,
          new Variant("i", rawValue),
        ),
    );
  }

  async getConsentState(): Promise<ConsentState> {
    this.assertAvailable();
    return this.refreshConsentSnapshot();
  }

  subscribeToConsent(
    listener: ConsentStateListener,
    options: ConsentSubscriptionOptions = {},
  ): () => void {
    this.assertAvailable();
    if (options.signal?.aborted === true) {
      return () => undefined;
    }

    const registeredListener: ConsentStateListener = (state) => listener(state);
    let subscribed = true;
    const unsubscribe = (): void => {
      if (!subscribed) {
        return;
      }
      subscribed = false;
      this.stateListeners.delete(registeredListener);
      options.signal?.removeEventListener("abort", unsubscribe);
      this.subscriptionCleanups.delete(unsubscribe);
    };

    this.stateListeners.add(registeredListener);
    this.subscriptionCleanups.add(unsubscribe);
    options.signal?.addEventListener("abort", unsubscribe, { once: true });
    if (options.emitCurrent ?? true) {
      try {
        registeredListener(this.consentState);
      } catch (error) {
        unsubscribe();
        throw error;
      }
    }
    return unsubscribe;
  }

  onError(listener: AktualizrErrorListener): () => void {
    this.assertAvailable();
    const registeredListener: AktualizrErrorListener = (error) => listener(error);
    this.errorListeners.add(registeredListener);
    let subscribed = true;
    return () => {
      if (subscribed) {
        subscribed = false;
        this.errorListeners.delete(registeredListener);
      }
    };
  }

  watchConsent(
    options: ConsentWatchOptions = {},
  ): AsyncIterableIterator<ConsentState> {
    this.assertAvailable();
    const queue = new LatestValueQueue<ConsentState>();
    let watcher: ConsentWatcher<ConsentState>;
    const stop = (): void => watcher.close();
    const cleanup = (): void => {
      this.watchers.delete(watcher);
      options.signal?.removeEventListener("abort", stop);
    };
    watcher = new ConsentWatcher(queue, cleanup);

    if (options.signal?.aborted === true) {
      watcher.close();
      return watcher;
    }

    this.watchers.add(watcher);
    watcher.push(this.consentState);
    options.signal?.addEventListener("abort", stop, { once: true });
    return watcher;
  }

  async respondToConsent(
    offer: ConsentOffer,
    decision: ConsentDecision,
  ): Promise<ConsentAcknowledgement> {
    this.assertAvailable();
    if (typeof decision !== "object" || decision === null) {
      throw new InvalidArgumentError("decision must be an object");
    }
    if (typeof decision.granted !== "boolean") {
      throw new InvalidArgumentError("decision.granted must be a boolean");
    }
    assertDbusString(decision.reason, "decision.reason");

    const invalidated = this.offerSignals.get(offer);
    if (invalidated === undefined || offer.protocol !== this.consentProtocol) {
      throw new UnrecognizedConsentOfferError();
    }
    if (invalidated.aborted) {
      throw new StaleConsentOfferError(offer, this.consentState);
    }

    if (this.inFlightOfferSignals.has(invalidated)) {
      throw new ConsentDecisionInProgressError();
    }
    this.inFlightOfferSignals.add(invalidated);

    try {
      try {
        if (offer.protocol === "correlated-v2") {
          await this.awaitLifetime(
            this.aktualizr.Consent(
              decision.granted,
              decision.reason,
              offer.correlationId,
            ),
          );
        } else {
          await this.awaitLifetime(
            this.aktualizr.Consent(decision.granted, decision.reason),
          );
        }
      } catch (cause) {
        if (
          cause instanceof ClosedClientError ||
          cause instanceof AktualizrConnectionError
        ) {
          throw cause;
        }
        const errorName = dbusErrorName(cause);
        if (
          offer.protocol === "correlated-v2" &&
          errorName === "org.freedesktop.DBus.Error.InvalidArgs"
        ) {
          this.invalidateOffer(offer, asError(cause));
          const latestState = await this.refreshAfterConsentResult();
          throw new StaleConsentOfferError(offer, latestState, { cause });
        }
        if (errorName === "org.freedesktop.DBus.Error.Failed") {
          this.invalidateOffer(offer, asError(cause));
          const latestState = await this.refreshAfterConsentResult();
          throw new NoPendingConsentError(latestState, { cause });
        }
        throw new DbusCallError("Consent", cause, errorName);
      }

      this.invalidateOffer(
        offer,
        new Error("Aktualizr accepted the consent decision"),
      );
      // Legacy Aktualizr does not signal after its own successful Consent call.
      // A failed refresh must not turn an already accepted decision into failure.
      await this.refreshAfterConsentResult();
      return offer.protocol === "correlated-v2"
        ? Object.freeze({
            status: "accepted-by-aktualizr" as const,
            protocol: "correlated-v2" as const,
            correlationId: offer.correlationId,
          })
        : Object.freeze({
            status: "accepted-by-aktualizr" as const,
            protocol: "legacy-v1" as const,
            correlationId: null,
          });
    } finally {
      this.inFlightOfferSignals.delete(invalidated);
    }
  }

  async checkForUpdates(): Promise<void> {
    await this.dbusOperation("CheckForUpdates", () =>
      this.aktualizr.CheckForUpdates(),
    );
  }

  async cancel(): Promise<void> {
    await this.dbusOperation("Cancel", () => this.aktualizr.Cancel());
  }

  async offlineUpdate(rootDirectory: string): Promise<void> {
    assertDbusString(rootDirectory, "rootDirectory");
    if (!rootDirectory.startsWith("/")) {
      throw new InvalidArgumentError(
        "rootDirectory must be an absolute path on the device",
      );
    }
    await this.dbusOperation("OfflineUpdate", () =>
      this.aktualizr.OfflineUpdate(rootDirectory),
    );
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.lifetimeController.abort(new ClosedClientError());
    this.invalidateActiveOffer(new ClosedClientError());
    for (const unsubscribe of [...this.subscriptionCleanups]) {
      unsubscribe();
    }
    this.subscriptionCleanups.clear();
    this.stateListeners.clear();
    this.errorListeners.clear();
    for (const watcher of [...this.watchers]) {
      watcher.close();
    }
    this.watchers.clear();
    guardTeardownErrors(this.busErrors, () => {
      this.properties.off("PropertiesChanged", this.handlePropertiesChanged);
      this.busErrors.off("error", this.handleBusError);
      if (this.disconnectOnClose) {
        this.bus.disconnect();
      }
    });
  }

  private async initialize(): Promise<void> {
    this.assertAvailable();
    // Register before the initial read. D-Bus preserves message ordering, so
    // the AddMatch request is sent before the following property Get.
    this.properties.on("PropertiesChanged", this.handlePropertiesChanged);
    await this.refreshConsentSnapshot();
    this.assertAvailable();
  }

  private assertAvailable(): void {
    if (this.closed) {
      throw new ClosedClientError();
    }
    if (this.connectionFailure !== undefined) {
      throw this.connectionFailure;
    }
  }

  private async dbusOperation<T>(
    operation: string,
    call: () => Promise<T>,
  ): Promise<T> {
    this.assertAvailable();
    try {
      return await this.awaitLifetime(call());
    } catch (cause) {
      if (
        cause instanceof ClosedClientError ||
        cause instanceof AktualizrConnectionError
      ) {
        throw cause;
      }
      throw new DbusCallError(operation, cause, dbusErrorName(cause));
    }
  }

  private enqueueConsentRefresh(): Promise<ConsentState> {
    const generation = ++this.refreshGeneration;
    const operation = this.refreshTail.then(async () => {
      this.assertAvailable();
      const variant = await this.dbusOperation(
        `Get ${AKTUALIZR_DBUS.properties.consentRequired}`,
        () =>
          this.properties.Get(
            AKTUALIZR_DBUS.interfaceName,
            AKTUALIZR_DBUS.properties.consentRequired,
          ),
      );
      const rawValue = expectVariant(
        variant,
        AKTUALIZR_DBUS.properties.consentRequired,
        "s",
        (candidate): candidate is string => typeof candidate === "string",
        "a string",
      );

      // A signal that arrived during this Get has queued a newer snapshot.
      if (!this.closed && generation === this.refreshGeneration) {
        this.applyConsentRawValue(rawValue);
      }
      return this.consentState;
    });

    this.refreshTail = operation.then(
      () => {
        this.lastRefreshOutcome = { error: null, generation };
      },
      (error: unknown) => {
        this.lastRefreshOutcome = { error: asError(error), generation };
      },
    );
    return operation;
  }

  private async waitForRefreshes(minimumGeneration: number): Promise<void> {
    while (true) {
      const generation = this.refreshGeneration;
      const tail = this.refreshTail;
      await tail;
      if (generation === this.refreshGeneration && tail === this.refreshTail) {
        if (
          this.lastRefreshOutcome !== undefined &&
          this.lastRefreshOutcome.generation >= minimumGeneration &&
          this.lastRefreshOutcome.error !== null
        ) {
          throw this.lastRefreshOutcome.error;
        }
        return;
      }
    }
  }

  private applyConsentRawValue(rawValue: string): void {
    if (rawValue === this.consentRawValue) {
      return;
    }

    const previousState = this.consentState;
    let parsedOffer: ConsentOffer | undefined;
    let parseError: ConsentPayloadError | undefined;
    if (rawValue.length > 0) {
      try {
        parsedOffer = parseConsentOffer(rawValue, this.consentProtocol);
      } catch (error) {
        parseError =
          error instanceof ConsentPayloadError
            ? error
            : new ConsentPayloadError(
                "Could not parse ConsentRequired",
                "$",
                rawValue,
                { cause: error },
              );
      }
    }

    const canReuseOfferSignal =
      parsedOffer?.protocol === "correlated-v2" &&
      previousState.kind === "required" &&
      previousState.offer.protocol === "correlated-v2" &&
      parsedOffer.correlationId === previousState.offer.correlationId &&
      this.activeOfferController !== undefined &&
      !this.activeOfferController.signal.aborted &&
      previousState.invalidated === this.activeOfferController.signal;

    if (!canReuseOfferSignal) {
      this.invalidateActiveOffer(new Error("The Aktualizr consent offer changed"));
    }

    let nextState: ConsentState;
    if (rawValue.length === 0) {
      nextState = NONE_STATE;
    } else if (parsedOffer === undefined) {
      const error = parseError as ConsentPayloadError;
      nextState = Object.freeze({
        kind: "invalid",
        error,
        rawValue,
      });
    } else {
      this.activeOfferController ??= new AbortController();
      this.offerSignals.set(parsedOffer, this.activeOfferController.signal);
      nextState = Object.freeze({
        kind: "required",
        offer: parsedOffer,
        invalidated: this.activeOfferController.signal,
      });
    }

    this.consentRawValue = rawValue;
    this.consentState = nextState;
    this.publishState(nextState);
  }

  private publishState(state: ConsentState): void {
    for (const watcher of this.watchers) {
      watcher.push(state);
    }
    for (const listener of [...this.stateListeners]) {
      try {
        listener(state);
      } catch (error) {
        this.reportError(asError(error), false);
      }
    }
  }

  private reportError(error: Error, failWatchers = true): void {
    if (failWatchers) {
      for (const watcher of [...this.watchers]) {
        watcher.fail(error);
      }
    }
    for (const listener of [...this.errorListeners]) {
      try {
        listener(error);
      } catch {
        // An error observer must not destabilize D-Bus signal processing.
      }
    }
  }

  private async refreshAfterConsentResult(): Promise<ConsentState> {
    try {
      await this.refreshConsentSnapshot();
    } catch (error) {
      this.reportError(asError(error));
    }
    return this.consentState;
  }

  private async refreshConsentSnapshot(): Promise<ConsentState> {
    const minimumGeneration = this.refreshGeneration + 1;
    try {
      await this.enqueueConsentRefresh();
    } catch {
      // A PropertiesChanged signal may already have queued a newer read. The
      // final generation below decides whether the snapshot actually failed.
    }
    await this.waitForRefreshes(minimumGeneration);
    this.assertAvailable();
    return this.consentState;
  }

  private invalidateOffer(offer: ConsentOffer, reason: Error): void {
    const signal = this.offerSignals.get(offer);
    if (signal === this.activeOfferController?.signal) {
      this.invalidateActiveOffer(reason);
    }
  }

  private invalidateActiveOffer(reason: Error): void {
    this.activeOfferController?.abort(reason);
    this.activeOfferController = undefined;
    // Force the next successful read to create a fresh actionable state even
    // when the raw value itself did not change while a read was unavailable.
    this.consentRawValue = undefined;
  }

  private awaitLifetime<T>(operation: Promise<T>): Promise<T> {
    const signal = this.lifetimeController.signal;
    if (signal.aborted) {
      return Promise.reject(asError(signal.reason));
    }

    return new Promise<T>((resolve, reject) => {
      const finish = (): void => signal.removeEventListener("abort", onAbort);
      const onAbort = (): void => {
        finish();
        reject(asError(signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void operation.then(
        (value) => {
          finish();
          resolve(value);
        },
        (error: unknown) => {
          finish();
          reject(error);
        },
      );
    });
  }
}

export async function connectAktualizr(
  options?: AktualizrClientOptions,
): Promise<AktualizrClient> {
  return AktualizrClient.connect(options);
}
