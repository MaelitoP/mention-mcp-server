import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import * as types from "../types.js";
import {
  AppDataResponseSchema,
  CreateAlertArgsSchema,
  idForLog,
  ListAlertsArgsSchema,
  UpdateAlertArgsSchema,
} from "../types.js";

describe("Schema Validation", () => {
  describe("ListAlertsArgsSchema", () => {
    it("should validate valid arguments", () => {
      const valid = { limit: 50, cursor: "next-page" };
      expect(() => ListAlertsArgsSchema.parse(valid)).not.toThrow();
    });

    it("should accept empty object", () => {
      expect(() => ListAlertsArgsSchema.parse({})).not.toThrow();
    });

    it("should reject invalid limit", () => {
      const invalid = { limit: 0 };
      expect(() => ListAlertsArgsSchema.parse(invalid)).toThrow();
    });

    it("should reject limit over 100", () => {
      const invalid = { limit: 101 };
      expect(() => ListAlertsArgsSchema.parse(invalid)).toThrow();
    });
  });

  describe("CreateAlertArgsSchema", () => {
    const minimal = { group_id: "group-123", name: "Test Alert", included_keywords: ["test"] };

    it("should validate minimal valid alert and default languages to English", () => {
      expect(CreateAlertArgsSchema.parse(minimal)).toMatchObject({ ...minimal, languages: ["en"] });
    });

    it("should validate complete alert", () => {
      const valid = {
        group_id: "group-123",
        name: "Complete Alert",
        description: "A test alert",
        color: "#ff0000",
        included_keywords: ["test", "keyword"],
        required_keywords: ["required"],
        excluded_keywords: ["spam"],
        monitored_website: {
          domain: "example.com",
          block_self: true,
        },
        languages: ["en", "fr"],
        countries: ["US", "FR"],
        sources: ["twitter", "news"],
        blocked_sites: ["spam.com"],
      };
      expect(() => CreateAlertArgsSchema.parse(valid)).not.toThrow();
    });

    it("should reject empty name", () => {
      expect(() => CreateAlertArgsSchema.parse({ ...minimal, name: "" })).toThrow();
    });

    it("should reject invalid color format", () => {
      expect(() => CreateAlertArgsSchema.parse({ ...minimal, color: "red" })).toThrow();
    });

    it("should reject empty included_keywords", () => {
      expect(() => CreateAlertArgsSchema.parse({ ...minimal, included_keywords: [] })).toThrow();
    });
  });

  describe("UpdateAlertArgsSchema", () => {
    it("should not count a field set to undefined as a change", () => {
      expect(() => UpdateAlertArgsSchema.parse({ alert_id: "2000123", name: undefined })).toThrow(
        "Pass at least one field to change besides alert_id"
      );
    });

    it("should validate with all fields", () => {
      const valid = {
        alert_id: "2000123",
        name: "Updated Alert",
        included_keywords: ["updated"],
      };
      expect(() => UpdateAlertArgsSchema.parse(valid)).not.toThrow();
    });

    it("should require alert_id", () => {
      const invalid = {
        name: "Updated Alert",
      };
      expect(() => UpdateAlertArgsSchema.parse(invalid)).toThrow();
    });

    it("should accept any source code", () => {
      const valid = { alert_id: "2000123", sources: ["instagram"] };
      expect(UpdateAlertArgsSchema.parse(valid)).toEqual({ ...valid, dry_run: false });
    });
  });

  it.each([
    {
      name: "CreateAlertArgsSchema",
      schema: CreateAlertArgsSchema,
      args: { group_id: "group-123", name: "Test Alert", included_keywords: ["test"] },
    },
    {
      name: "UpdateAlertArgsSchema",
      schema: UpdateAlertArgsSchema,
      args: { alert_id: "2000123" },
    },
  ])("should accept 5 countries and reject 6 in $name", ({ schema, args }) => {
    const countries = ["US", "FR", "DE", "ES", "IT"];
    expect(() => schema.parse({ ...args, countries })).not.toThrow();
    expect(() => schema.parse({ ...args, countries: [...countries, "PT"] })).toThrow();
  });

  it.each([
    {
      name: "CreateAlertArgsSchema",
      schema: CreateAlertArgsSchema,
      args: { group_id: "group-123", name: "Test Alert" },
    },
    { name: "UpdateAlertArgsSchema", schema: UpdateAlertArgsSchema, args: { alert_id: "2000123" } },
  ])(
    "should accept a query_string of 1700 code points and reject 1701 in $name",
    ({ schema, args }) => {
      expect(() => schema.parse({ ...args, query_string: "😀".repeat(1700) })).not.toThrow();
      expect(() => schema.parse({ ...args, query_string: "😀".repeat(1701) })).toThrow();
    }
  );

  it.each(Object.entries(types).filter(([name]) => name.endsWith("ArgsSchema")))(
    "should convert %s to JSON Schema in the default output mode",
    (_name, schema) => {
      expect(() => z.toJSONSchema(schema as z.ZodType)).not.toThrow();
    }
  );

  it("should list the same search_mentions q fields in the README and the schema", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const limitations = readme.split("## Limitations")[1]?.split("\n## ")[0] ?? "";
    const bullet = limitations
      .split("\n- ")
      .find((item) => item.includes("`search_mentions`") && item.includes("`q`"));
    const description = types.SearchMentionsArgsSchema.shape.q.description ?? "";

    function fields(text: string) {
      const [accepted, excluded = ""] = text.split("create_alert selectors");
      const names = (list: string) => (list.match(/\b[a-z][a-z0-9_]*:/g) ?? []).sort();
      return { accepted: names(accepted), excluded: names(excluded) };
    }

    // Skip the example queries before the field list.
    const expected = fields(description.split("Fields:")[1] ?? "");
    expect(expected.accepted.length).toBeGreaterThan(0);
    expect(expected.excluded.length).toBeGreaterThan(0);
    expect(fields(bullet?.replaceAll("`", "") ?? "")).toEqual(expected);
  });

  describe("AppDataResponseSchema", () => {
    it("should validate app data response", () => {
      const valid = {
        alert_languages: {
          en: { name: "English" },
          fr: { name: "French" },
        },
        alert_countries: {
          US: "United States",
          FR: "France",
        },
        alert_sources: {
          twitter: { name: "Twitter", hidden: false },
          hidden_source: { name: "Hidden", hidden: true },
        },
      };
      expect(() => AppDataResponseSchema.parse(valid)).not.toThrow();
    });

    it("should validate empty app data", () => {
      const valid = {};
      expect(() => AppDataResponseSchema.parse(valid)).not.toThrow();
    });
  });
});

describe("idForLog", () => {
  it("should read only the first 200 UTF-16 code units of a long id", () => {
    const iterate = vi.spyOn(String.prototype, Symbol.iterator);
    onTestFinished(() => iterate.mockRestore());
    const logged = idForLog(`a${"😀".repeat(1000)}`);
    const iteratedLengths = iterate.mock.contexts.map((text) => String(text).length);

    expect(logged).toBe(JSON.stringify(`a${"😀".repeat(99)}`));
    expect(Math.max(...iteratedLengths)).toBeLessThanOrEqual(200);
  });
});
