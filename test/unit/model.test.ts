import { describe, expect, it } from "vitest";
import {
  addressScope,
  addressUrl,
  describeAddresses,
  hostnameOf,
  instanceId,
  normalizeAddress,
  urlFor,
} from "../../src/model.js";

describe("addressScope", () => {
  it.each([
    ["127.0.0.1", "loopback"],
    ["169.254.10.1", "link-local"],
    ["10.1.2.3", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["172.32.0.1", "global"],
    ["192.168.1.120", "private"],
    ["100.64.0.1", "private"],
    ["100.127.255.1", "private"],
    ["100.128.0.1", "global"],
    ["8.8.8.8", "global"],
    ["::1", "loopback"],
    ["fe80::5054:ff:fe12:3456", "link-local"],
    ["febf::1", "link-local"],
    ["fd00::1", "ula"],
    ["fc00::1", "ula"],
    ["2001:db8::1", "global"],
    ["::ffff:192.168.1.1", "private"],
  ])("%s is %s", (address, scope) => {
    expect(addressScope(normalizeAddress(address)!)).toBe(scope);
  });
});

describe("normalizeAddress", () => {
  it("compresses and lower-cases IPv6", () => {
    expect(normalizeAddress("FE80:0:0:0:5054:FF:FE12:3456")).toBe("fe80::5054:ff:fe12:3456");
  });
  it("keeps IPv4", () => {
    expect(normalizeAddress("192.168.1.1")).toBe("192.168.1.1");
  });
  it("rejects invalid addresses and zone ids", () => {
    expect(normalizeAddress("agama.local")).toBeUndefined();
    expect(normalizeAddress("fe80::1%eth0")).toBeUndefined();
    expect(normalizeAddress("300.1.1.1")).toBeUndefined();
  });
});

describe("urlFor (§5.2)", () => {
  it("leaves out 443 and the buggy 433", () => {
    expect(urlFor("agama.local", 443)).toBe("https://agama.local");
    expect(urlFor("agama.local", 433)).toBe("https://agama.local");
  });
  it("keeps other ports", () => {
    expect(urlFor("agama.local", 9443)).toBe("https://agama.local:9443");
  });
  it("strips a trailing dot", () => {
    expect(urlFor("agama.local.", 443)).toBe("https://agama.local");
  });
});

describe("addressUrl", () => {
  it("builds HTTPS URLs from addresses, with brackets for IPv6", () => {
    expect(addressUrl("192.168.1.120", 443)).toBe("https://192.168.1.120");
    expect(addressUrl("192.168.1.120", 433)).toBe("https://192.168.1.120");
    expect(addressUrl("10.0.0.1", 9443)).toBe("https://10.0.0.1:9443");
    expect(addressUrl("fd00::1", 443)).toBe("https://[fd00::1]");
    expect(addressUrl("2001:db8::1", 9443)).toBe("https://[2001:db8::1]:9443");
  });
});

describe("names", () => {
  it("builds the id from the full name in lower case", () => {
    expect(instanceId("Agama Installer (https://agama-2.local)")).toBe(
      "agama installer (https://agama-2.local)._https._tcp.local",
    );
  });
  it("strips .local from the hostname", () => {
    expect(hostnameOf("agama-2.local")).toBe("agama-2");
    expect(hostnameOf("agama-2.LOCAL.")).toBe("agama-2");
    expect(hostnameOf("agama.example.com")).toBe("agama.example.com");
  });
});

describe("describeAddresses", () => {
  it("puts IPv4 first and keeps the order within a family", () => {
    const list = describeAddresses(["fe80::1", "192.168.1.2", "fd00::1", "10.0.0.1"]);
    expect(list.map((a) => a.address)).toEqual(["192.168.1.2", "10.0.0.1", "fe80::1", "fd00::1"]);
    expect(list[0]).toEqual({ address: "192.168.1.2", family: "IPv4", scope: "private" });
  });
});
