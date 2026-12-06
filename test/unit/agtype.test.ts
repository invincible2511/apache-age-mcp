import { describe, expect, it } from "vitest";
import { AgtypeParseError, isEdge, isPath, isVertex, parseAgtype } from "../../src/agtype.js";

const vertex = (id: number, label: string, props: string) =>
  `{"id": ${id}, "label": "${label}", "properties": ${props}}::vertex`;
const edge = (id: number, start: number, end: number) =>
  `{"id": ${id}, "label": "KNOWS", "end_id": ${end}, "start_id": ${start}, "properties": {"since": 2020}}::edge`;

describe("parseAgtype", () => {
  it("returns null for SQL NULL and agtype null", () => {
    expect(parseAgtype(null)).toBeNull();
    expect(parseAgtype("null")).toBeNull();
  });

  it("parses scalars", () => {
    expect(parseAgtype("true")).toBe(true);
    expect(parseAgtype("false")).toBe(false);
    expect(parseAgtype("42")).toBe(42);
    expect(parseAgtype("-7")).toBe(-7);
    expect(parseAgtype("3.5")).toBe(3.5);
    expect(parseAgtype("1e+30")).toBe(1e30);
    expect(parseAgtype('"hello"')).toBe("hello");
  });

  it("decodes string escapes", () => {
    expect(parseAgtype(String.raw`"a \"quoted\" \\ word\né"`)).toBe('a "quoted" \\ word\né');
  });

  it("keeps integers beyond 2^53 as exact strings", () => {
    expect(parseAgtype("9007199254740993")).toBe("9007199254740993");
    expect(parseAgtype("9007199254740991")).toBe(9007199254740991);
  });

  it("returns non-finite floats and numerics as strings", () => {
    expect(parseAgtype("NaN")).toBe("NaN");
    expect(parseAgtype("-Infinity")).toBe("-Infinity");
    expect(parseAgtype("Infinity::float")).toBe("Infinity");
    expect(parseAgtype("12345678901234567890.123::numeric")).toBe("12345678901234567890.123");
  });

  it("parses lists and maps", () => {
    expect(parseAgtype('[1, "two", [3], {"four": 4}]')).toEqual([1, "two", [3], { four: 4 }]);
    expect(parseAgtype('{"a": {"b": [true, null]}, "c": ""}')).toEqual({ a: { b: [true, null] }, c: "" });
    expect(parseAgtype("[]")).toEqual([]);
    expect(parseAgtype("{}")).toEqual({});
  });

  it("treats a __proto__ key as data", () => {
    const value = parseAgtype('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    expect(Object.keys(value)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  });

  it("parses a vertex", () => {
    const value = parseAgtype(vertex(844424930131969, "Person", '{"name": "Alice", "age": 30}'));
    expect(value).toEqual({
      kind: "vertex",
      id: 844424930131969,
      label: "Person",
      properties: { name: "Alice", age: 30 },
    });
    expect(isVertex(value)).toBe(true);
  });

  it("parses an edge", () => {
    const value = parseAgtype(edge(1125899906842625, 844424930131969, 844424930131970));
    expect(value).toEqual({
      kind: "edge",
      id: 1125899906842625,
      label: "KNOWS",
      start_id: 844424930131969,
      end_id: 844424930131970,
      properties: { since: 2020 },
    });
    expect(isEdge(value)).toBe(true);
  });

  it("returns graph ids above 2^53 as strings", () => {
    const value = parseAgtype(vertex(0, "X", "{}").replace('"id": 0', '"id": 18014398509481985'));
    expect(value).toMatchObject({ kind: "vertex", id: "18014398509481985" });
  });

  it("parses a path", () => {
    const text = `[${vertex(1, "Person", "{}")}, ${edge(10, 1, 2)}, ${vertex(2, "Person", "{}")}]::path`;
    const value = parseAgtype(text);
    expect(isPath(value)).toBe(true);
    if (!isPath(value)) return;
    expect(value.elements.map((e) => e.kind)).toEqual(["vertex", "edge", "vertex"]);
    expect(value.elements[1]).toMatchObject({ start_id: 1, end_id: 2 });
  });

  it("parses vertices nested in lists and maps", () => {
    const value = parseAgtype(`{"people": [${vertex(1, "Person", "{}")}], "count": 1}`);
    expect(value).toEqual({
      people: [{ kind: "vertex", id: 1, label: "Person", properties: {} }],
      count: 1,
    });
  });

  it("keeps annotation-like text inside strings", () => {
    expect(parseAgtype('"looks like::vertex"')).toBe("looks like::vertex");
    expect(parseAgtype('{"k": "a, b}::edge"}')).toEqual({ k: "a, b}::edge" });
  });

  it.each([
    ["", "expected a value"],
    ["{", "expected an object key"],
    ['{"a" 1}', "expected ':'"],
    ["[1 2]", "expected ',' or ']'"],
    ['"open', "unterminated string"],
    ["1 2", "unexpected trailing characters"],
    ['{"id": 1}::vertex', 'missing "label"'],
    ['[{"id": 1, "label": "A", "properties": {}}::vertex, 1]::path', "alternate"],
    ["1::vertex", "unexpected annotation"],
    ['"x"::unknown', "unexpected annotation"],
  ])("rejects malformed input %j", (input, message) => {
    expect(() => parseAgtype(input)).toThrow(AgtypeParseError);
    expect(() => parseAgtype(input)).toThrow(message);
  });
});
