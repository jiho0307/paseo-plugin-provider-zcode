import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  dependencies,
  discoveredSecret,
  fakeSources,
  fileSecret,
  installation,
  refusedBothWays,
  refusedDiscoveredFile,
} from "./credential-fixtures";
import { secretFromFile, type PrivateSecretFile } from "./credential-secret";

describe("secretFromFile", () => {
  function secretFile(mode: number, content = fileSecret): PrivateSecretFile {
    return { isFile: true, mode, content };
  }

  it("takes the secret of a private regular file that ZCode discovered", () => {
    expect(secretFromFile(secretFile(0o100600), false, "linux")).toBe(fileSecret);
    expect(secretFromFile(secretFile(0o100400), false, "linux")).toBe(fileSecret);
  });

  it.each([
    ["group may read it", 0o100640],
    ["others may read it", 0o100604],
    ["anyone may write it", 0o100646],
  ])("takes no secret from a discovered file that %s", (_, mode) => {
    expect(secretFromFile(secretFile(mode), false, "linux")).toBeNull();
    expect(secretFromFile(secretFile(mode), false, "darwin")).toBeNull();
  });

  it("asks no private mode on Windows, where ZCode asks none either", () => {
    expect(secretFromFile(secretFile(0o100666), false, "win32")).toBe(fileSecret);
  });

  it("takes a file the launch named as it is", () => {
    expect(secretFromFile(secretFile(0o100644), true, "linux")).toBe(fileSecret);
  });

  it("takes nothing from what is not a regular file, or from no file at all", () => {
    expect(
      secretFromFile({ isFile: false, mode: 0o100600, content: fileSecret }, false, "linux"),
    ).toBeNull();
    expect(secretFromFile(null, false, "linux")).toBeNull();
    expect(secretFromFile(null, true, "linux")).toBeNull();
  });

  it.each([
    ["31 bytes", "x".repeat(31)],
    ["4097 bytes", "x".repeat(4097)],
    ["30 bytes written as ten three-byte characters", "한".repeat(10)],
  ])("takes no secret of %s", (_, content) => {
    expect(secretFromFile(secretFile(0o100600, content), false, "linux")).toBeNull();
  });

  it.each([
    ["32 bytes", "x".repeat(32)],
    ["4096 bytes", "x".repeat(4096)],
    ["33 bytes written as eleven three-byte characters", "한".repeat(11)],
  ])("takes a secret of %s", (_, content) => {
    expect(secretFromFile(secretFile(0o100600, content), false, "linux")).toBe(content);
  });
});

describe("resolveManagedSecret", () => {
  const filePath = resolve("/fake/home", ".zcode", "v2", "credentials.json");

  it("resolves the managed secret from the private file next to the credentials file", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100600, content: fileSecret } });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual(discoveredSecret);
    expect(fake.asked.secretFiles).toEqual([join(dirname(filePath), "credential-secret")]);
  });

  it("resolves no managed secret when there is no file and the launch names none", () => {
    const fake = fakeSources();

    expect(dependencies(fake).resolveManagedSecret(filePath)).toBeNull();
    expect(fake.asked.secretFiles).toEqual([join(dirname(filePath), "credential-secret")]);
  });

  it("refuses a discovered file that others may read, as ZCode refuses that store", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100644, content: fileSecret } });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual(refusedDiscoveredFile);
  });

  it("refuses a discovered file that is no regular file", () => {
    const fake = fakeSources({ secretFile: { isFile: false, mode: 0o40700, content: "" } });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual(refusedDiscoveredFile);
  });

  it("refuses a secret file that cannot be looked at", () => {
    const fake = fakeSources({
      secretFileError: Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual({
      refused: "The managed secret of ZCode cannot be read: EACCES: permission denied",
      configured: false,
    });
  });

  it("refuses a file the launch names that cannot be looked at", () => {
    const fake = fakeSources({
      secretFileError: Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({
      refused: "The managed secret of ZCode cannot be read: EACCES: permission denied",
      configured: true,
    });
  });

  it("puts a secret the launch names before the file, and reads no file for it", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100600, content: fileSecret } });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET: "configured-secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({ secret: "configured-secret", configured: true });
    expect(fake.asked.secretFiles).toEqual([]);
  });

  it("reads the file the launch names at its path, without asking for a private mode", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100644, content: fileSecret } });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({ secret: fileSecret, configured: true });
    expect(fake.asked.secretFiles).toEqual(["/etc/zcode/secret"]);
  });

  it("refuses a file the launch names that holds no secret", () => {
    const fake = fakeSources();

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({
      refused: "The file ZCODE_CREDENTIAL_SECRET_FILE names holds no managed secret",
      configured: true,
    });
    expect(fake.asked.secretFiles).toEqual(["/etc/zcode/secret"]);
  });

  it("refuses the secret when the launch names it both ways, as ZCode refuses that launch", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100600, content: fileSecret } });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET: "configured-secret",
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual(refusedBothWays);
    expect(fake.asked.secretFiles).toEqual([]);
  });
});
