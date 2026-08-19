import assert from "node:assert/strict";
import { EventEmitter, getEventListeners, once } from "node:events";
import { describe, it } from "node:test";

import {
  DBusError,
  Variant,
  type ClientInterface,
  type MessageBus,
} from "@jellybrick/dbus-next";

import {
  AKTUALIZR_DBUS,
  AktualizrClient,
  ClosedClientError,
  ConsentDecisionInProgressError,
  ConsentPayloadError,
  InvalidArgumentError,
  NoPendingConsentError,
  StaleConsentOfferError,
  UnsupportedAktualizrApiError,
  type ConsentOffer,
  type ConsentProtocol,
  type ConsentState,
} from "../src/index.js";

interface MethodDescription {
  inSignature: string;
  name: string;
  outSignature: string;
}

interface PropertyDescription {
  access: string;
  name: string;
  type: string;
}

class FakeAktualizrInterface extends EventEmitter {
  readonly $methods: MethodDescription[];
  readonly $properties: PropertyDescription[] = [
    { name: "ConsentRequired", type: "s", access: "read" },
    { name: "InstallUpdatesAutomatically", type: "i", access: "readwrite" },
  ];
  readonly consentCalls: unknown[][] = [];
  cancelCalls = 0;
  checkCalls = 0;
  offlineCalls: string[] = [];
  consentImplementation: (...args: unknown[]) => Promise<null> = async () => null;
  checkImplementation: () => Promise<null> = async () => null;

  constructor(protocol: ConsentProtocol) {
    super();
    this.$methods = [
      { name: "Cancel", inSignature: "", outSignature: "" },
      { name: "CheckForUpdates", inSignature: "", outSignature: "" },
      {
        name: "Consent",
        inSignature: protocol === "correlated-v2" ? "bss" : "bs",
        outSignature: "",
      },
      { name: "OfflineUpdate", inSignature: "s", outSignature: "" },
    ];
  }

  async Cancel(): Promise<null> {
    this.cancelCalls += 1;
    return null;
  }

  async CheckForUpdates(): Promise<null> {
    this.checkCalls += 1;
    return this.checkImplementation();
  }

  async Consent(...args: unknown[]): Promise<null> {
    this.consentCalls.push(args);
    return this.consentImplementation(...args);
  }

  async OfflineUpdate(rootDirectory: string): Promise<null> {
    this.offlineCalls.push(rootDirectory);
    return null;
  }
}

class FakePropertiesInterface extends EventEmitter {
  consentRaw = "";
  installPolicy = 0;
  consentGetCalls = 0;
  readonly setCalls: Array<[string, string, Variant]> = [];
  getConsentImplementation: (() => Promise<Variant<string>>) | undefined;

  async Get(interfaceName: string, propertyName: string): Promise<Variant> {
    assert.equal(interfaceName, AKTUALIZR_DBUS.interfaceName);
    if (propertyName === AKTUALIZR_DBUS.properties.consentRequired) {
      this.consentGetCalls += 1;
      if (this.getConsentImplementation !== undefined) {
        return this.getConsentImplementation();
      }
      return new Variant("s", this.consentRaw);
    }
    if (propertyName === AKTUALIZR_DBUS.properties.installUpdatesAutomatically) {
      return new Variant("i", this.installPolicy);
    }
    throw new Error(`Unexpected property: ${propertyName}`);
  }

  async Set(
    interfaceName: string,
    propertyName: string,
    value: Variant,
  ): Promise<null> {
    this.setCalls.push([interfaceName, propertyName, value]);
    return null;
  }

  signalConsentChanged(changedValue = this.consentRaw): void {
    this.emit(
      "PropertiesChanged",
      AKTUALIZR_DBUS.interfaceName,
      { ConsentRequired: new Variant("s", changedValue) },
      [],
    );
  }
}

class FakeBus extends EventEmitter {
  disconnected = false;
  disconnectImplementation: (() => void) | undefined;

  constructor(
    readonly aktualizr: FakeAktualizrInterface,
    readonly properties: FakePropertiesInterface,
  ) {
    super();
  }

  async getProxyObject(name: string, path: string): Promise<{
    getInterface<T extends ClientInterface>(interfaceName: string): T;
  }> {
    assert.equal(name, AKTUALIZR_DBUS.serviceName);
    assert.equal(path, AKTUALIZR_DBUS.objectPath);
    return {
      getInterface: <T extends ClientInterface>(interfaceName: string): T => {
        if (interfaceName === AKTUALIZR_DBUS.interfaceName) {
          return this.aktualizr as unknown as T;
        }
        if (interfaceName === AKTUALIZR_DBUS.propertiesInterfaceName) {
          return this.properties as unknown as T;
        }
        throw new Error(`Unexpected interface: ${interfaceName}`);
      },
    };
  }

  disconnect(): void {
    this.disconnected = true;
    this.disconnectImplementation?.();
  }
}

interface Harness {
  aktualizr: FakeAktualizrInterface;
  bus: FakeBus;
  properties: FakePropertiesInterface;
}

function consentPayload(id: string | null, targetName = "primary.bin"): string {
  const document: Record<string, unknown> = {
    _type: "Targets",
    targets: {
      [targetName]: {
        custom: { targetFormat: "BINARY" },
        hashes: { sha256: "abc123" },
        length: 13,
      },
    },
  };
  if (id !== null) {
    document.correlationId = id;
  }
  return JSON.stringify(document);
}

function harness(
  protocol: ConsentProtocol = "correlated-v2",
  initialConsent = "",
): Harness {
  const aktualizr = new FakeAktualizrInterface(protocol);
  const properties = new FakePropertiesInterface();
  properties.consentRaw = initialConsent;
  return { aktualizr, properties, bus: new FakeBus(aktualizr, properties) };
}

async function connect(testHarness: Harness): Promise<AktualizrClient> {
  return AktualizrClient.connect({
    bus: testHarness.bus as unknown as MessageBus,
  });
}

async function waitForState(
  client: AktualizrClient,
  predicate: (state: ConsentState) => boolean,
): Promise<ConsentState> {
  const current = client.currentConsentState;
  if (predicate(current)) {
    return current;
  }
  return new Promise<ConsentState>((resolve) => {
    const unsubscribe = client.subscribeToConsent(
      (state) => {
        if (predicate(state)) {
          unsubscribe();
          resolve(state);
        }
      },
      { emitCurrent: false },
    );
  });
}

function requiredOffer(state: ConsentState): ConsentOffer {
  assert.equal(state.kind, "required");
  return state.offer;
}

describe("AktualizrClient", () => {
  it("connects to the fixed endpoint and reads initial live consent state", async () => {
    const testHarness = harness(
      "correlated-v2",
      consentPayload("urn:update:A"),
    );
    const client = await connect(testHarness);

    assert.equal(client.consentProtocol, "correlated-v2");
    assert.equal(client.currentConsentState.kind, "required");
    assert.equal(requiredOffer(client.currentConsentState).correlationId, "urn:update:A");
    assert.equal(testHarness.properties.consentGetCalls, 1);

    client.close();
    assert.equal(testHarness.bus.disconnected, false);
  });

  it("re-reads the property and invalidates a superseded offer", async () => {
    const testHarness = harness(
      "correlated-v2",
      consentPayload("urn:update:A"),
    );
    const client = await connect(testHarness);
    const firstState = client.currentConsentState;
    const firstOffer = requiredOffer(firstState);
    assert.equal(firstState.kind, "required");

    const replaced = waitForState(
      client,
      (state) =>
        state.kind === "required" &&
        state.offer.correlationId === "urn:update:B",
    );
    testHarness.properties.consentRaw = consentPayload("urn:update:B");
    // The signal value is deliberately stale; the client must perform Get.
    testHarness.properties.signalConsentChanged(consentPayload("urn:update:A"));
    const secondState = await replaced;

    assert.equal(firstState.invalidated.aborted, true);
    assert.equal(requiredOffer(secondState).correlationId, "urn:update:B");
    assert.equal(testHarness.properties.consentGetCalls, 2);
    await assert.rejects(
      client.respondToConsent(firstOffer, { granted: true, reason: "ok" }),
      StaleConsentOfferError,
    );
    assert.equal(testHarness.aktualizr.consentCalls.length, 0);
    client.close();
  });

  it("preserves the invalidation signal when metadata changes for the same ID", async () => {
    const testHarness = harness(
      "correlated-v2",
      consentPayload("urn:update:A", "one.bin"),
    );
    const client = await connect(testHarness);
    const first = client.currentConsentState;
    assert.equal(first.kind, "required");

    const updated = waitForState(
      client,
      (state) =>
        state.kind === "required" && state.offer.targets["two.bin"] !== undefined,
    );
    testHarness.properties.consentRaw = consentPayload("urn:update:A", "two.bin");
    testHarness.properties.signalConsentChanged();
    const second = await updated;

    assert.equal(second.kind, "required");
    assert.equal(first.invalidated, second.invalidated);
    assert.equal(first.invalidated.aborted, false);
    client.close();
  });

  it("surfaces malformed live JSON and recovers on the next signal", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);

    const invalid = waitForState(client, (state) => state.kind === "invalid");
    testHarness.properties.consentRaw = "not json";
    testHarness.properties.signalConsentChanged();
    const invalidState = await invalid;
    assert.equal(invalidState.kind, "invalid");
    assert.ok(invalidState.error instanceof ConsentPayloadError);

    const recovered = waitForState(client, (state) => state.kind === "required");
    testHarness.properties.consentRaw = consentPayload("urn:update:recovered");
    testHarness.properties.signalConsentChanged();
    assert.equal((await recovered).kind, "required");
    client.close();
  });

  it("does not regress to an initial value when a signal arrives during Get", async () => {
    const testHarness = harness();
    let resolveFirst: ((value: Variant<string>) => void) | undefined;
    const firstRead = new Promise<Variant<string>>((resolve) => {
      resolveFirst = resolve;
    });
    let readNumber = 0;
    testHarness.properties.getConsentImplementation = async () => {
      readNumber += 1;
      if (readNumber === 1) {
        return firstRead;
      }
      return new Variant("s", consentPayload("urn:update:B"));
    };

    const connecting = connect(testHarness);
    await once(testHarness.properties, "newListener");
    // Allow the first Get to start after the PropertiesChanged listener exists.
    await new Promise<void>((resolve) => setImmediate(resolve));
    testHarness.properties.signalConsentChanged();
    resolveFirst?.(new Variant("s", consentPayload("urn:update:A")));

    const client = await connecting;
    assert.equal(requiredOffer(client.currentConsentState).correlationId, "urn:update:B");
    assert.equal(testHarness.properties.consentGetCalls, 2);
    client.close();
  });

  it("uses a newer successful read when the superseded initial Get fails", async () => {
    const testHarness = harness();
    let rejectFirst: ((error: Error) => void) | undefined;
    const firstRead = new Promise<Variant<string>>((_resolve, reject) => {
      rejectFirst = reject;
    });
    let readNumber = 0;
    testHarness.properties.getConsentImplementation = async () => {
      readNumber += 1;
      if (readNumber === 1) {
        return firstRead;
      }
      return new Variant("s", consentPayload("urn:update:B"));
    };

    const connecting = connect(testHarness);
    await once(testHarness.properties, "newListener");
    await new Promise<void>((resolve) => setImmediate(resolve));
    testHarness.properties.signalConsentChanged();
    rejectFirst?.(new Error("superseded read failed"));

    const client = await connecting;
    assert.equal(requiredOffer(client.currentConsentState).correlationId, "urn:update:B");
    client.close();
  });

  it("maps and writes the int32 install policy without boolean coercion", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);

    testHarness.properties.installPolicy = 0;
    assert.deepEqual(await client.getInstallPolicy(), {
      kind: "automatic",
      dbusValue: 0,
    });
    testHarness.properties.installPolicy = 2;
    assert.deepEqual(await client.getInstallPolicy(), {
      kind: "unknown",
      dbusValue: 2,
    });

    await client.setInstallPolicy("require-consent");
    const setValue = testHarness.properties.setCalls[0]?.[2];
    assert.equal(setValue?.signature, "i");
    assert.equal(setValue?.value, 1);
    await assert.rejects(
      client.setInstallPolicy("future" as "automatic"),
      /Unsupported install policy/u,
    );
    client.close();
  });

  it("submits the exact current bss decision and reports acknowledgement only", async () => {
    const testHarness = harness(
      "correlated-v2",
      consentPayload("urn:update:exact"),
    );
    testHarness.aktualizr.consentImplementation = async () => {
      testHarness.properties.consentRaw = "";
      return null;
    };
    const client = await connect(testHarness);
    const offer = requiredOffer(client.currentConsentState);

    const acknowledgement = await client.respondToConsent(offer, {
      granted: false,
      reason: "User postponed it",
    });

    assert.deepEqual(testHarness.aktualizr.consentCalls, [
      [false, "User postponed it", "urn:update:exact"],
    ]);
    assert.deepEqual(acknowledgement, {
      status: "accepted-by-aktualizr",
      protocol: "correlated-v2",
      correlationId: "urn:update:exact",
    });
    assert.equal(client.currentConsentState.kind, "none");
    // The saved offer is no longer reusable even without relying on a signal.
    await assert.rejects(
      client.respondToConsent(offer, { granted: true, reason: "again" }),
      StaleConsentOfferError,
    );
    client.close();
  });

  it("allows only one in-flight decision for the same logical offer", async () => {
    const testHarness = harness(
      "correlated-v2",
      consentPayload("urn:update:one-click"),
    );
    let finishConsent: (() => void) | undefined;
    testHarness.aktualizr.consentImplementation = () =>
      new Promise<null>((resolve) => {
        finishConsent = () => resolve(null);
      });
    const client = await connect(testHarness);
    const offer = requiredOffer(client.currentConsentState);

    const firstDecision = client.respondToConsent(offer, {
      granted: true,
      reason: "first click",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await assert.rejects(
      client.respondToConsent(offer, {
        granted: false,
        reason: "second click",
      }),
      ConsentDecisionInProgressError,
    );
    assert.equal(testHarness.aktualizr.consentCalls.length, 1);

    testHarness.properties.consentRaw = "";
    finishConsent?.();
    await firstDecision;
    client.close();
  });

  it("refreshes and maps daemon-side consent races", async () => {
    const testHarness = harness(
      "correlated-v2",
      consentPayload("urn:update:A"),
    );
    testHarness.aktualizr.consentImplementation = async () => {
      testHarness.properties.consentRaw = consentPayload("urn:update:B");
      throw new DBusError(
        "org.freedesktop.DBus.Error.InvalidArgs",
        "correlation mismatch",
      );
    };
    const client = await connect(testHarness);
    const offer = requiredOffer(client.currentConsentState);

    await assert.rejects(
      client.respondToConsent(offer, { granted: true, reason: "approved" }),
      (error: unknown) =>
        error instanceof StaleConsentOfferError &&
        error.latestState.kind === "required" &&
        error.latestState.offer.correlationId === "urn:update:B",
    );
    client.close();
  });

  it("maps the no-pending-request D-Bus error", async () => {
    const testHarness = harness(
      "correlated-v2",
      consentPayload("urn:update:A"),
    );
    testHarness.aktualizr.consentImplementation = async () => {
      testHarness.properties.consentRaw = "";
      throw new DBusError("org.freedesktop.DBus.Error.Failed", "none pending");
    };
    const client = await connect(testHarness);

    await assert.rejects(
      client.respondToConsent(requiredOffer(client.currentConsentState), {
        granted: true,
        reason: "approved",
      }),
      (error: unknown) =>
        error instanceof NoPendingConsentError &&
        error.latestState.kind === "none",
    );
    client.close();
  });

  it("auto-detects legacy bs and refreshes after a successful response", async () => {
    const testHarness = harness("legacy-v1", consentPayload(null));
    testHarness.aktualizr.consentImplementation = async () => {
      testHarness.properties.consentRaw = "";
      return null;
    };
    const client = await connect(testHarness);
    const offer = requiredOffer(client.currentConsentState);

    assert.equal(client.consentProtocol, "legacy-v1");
    assert.equal(offer.correlationId, null);
    await client.respondToConsent(offer, { granted: true, reason: "approved" });
    assert.deepEqual(testHarness.aktualizr.consentCalls, [[true, "approved"]]);
    assert.equal(client.currentConsentState.kind, "none");
    client.close();
  });

  it("invalidates a legacy offer synchronously before the signal refresh", async () => {
    const testHarness = harness("legacy-v1", consentPayload(null, "A.bin"));
    const client = await connect(testHarness);
    const offerA = requiredOffer(client.currentConsentState);
    let finishRefresh: ((value: Variant<string>) => void) | undefined;
    testHarness.properties.getConsentImplementation = () =>
      new Promise<Variant<string>>((resolve) => {
        finishRefresh = resolve;
      });

    const offerBState = waitForState(
      client,
      (state) =>
        state.kind === "required" && state.offer.targets["B.bin"] !== undefined,
    );
    testHarness.properties.signalConsentChanged();

    await assert.rejects(
      client.respondToConsent(offerA, { granted: true, reason: "approved" }),
      StaleConsentOfferError,
    );
    assert.equal(testHarness.aktualizr.consentCalls.length, 0);

    // Let the queued Get publish the replacement after proving the unsafe
    // Consent(bs) call was gated during the read window.
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishRefresh?.(new Variant("s", consentPayload(null, "B.bin")));
    await offerBState;
    client.close();
  });

  it("can reject legacy daemons explicitly", async () => {
    const testHarness = harness("legacy-v1");
    await assert.rejects(
      AktualizrClient.connect({
        bus: testHarness.bus as unknown as MessageBus,
        allowLegacyConsent: false,
      }),
      UnsupportedAktualizrApiError,
    );
  });

  it("calls commands and validates offline paths locally", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);

    await client.checkForUpdates();
    await client.cancel();
    await client.offlineUpdate("/media/usb/update");
    assert.equal(testHarness.aktualizr.checkCalls, 1);
    assert.equal(testHarness.aktualizr.cancelCalls, 1);
    assert.deepEqual(testHarness.aktualizr.offlineCalls, ["/media/usb/update"]);
    await assert.rejects(client.offlineUpdate("relative/path"), InvalidArgumentError);
    await assert.rejects(client.offlineUpdate("/bad\0path"), InvalidArgumentError);
    client.close();
  });

  it("streams the latest state and ends a watcher on abort", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);
    const abort = new AbortController();
    const iterator = client.watchConsent({ signal: abort.signal });

    assert.equal((await iterator.next()).value?.kind, "none");
    testHarness.properties.consentRaw = consentPayload("urn:update:A");
    testHarness.properties.signalConsentChanged();
    const state = (await iterator.next()).value;
    assert.equal(requiredOffer(state as ConsentState).correlationId, "urn:update:A");
    abort.abort();
    assert.equal((await iterator.next()).done, true);
    client.close();
  });

  it("settles a pending watcher read when return() is called", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);
    const iterator = client.watchConsent();

    await iterator.next();
    const pending = iterator.next();
    assert.ok(iterator.return);
    assert.equal((await iterator.return()).done, true);
    assert.equal((await pending).done, true);
    client.close();
  });

  it("supports multiple pending watcher reads in order", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);
    const iterator = client.watchConsent();
    await iterator.next();
    const firstPending = iterator.next();
    const secondPending = iterator.next();

    testHarness.properties.consentRaw = consentPayload("urn:update:A");
    testHarness.properties.signalConsentChanged();
    assert.equal(
      requiredOffer((await firstPending).value as ConsentState).correlationId,
      "urn:update:A",
    );
    testHarness.properties.consentRaw = consentPayload("urn:update:B");
    testHarness.properties.signalConsentChanged();
    assert.equal(
      requiredOffer((await secondPending).value as ConsentState).correlationId,
      "urn:update:B",
    );
    await iterator.return?.();
    client.close();
  });

  it("invalidates an offer when a signalled refresh fails, then recovers", async () => {
    const raw = consentPayload("urn:update:A");
    const testHarness = harness("correlated-v2", raw);
    const client = await connect(testHarness);
    const before = client.currentConsentState;
    assert.equal(before.kind, "required");

    const observedError = new Promise<Error>((resolve) => {
      client.onError(resolve);
    });
    testHarness.properties.getConsentImplementation = async () => {
      throw new Error("temporary Get failure");
    };
    testHarness.properties.signalConsentChanged();
    await observedError;
    assert.equal(before.invalidated.aborted, true);

    testHarness.properties.getConsentImplementation = undefined;
    const recovered = await client.getConsentState();
    assert.equal(recovered.kind, "required");
    assert.equal(recovered.invalidated.aborted, false);
    assert.notEqual(recovered.invalidated, before.invalidated);
    client.close();
  });

  it("only disconnects an injected bus when explicitly requested", async () => {
    const testHarness = harness();
    const client = await AktualizrClient.connect({
      bus: testHarness.bus as unknown as MessageBus,
      disconnectOnClose: true,
    });
    client.close();
    client.close();
    assert.equal(testHarness.bus.disconnected, true);
  });

  it("rejects an uncloseable internally-created bus configuration", async () => {
    await assert.rejects(
      AktualizrClient.connect({ disconnectOnClose: false }),
      InvalidArgumentError,
    );
  });

  it("settles an in-flight command when the client closes", async () => {
    const testHarness = harness();
    let finishCheck: (() => void) | undefined;
    testHarness.aktualizr.checkImplementation = () =>
      new Promise<null>((resolve) => {
        finishCheck = () => resolve(null);
      });
    const client = await connect(testHarness);

    const checking = client.checkForUpdates();
    client.close();
    await assert.rejects(checking, ClosedClientError);
    finishCheck?.();
  });

  it("absorbs a bus error emitted synchronously during disconnect", async () => {
    const testHarness = harness();
    testHarness.bus.disconnectImplementation = () => {
      testHarness.bus.emit("error", new Error("disconnect error"));
    };
    const client = await AktualizrClient.connect({
      bus: testHarness.bus as unknown as MessageBus,
      disconnectOnClose: true,
    });

    assert.doesNotThrow(() => client.close());
  });

  it("keeps duplicate callback subscriptions independent", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);
    let calls = 0;
    const listener = (): void => {
      calls += 1;
    };
    const unsubscribeFirst = client.subscribeToConsent(listener, {
      emitCurrent: false,
    });
    client.subscribeToConsent(listener, { emitCurrent: false });
    unsubscribeFirst();

    const required = waitForState(client, (state) => state.kind === "required");
    testHarness.properties.consentRaw = consentPayload("urn:update:A");
    testHarness.properties.signalConsentChanged();
    await required;
    assert.equal(calls, 1);
    client.close();
  });

  it("removes AbortSignal callback subscriptions when closed", async () => {
    const testHarness = harness();
    const client = await connect(testHarness);
    const abort = new AbortController();
    client.subscribeToConsent(() => undefined, { signal: abort.signal });

    assert.equal(getEventListeners(abort.signal, "abort").length, 1);
    client.close();
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  });
});
