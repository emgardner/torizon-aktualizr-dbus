# Torizon Aktualizr D-Bus client

A Node.js client for the Torizon Aktualizr system-bus API. 

- live update-consent offers and race-safe responses;
- automatic or consent-required installation policy;
- immediate update checks;
- asynchronous update cancellation; and
- offline updates from a directory on the device.


## Consent flow

`watchConsent()` first yields the current snapshot, then yields live state
changes. It keeps only the newest unread state, so a slow UI cannot accumulate
an unbounded event queue.

```ts
import {
  connectAktualizr,
  StaleConsentOfferError,
} from "torizon-aktualizr-dbus";

const client = await connectAktualizr();
const stop = new AbortController();

try {
  for await (const state of client.watchConsent({ signal: stop.signal })) {
    if (state.kind === "none") {
      // Dismiss any existing prompt.
      continue;
    }

    if (state.kind === "invalid") {
      console.error("Aktualizr returned invalid consent metadata", state.error);
      continue;
    }

    const { offer } = state;
    console.log("Offered targets:", Object.keys(offer.targets));

    try {
      const acknowledgement = await client.respondToConsent(offer, {
        granted: true,
        reason: "Approved in the settings UI",
      });
      console.log(acknowledgement.status);
    } catch (error) {
      if (error instanceof StaleConsentOfferError) {
        // The loop will deliver the replacement offer.
        continue;
      }
      throw error;
    }
  }
} finally {
  client.close();
}
```

Pass the exact `offer` object delivered by this client to
`respondToConsent()`. The client invalidates it when the request is withdrawn or
superseded. Aktualizr remains the atomic authority: its current `Consent(bss)`
method rejects a changed `correlationId`, which the library maps to
`StaleConsentOfferError`.

A successful response means only that Aktualizr accepted the decision. The
update may still be replaced, cancelled, or fail later; this D-Bus API has no
installation-result signal.

For callback-style code, use `subscribeToConsent()`:

```ts
const unsubscribe = client.subscribeToConsent((state) => {
  // The current state is emitted immediately by default.
  console.log(state.kind);
});

unsubscribe();
```

Background refresh and connection failures are delivered through `onError()`.
An async `watchConsent()` iterator rejects on such a failure; a callback UI
should subscribe explicitly:

```ts
const stopErrors = client.onError((error) => {
  console.error("Aktualizr D-Bus state is no longer authoritative", error);
});

// Later:
stopErrors();
```

`client.currentConsentState` is the last cached snapshot.
`await client.getConsentState()` forces a new property read before returning.

The client subscribes before its initial property read, re-reads
`ConsentRequired` for every relevant `PropertiesChanged` signal, and serializes
reads so an older response cannot replace a newer offer.

## Installation policy

The D-Bus property is a signed integer, not a boolean. Reads preserve future
values instead of silently coercing them.

```ts
const policy = await client.getInstallPolicy();

if (policy.kind === "unknown") {
  console.warn("New Aktualizr policy value:", policy.dbusValue);
}

await client.setInstallPolicy("require-consent");
await client.setInstallPolicy("automatic");
```

`InstallUpdatesAutomatically` does not emit change notifications, so read it
again when the UI needs an authoritative value.

## Commands

```ts
await client.checkForUpdates();
await client.cancel();
await client.offlineUpdate("/media/usb/update");
```

`cancel()` is asynchronous on the daemon side. `checkForUpdates()` can be a
no-op in an incompatible state, and `offlineUpdate()` only acknowledges that
Aktualizr accepted the request for processing. The offline path is evaluated on
the device and must be absolute; the library deliberately does not test it on
the caller's filesystem.

## Current and legacy Aktualizr compatibility

The current API exposes `Consent(bss)` and includes `correlationId` in each
offer. Some deployed Torizon 7.x images expose the earlier `Consent(bs)` API and
omit that field. The client introspects the daemon at connection time:

- `client.consentProtocol === "correlated-v2"` uses `bss` and atomic stale-ID
  rejection;
- `client.consentProtocol === "legacy-v1"` uses `bs`, invalidates an offer when
  its raw metadata changes, and refreshes after a response because older daemons
  do not signal that transition.

Legacy mode cannot close the final race between a local freshness check and the
two-argument method call. Applications that require correlation-enforced consent
can reject legacy daemons:

```ts
const client = await connectAktualizr({ allowLegacyConsent: false });
```

## Shared bus connections and cleanup

By default the client opens and owns a system-bus connection. `close()` removes
its listeners and disconnects that connection. An injected connection is
treated as shared and is not disconnected unless requested:

```ts
import { systemBus } from "@jellybrick/dbus-next";

const sharedBus = systemBus();
const client = await connectAktualizr({
  bus: sharedBus,
  disconnectOnClose: false,
});
```

In a container on Torizon, the system-bus socket commonly needs to be mounted at
`/run/dbus/system_bus_socket`.

The underlying D-Bus package reports connection errors but currently does not
surface a clean socket EOF or provide request cancellation/reconnection. Closing
this client settles its wrapped calls, but an unexpected silent bus EOF can
still leave a call waiting. Run the application under a supervisor when this
failure mode matters.

## Errors and parsing

Common errors include `StaleConsentOfferError`, `NoPendingConsentError`,
`ConsentDecisionInProgressError`, `ConsentPayloadError`, `DbusCallError`,
`AktualizrConnectionError`, and `ClosedClientError`. D-Bus failures retain their
original error as `cause`; `DbusCallError.dbusErrorName` preserves the remote
error name when available.

`parseConsentOffer(raw, protocol)` is exported for code that needs to validate
captured payloads independently. Offers parsed directly by that function are
data only: `respondToConsent()` intentionally accepts only an offer observed by
the connected client.

## Development

```sh
npm run check
npm test
npm run build
```

Unit tests use injected EventEmitter-based D-Bus doubles, so they do not require
a Linux D-Bus daemon or an Aktualizr process.
