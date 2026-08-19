import { ConsentPayloadError, InvalidArgumentError } from "./errors.js";
import type {
  ConsentOffer,
  ConsentProtocol,
  JsonObject,
  JsonValue,
  UptaneTarget,
} from "./types.js";
import { isValidDbusString } from "./validation.js";

const hasOwn = Object.prototype.hasOwnProperty;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function propertyPath(parent: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
    ? `${parent}.${key}`
    : `${parent}[${JSON.stringify(key)}]`;
}

function payloadError(
  message: string,
  path: string,
  rawValue: string,
  cause?: unknown,
): ConsentPayloadError {
  return new ConsentPayloadError(
    message,
    path,
    rawValue,
    cause === undefined ? undefined : { cause },
  );
}

function deepFreezeJson<T extends JsonValue>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }

  for (const child of Object.values(value)) {
    deepFreezeJson(child);
  }

  return Object.freeze(value);
}

/** Parse and validate a non-empty ConsentRequired JSON value. */
export function parseConsentOffer(
  rawValue: string,
  protocol: ConsentProtocol = "correlated-v2",
): ConsentOffer {
  if (protocol !== "correlated-v2" && protocol !== "legacy-v1") {
    throw new InvalidArgumentError(
      `Unsupported consent protocol: ${String(protocol)}`,
    );
  }
  if (rawValue.length === 0) {
    throw payloadError("Expected a non-empty consent payload", "$", rawValue);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue) as unknown;
  } catch (cause) {
    throw payloadError("ConsentRequired is not valid JSON", "$", rawValue, cause);
  }

  if (!isObject(parsed)) {
    throw payloadError("ConsentRequired must contain a JSON object", "$", rawValue);
  }

  if (!hasOwn.call(parsed, "targets") || !isObject(parsed.targets)) {
    throw payloadError(
      "ConsentRequired.targets must be an object",
      "$.targets",
      rawValue,
    );
  }

  const targets = parsed.targets;
  for (const [targetName, targetValue] of Object.entries(targets)) {
    const targetPath = propertyPath("$.targets", targetName);
    if (!isObject(targetValue)) {
      throw payloadError("Target metadata must be an object", targetPath, rawValue);
    }

    if (
      typeof targetValue.length !== "number" ||
      !Number.isSafeInteger(targetValue.length) ||
      targetValue.length < 0
    ) {
      throw payloadError(
        "Target length must be a non-negative safe integer",
        `${targetPath}.length`,
        rawValue,
      );
    }

    if (!isObject(targetValue.hashes)) {
      throw payloadError(
        "Target hashes must be an object",
        `${targetPath}.hashes`,
        rawValue,
      );
    }

    for (const [algorithm, digest] of Object.entries(targetValue.hashes)) {
      if (typeof digest !== "string") {
        throw payloadError(
          "Target hash must be a string",
          propertyPath(`${targetPath}.hashes`, algorithm),
          rawValue,
        );
      }
    }

    if (hasOwn.call(targetValue, "custom") && !isObject(targetValue.custom)) {
      throw payloadError(
        "Target custom metadata must be an object",
        `${targetPath}.custom`,
        rawValue,
      );
    }
  }

  if (protocol === "correlated-v2") {
    if (
      typeof parsed.correlationId !== "string" ||
      parsed.correlationId.length === 0 ||
      !isValidDbusString(parsed.correlationId)
    ) {
      throw payloadError(
        "ConsentRequired.correlationId must be a non-empty D-Bus string",
        "$.correlationId",
        rawValue,
      );
    }
  }

  const metadata = deepFreezeJson(parsed as JsonObject);
  const frozenTargets = metadata.targets as Readonly<Record<string, UptaneTarget>>;

  if (protocol === "correlated-v2") {
    return Object.freeze({
      protocol,
      correlationId: parsed.correlationId as string,
      targets: frozenTargets,
      metadata,
    });
  }

  return Object.freeze({
    protocol,
    correlationId: null,
    targets: frozenTargets,
    metadata,
  });
}
