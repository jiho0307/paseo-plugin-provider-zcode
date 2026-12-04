import { describe, expect, it } from "vitest";
import { parseZCodeMessage } from "./protocol";

describe("parseZCodeMessage", () => {
  it.each([
    {
      name: "a request",
      line: {
        id: "srv-1",
        method: "interaction/requestProviderRuntimeHeaders",
        params: { providerId: "zai" },
        trace: 1,
      },
    },
    {
      name: "a notification",
      line: { method: "startup/storageState", params: { phase: "ready" } },
    },
    { name: "an answer", line: { id: 1, result: { status: "accepted" } } },
    {
      name: "an error answer",
      line: {
        id: 1,
        error: { code: -32602, message: "Invalid params", data: { field: "sessionId" } },
      },
    },
  ])("reads $name", ({ line }) => {
    expect(parseZCodeMessage(line)).toEqual({ success: true, message: line });
  });

  it.each([
    {
      name: "a request with a key of its own",
      line: { id: 1, method: "interaction/requestProviderRuntimeHeaders", params: {}, extra: true },
      reason: 'Unrecognized key: "extra"',
    },
    {
      name: "a request that carries an answer",
      line: { id: 1, method: "interaction/requestProviderRuntimeHeaders", result: {} },
      reason: 'Unrecognized key: "result"',
    },
    {
      name: "a request without a method name",
      line: { id: 1, method: "" },
      reason: "method: Too small: expected string to have >=1 characters",
    },
    {
      name: "a notification with a key of its own",
      line: { method: "startup/storageState", extra: true },
      reason: 'Unrecognized key: "extra"',
    },
    {
      name: "an answer with a key of its own",
      line: { id: 1, result: { status: "accepted" }, extra: true },
      reason: 'Unrecognized key: "extra"',
    },
    {
      name: "an answer without a result",
      line: { id: 1 },
      reason: "result: Invalid input: expected nonoptional, received undefined",
    },
    {
      name: "an answer whose id is not a whole number",
      line: { id: 1.5, result: {} },
      reason: "id: Invalid input",
    },
    {
      name: "an error answer without a message",
      line: { id: 2, error: { code: -32000 } },
      reason: "error.message: Invalid input: expected string, received undefined",
    },
    {
      name: "an error answer with a key of its own",
      line: { id: 2, error: { code: -32000, message: "boom", data2: 1 } },
      reason: 'error: Unrecognized key: "data2"',
    },
    {
      name: "an answer without an id",
      line: { result: { status: "accepted" } },
      reason: "neither a method nor an id",
    },
    { name: "an empty object", line: {}, reason: "neither a method nor an id" },
    { name: "an array", line: [], reason: "neither a method nor an id" },
    { name: "a number", line: 42, reason: "not an object" },
    { name: "null", line: null, reason: "not an object" },
    { name: "a string", line: "private conversation text", reason: "not an object" },
  ])("names what is wrong with $name without quoting its values", ({ line, reason }) => {
    expect(parseZCodeMessage(line)).toEqual({ success: false, reason });
  });
});
