import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";
import { sessionSetupSql } from "../../src/db.js";

const url = "postgresql://u:p@localhost:5432/db";

describe("loadConfig", () => {
  it("applies defaults", () => {
    expect(loadConfig({ DATABASE_URL: url })).toEqual({
      databaseUrl: url,
      readOnly: true,
      maxRows: 500,
      statementTimeoutMs: 15_000,
      ageLibrary: "age",
    });
  });

  it("requires DATABASE_URL", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ DATABASE_URL: "  " })).toThrow("DATABASE_URL");
  });

  it("parses overrides", () => {
    const config = loadConfig({
      DATABASE_URL: url,
      AGE_READ_ONLY: "false",
      AGE_MAX_ROWS: "50",
      AGE_STATEMENT_TIMEOUT_MS: "2000",
      AGE_LIBRARY: "$libdir/plugins/age",
    });
    expect(config).toMatchObject({ readOnly: false, maxRows: 50, statementTimeoutMs: 2000, ageLibrary: "$libdir/plugins/age" });
  });

  it("skips LOAD when AGE_LIBRARY is empty", () => {
    expect(loadConfig({ DATABASE_URL: url, AGE_LIBRARY: "" }).ageLibrary).toBeNull();
  });

  it.each([
    ["AGE_READ_ONLY", "maybe"],
    ["AGE_MAX_ROWS", "0"],
    ["AGE_MAX_ROWS", "-5"],
    ["AGE_MAX_ROWS", "10.5"],
    ["AGE_MAX_ROWS", "1000000"],
    ["AGE_STATEMENT_TIMEOUT_MS", "0"],
    ["AGE_STATEMENT_TIMEOUT_MS", "abc"],
  ])("rejects %s=%j", (name, value) => {
    expect(() => loadConfig({ DATABASE_URL: url, [name]: value })).toThrow(ConfigError);
  });

  it.each(["1", "yes", "TRUE", "on"])("reads %j as true", (value) => {
    expect(loadConfig({ DATABASE_URL: url, AGE_READ_ONLY: value }).readOnly).toBe(true);
  });
});

describe("sessionSetupSql", () => {
  it("loads AGE and sets the search path", () => {
    expect(sessionSetupSql("age")).toEqual(["LOAD 'age'", `SET search_path = ag_catalog, "$user", public`]);
  });

  it("escapes the library name and can skip LOAD", () => {
    expect(sessionSetupSql("it's")[0]).toBe("LOAD 'it''s'");
    expect(sessionSetupSql(null)).toEqual([`SET search_path = ag_catalog, "$user", public`]);
  });
});
