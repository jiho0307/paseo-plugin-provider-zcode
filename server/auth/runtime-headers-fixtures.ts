import type { ZCodeNotification, ZCodeRequestId, ZCodeServerRequest } from "../transport/protocol";
import { ZCodeTransportClosedError, type ZCodeTransport } from "../transport/stdio";

/** Lets every answer that is pending settle before the test looks at what was sent. */
export function flush(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  settle(value: T): void;
  fail(error: Error): void;
}

/** A promise the test settles or fails by hand, the way a person answers a keychain prompt. */
export function deferred<T>(): Deferred<T> {
  let settle: (value: T) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    settle = resolvePromise;
    fail = rejectPromise;
  });
  return { promise, settle: (value) => settle(value), fail: (error) => fail(error) };
}

export function createFakeTransport() {
  const responses: Array<{ id: ZCodeRequestId; result: unknown }> = [];
  const errors: Array<{ id: ZCodeRequestId; code: number; message: string }> = [];
  const serverRequestListeners: Array<(req: ZCodeServerRequest) => void> = [];
  let closed = false;

  const transport: ZCodeTransport = {
    async request() {
      return {};
    },
    notify() {},
    respond(id, result) {
      // The real transport throws once it closed, because nobody is left to read an answer.
      if (closed) throw new ZCodeTransportClosedError();
      responses.push({ id, result });
    },
    respondError(id, code, message) {
      if (closed) throw new ZCodeTransportClosedError();
      errors.push({ id, code, message });
    },
    onNotification(_listener: (notification: ZCodeNotification) => void) {
      return () => {};
    },
    onServerRequest(listener) {
      serverRequestListeners.push(listener);
      return () => {
        const idx = serverRequestListeners.indexOf(listener);
        if (idx >= 0) {
          serverRequestListeners.splice(idx, 1);
        }
      };
    },
    onStderr() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    async close() {
      closed = true;
    },
  };

  function emitServerRequest(request: ZCodeServerRequest): void {
    for (const listener of serverRequestListeners) {
      listener(request);
    }
  }

  return { transport, responses, errors, emitServerRequest };
}
