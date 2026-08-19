import type { MessageBus } from "@jellybrick/dbus-next";
import type { ConsentPayloadError } from "./errors.js";

export type JsonPrimitive = boolean | null | number | string;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export type ConsentProtocol = "correlated-v2" | "legacy-v1";

export type UptaneTarget = Readonly<
  JsonObject & {
    custom?: Readonly<JsonObject>;
    hashes: Readonly<Record<string, string>>;
    length: number;
  }
>;

interface ConsentOfferBase {
  /** The API variant discovered from the daemon's introspection data. */
  readonly protocol: ConsentProtocol;
  /** The complete parsed document, including unknown and custom fields. */
  readonly metadata: Readonly<JsonObject>;
  readonly targets: Readonly<Record<string, UptaneTarget>>;
}

export interface CorrelatedConsentOffer extends ConsentOfferBase {
  readonly protocol: "correlated-v2";
  /** Must be returned byte-for-byte to Aktualizr. */
  readonly correlationId: string;
}

export interface LegacyConsentOffer extends ConsentOfferBase {
  readonly protocol: "legacy-v1";
  readonly correlationId: null;
}

export type ConsentOffer = CorrelatedConsentOffer | LegacyConsentOffer;

export type ConsentState =
  | Readonly<{ kind: "none" }>
  | Readonly<{
      kind: "required";
      offer: ConsentOffer;
      /** Aborted when this offer must no longer be acted upon. */
      invalidated: AbortSignal;
    }>
  | Readonly<{
      kind: "invalid";
      error: ConsentPayloadError;
      rawValue: string;
    }>;

export interface ConsentDecision {
  readonly granted: boolean;
  readonly reason: string;
}

export type ConsentAcknowledgement =
  | Readonly<{
      /** The decision was accepted; this is not an installation result. */
      status: "accepted-by-aktualizr";
      protocol: "correlated-v2";
      correlationId: string;
    }>
  | Readonly<{
      /** Legacy acknowledgement without atomic correlation enforcement. */
      status: "accepted-by-aktualizr";
      protocol: "legacy-v1";
      correlationId: null;
    }>;

export type InstallPolicy =
  | Readonly<{ kind: "automatic"; dbusValue: 0 }>
  | Readonly<{ kind: "require-consent"; dbusValue: 1 }>
  | Readonly<{ kind: "unknown"; dbusValue: number }>;

export type WritableInstallPolicy = "automatic" | "require-consent";

export interface ConsentSubscriptionOptions {
  /** Emit the client's current snapshot as soon as the listener is added. */
  readonly emitCurrent?: boolean;
  /** Automatically unsubscribe when aborted. */
  readonly signal?: AbortSignal;
}

export interface ConsentWatchOptions {
  /** End iteration normally when aborted. */
  readonly signal?: AbortSignal;
}

export interface AktualizrClientOptions {
  /**
   * An existing bus connection. When omitted, the client opens the system bus.
   * Useful for sharing a connection or supplying a test double.
   */
  readonly bus?: MessageBus;
  /**
   * Disconnect the bus when the client closes. An internally created bus is
   * always disconnected; this defaults to false for an injected bus.
   */
  readonly disconnectOnClose?: boolean;
  /** Reject legacy Consent(bs) daemons instead of enabling compatibility. */
  readonly allowLegacyConsent?: boolean;
}

export type ConsentStateListener = (state: ConsentState) => void;
export type AktualizrErrorListener = (error: Error) => void;
