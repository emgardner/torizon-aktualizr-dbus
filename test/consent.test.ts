import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ConsentPayloadError,
  InvalidArgumentError,
  parseConsentOffer,
} from "../src/index.js";

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    _type: "Targets",
    correlationId: "urn:tdx-ota:lockbox:update:42",
    targets: {
      "primary.bin": {
        custom: { channel: "stable", nested: { enabled: true } },
        hashes: { sha256: "abc123", futureHash: "def456" },
        length: 13,
        futureField: [1, 2, 3],
      },
    },
    futureTopLevel: { value: 7 },
    ...overrides,
  });
}

describe("parseConsentOffer", () => {
  it("validates and preserves a correlated offer", () => {
    const raw = payload();
    const offer = parseConsentOffer(raw);

    assert.equal(offer.protocol, "correlated-v2");
    assert.equal(offer.correlationId, "urn:tdx-ota:lockbox:update:42");
    assert.equal(offer.targets["primary.bin"]?.length, 13);
    assert.deepEqual(offer.metadata.futureTopLevel, { value: 7 });
    assert.deepEqual(offer.targets["primary.bin"]?.futureField, [1, 2, 3]);
    assert.ok(Object.isFrozen(offer));
    assert.ok(Object.isFrozen(offer.metadata));
    assert.ok(Object.isFrozen(offer.targets["primary.bin"]?.custom));
  });

  it("accepts the legacy shape without fabricating a correlation ID", () => {
    const raw = payload({ correlationId: undefined });
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    delete parsed.correlationId;

    const offer = parseConsentOffer(JSON.stringify(parsed), "legacy-v1");

    assert.equal(offer.protocol, "legacy-v1");
    assert.equal(offer.correlationId, null);
  });

  it("does not treat whitespace as an empty consent value", () => {
    assert.throws(
      () => parseConsentOffer("  \n  "),
      (error: unknown) =>
        error instanceof ConsentPayloadError && error.path === "$",
    );
  });

  it("reports a path for malformed safety-critical fields", () => {
    assert.throws(
      () =>
        parseConsentOffer(
          payload({
            targets: {
              "bad target": {
                hashes: { sha256: 123 },
                length: 1,
              },
            },
          }),
        ),
      (error: unknown) =>
        error instanceof ConsentPayloadError &&
        error.path === '$.targets["bad target"].hashes.sha256',
    );
  });

  it("rejects missing current correlation IDs and unsafe target lengths", () => {
    const withoutCorrelation = JSON.parse(payload()) as Record<string, unknown>;
    delete withoutCorrelation.correlationId;
    assert.throws(
      () => parseConsentOffer(JSON.stringify(withoutCorrelation)),
      (error: unknown) =>
        error instanceof ConsentPayloadError &&
        error.path === "$.correlationId",
    );

    assert.throws(
      () =>
        parseConsentOffer(
          payload({
            targets: {
              bad: { hashes: { sha256: "abc" }, length: Number.MAX_VALUE },
            },
          }),
        ),
      (error: unknown) =>
        error instanceof ConsentPayloadError &&
        error.path === "$.targets.bad.length",
    );
  });

  it("rejects a correlation ID that cannot round-trip as a D-Bus string", () => {
    assert.throws(
      () => parseConsentOffer(payload({ correlationId: "bad\ud800" })),
      (error: unknown) =>
        error instanceof ConsentPayloadError &&
        error.path === "$.correlationId",
    );
  });

  it("rejects an empty value because empty is state, not an offer", () => {
    assert.throws(
      () => parseConsentOffer(""),
      (error: unknown) => error instanceof ConsentPayloadError,
    );
  });

  it("rejects an unknown runtime protocol instead of creating an impossible offer", () => {
    assert.throws(
      () =>
        parseConsentOffer(
          payload(),
          "future" as unknown as "correlated-v2",
        ),
      InvalidArgumentError,
    );
  });
});
