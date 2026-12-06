import { describe, expect, it } from "vitest";
import { formatError, UserError } from "../../src/errors.js";

describe("formatError", () => {
  it("passes user errors through", () => {
    expect(formatError(new UserError("bad input"))).toBe("bad input");
  });

  it("includes PostgreSQL code, detail and hint", () => {
    const error = Object.assign(new Error("relation does not exist"), {
      code: "42P01",
      severity: "ERROR",
      detail: "some detail",
      hint: "some hint",
    });
    expect(formatError(error)).toBe("PostgreSQL error 42P01: relation does not exist\nDetail: some detail\nHint: some hint");
  });

  it("labels connection failures", () => {
    const error = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED", syscall: "connect" });
    expect(formatError(error)).toBe("Could not connect to PostgreSQL: connect ECONNREFUSED 127.0.0.1:5432");
  });

  it("stringifies non-errors", () => {
    expect(formatError("boom")).toBe("boom");
  });
});
