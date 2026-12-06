export type AgValue = null | boolean | number | string | AgValue[] | { [key: string]: AgValue };

export type Vertex = {
  kind: "vertex";
  id: number | string;
  label: string;
  properties: Record<string, AgValue>;
};

export type Edge = {
  kind: "edge";
  id: number | string;
  label: string;
  start_id: number | string;
  end_id: number | string;
  properties: Record<string, AgValue>;
};

export type Path = {
  kind: "path";
  elements: (Vertex | Edge)[];
};

export class AgtypeParseError extends Error {
  override name = "AgtypeParseError";
}

/**
 * Parses the text output of an agtype value into plain JSON.
 *
 * Vertices, edges and paths become tagged objects (`kind`). Integers outside
 * the safe JavaScript range, `::numeric` values and non-finite floats are
 * returned as strings so no precision is lost silently.
 */
export function parseAgtype(text: string | null): AgValue {
  if (text === null) return null;
  const parser = new Parser(text);
  const value = parser.parseValue();
  parser.skipWhitespace();
  if (!parser.atEnd()) parser.fail("unexpected trailing characters");
  return value;
}

export function isVertex(value: AgValue): value is Vertex {
  return isTagged(value, "vertex");
}

export function isEdge(value: AgValue): value is Edge {
  return isTagged(value, "edge");
}

export function isPath(value: AgValue): value is Path {
  return isTagged(value, "path");
}

function isTagged(value: unknown, kind: string): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (value as { kind?: unknown }).kind === kind;
}

const SCALAR = /-?(?:Infinity|NaN|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|true|false|null/y;
const ANNOTATION = /::([A-Za-z_][A-Za-z0-9_]*)/y;

class Parser {
  private pos = 0;

  constructor(private readonly text: string) {}

  atEnd(): boolean {
    return this.pos >= this.text.length;
  }

  fail(message: string): never {
    throw new AgtypeParseError(`Invalid agtype at offset ${this.pos}: ${message}`);
  }

  skipWhitespace(): void {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos]!)) this.pos++;
  }

  parseValue(): AgValue {
    this.skipWhitespace();
    const ch = this.text[this.pos];
    if (ch === "{") return this.annotate(this.parseObject());
    if (ch === "[") return this.annotate(this.parseArray());
    if (ch === '"') return this.annotate(this.parseString());

    SCALAR.lastIndex = this.pos;
    const match = SCALAR.exec(this.text);
    if (!match) this.fail("expected a value");
    this.pos = SCALAR.lastIndex;
    const raw = match[0];
    const annotation = this.readAnnotation();
    if (annotation === "numeric") return raw;
    if (annotation !== null && annotation !== "integer" && annotation !== "float") {
      this.fail(`unexpected annotation ::${annotation} on scalar`);
    }
    return convertScalar(raw);
  }

  private parseObject(): Record<string, AgValue> {
    const result: Record<string, AgValue> = {};
    this.pos++;
    this.skipWhitespace();
    if (this.text[this.pos] === "}") {
      this.pos++;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text[this.pos] !== '"') this.fail("expected an object key");
      const key = this.parseString();
      this.skipWhitespace();
      if (this.text[this.pos] !== ":") this.fail("expected ':'");
      this.pos++;
      // defineProperty keeps a "__proto__" key as data instead of changing the prototype.
      Object.defineProperty(result, key, {
        value: this.parseValue(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      this.skipWhitespace();
      const next = this.text[this.pos++];
      if (next === "}") return result;
      if (next !== ",") this.fail("expected ',' or '}'");
    }
  }

  private parseArray(): AgValue[] {
    const result: AgValue[] = [];
    this.pos++;
    this.skipWhitespace();
    if (this.text[this.pos] === "]") {
      this.pos++;
      return result;
    }
    for (;;) {
      result.push(this.parseValue());
      this.skipWhitespace();
      const next = this.text[this.pos++];
      if (next === "]") return result;
      if (next !== ",") this.fail("expected ',' or ']'");
    }
  }

  private parseString(): string {
    const start = this.pos;
    this.pos++;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "\\") {
        this.pos += 2;
      } else if (ch === '"') {
        this.pos++;
        try {
          return JSON.parse(this.text.slice(start, this.pos)) as string;
        } catch {
          this.pos = start;
          this.fail("invalid string escape");
        }
      } else {
        this.pos++;
      }
    }
    this.pos = start;
    return this.fail("unterminated string");
  }

  private readAnnotation(): string | null {
    ANNOTATION.lastIndex = this.pos;
    const match = ANNOTATION.exec(this.text);
    if (!match) return null;
    this.pos = ANNOTATION.lastIndex;
    return match[1]!;
  }

  private annotate(value: AgValue): AgValue {
    const annotation = this.readAnnotation();
    switch (annotation) {
      case null:
        return value;
      case "vertex":
        return toVertex(value, this);
      case "edge":
        return toEdge(value, this);
      case "path":
        return toPath(value, this);
      default:
        return this.fail(`unexpected annotation ::${annotation}`);
    }
  }
}

function convertScalar(raw: string): AgValue {
  switch (raw) {
    case "null":
      return null;
    case "true":
      return true;
    case "false":
      return false;
    case "NaN":
    case "Infinity":
    case "-Infinity":
      return raw;
  }
  if (/^-?\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : raw;
  }
  return Number(raw);
}

type Entity = Record<string, AgValue>;

function asEntity(value: AgValue, what: string, parser: Parser): Entity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    parser.fail(`${what} must be an object`);
  }
  for (const key of ["id", "label", "properties"]) {
    if (!(key in value)) parser.fail(`${what} is missing "${key}"`);
  }
  return value;
}

function asId(value: AgValue | undefined, parser: Parser): number | string {
  if (typeof value === "number" || typeof value === "string") return value;
  return parser.fail("graph id must be an integer");
}

function asProperties(value: AgValue | undefined): Record<string, AgValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

function toVertex(value: AgValue, parser: Parser): Vertex {
  const v = asEntity(value, "vertex", parser);
  return { kind: "vertex", id: asId(v.id, parser), label: String(v.label), properties: asProperties(v.properties) };
}

function toEdge(value: AgValue, parser: Parser): Edge {
  const e = asEntity(value, "edge", parser);
  return {
    kind: "edge",
    id: asId(e.id, parser),
    label: String(e.label),
    start_id: asId(e.start_id, parser),
    end_id: asId(e.end_id, parser),
    properties: asProperties(e.properties),
  };
}

function toPath(value: AgValue, parser: Parser): Path {
  if (!Array.isArray(value)) parser.fail("path must be an array");
  const elements = value.map((element, index) => {
    const ok = index % 2 === 0 ? isVertex(element) : isEdge(element);
    if (!ok) parser.fail("path must alternate vertices and edges");
    return element as Vertex | Edge;
  });
  return { kind: "path", elements };
}
