import { describe, expect, it } from "vitest";
import { FakeFileError, parseFakeFile } from "../../src/discovery/fake.js";

describe("parseFakeFile (§9.3)", () => {
  it("parses observations and fills in defaults", () => {
    const observations = parseFakeFile(
      JSON.stringify({
        instances: [
          { name: "A", host: "a.local.", addresses: ["127.0.0.1", "FE80::1"] },
          { name: "B", host: "b.local", port: 9443, addresses: ["::1"], txt: { k: "v" } },
        ],
      }),
    );
    expect(observations).toEqual([
      { name: "A", host: "a.local", port: 443, addresses: ["127.0.0.1", "fe80::1"], txt: {}, complete: true },
      { name: "B", host: "b.local", port: 9443, addresses: ["::1"], txt: { k: "v" }, complete: true },
    ]);
  });

  it.each([
    ["not json", /invalid JSON/],
    ["[]", /instances/],
    ['{"instances": {}}', /instances/],
    ['{"instances": [1]}', /instances\[0\]: expected an object/],
    ['{"instances": [{"host": "a", "addresses": ["::1"]}]}', /name/],
    ['{"instances": [{"name": "A", "addresses": ["::1"]}]}', /host/],
    ['{"instances": [{"name": "A", "host": "a", "addresses": []}]}', /addresses/],
    ['{"instances": [{"name": "A", "host": "a", "addresses": ["a.local"]}]}', /addresses\[0\]/],
    ['{"instances": [{"name": "A", "host": "a", "addresses": ["::1"], "port": 0}]}', /port/],
    ['{"instances": [{"name": "A", "host": "a", "addresses": ["::1"], "port": "443"}]}', /port/],
    ['{"instances": [{"name": "A", "host": "a", "addresses": ["::1"], "txt": {"k": 1}}]}', /txt/],
    [
      '{"instances": [{"name": "A", "host": "a", "addresses": ["::1"]}, {"name": "a", "host": "b", "addresses": ["::1"]}]}',
      /duplicate/,
    ],
  ])("rejects %s", (text, message) => {
    expect(() => parseFakeFile(text)).toThrow(FakeFileError);
    expect(() => parseFakeFile(text)).toThrow(message);
  });
});
