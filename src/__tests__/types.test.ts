import { describe, expect, it } from "vitest";
import {
  AccountResponseSchema,
  AppDataResponseSchema,
  CreateAlertArgsSchema,
  GetAlertArgsSchema,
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

    it("should reject too many languages", () => {
      const invalid = { ...minimal, languages: ["en", "fr", "de", "es", "it", "pt"] };
      expect(() => CreateAlertArgsSchema.parse(invalid)).toThrow();
    });

    it("should reject too many countries", () => {
      const invalid = { ...minimal, countries: ["US", "FR", "DE", "ES", "IT", "PT"] };
      expect(() => CreateAlertArgsSchema.parse(invalid)).toThrow();
    });

    it("should reject empty included_keywords", () => {
      expect(() => CreateAlertArgsSchema.parse({ ...minimal, included_keywords: [] })).toThrow();
    });

    it("should reject empty query_string", () => {
      expect(() => CreateAlertArgsSchema.parse({ ...minimal, query_string: "" })).toThrow();
    });
  });

  describe("UpdateAlertArgsSchema", () => {
    it("should validate with alert_id only", () => {
      const valid = {
        alert_id: "alert-123",
      };
      expect(() => UpdateAlertArgsSchema.parse(valid)).not.toThrow();
    });

    it("should validate with all fields", () => {
      const valid = {
        alert_id: "alert-123",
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
      const valid = { alert_id: "alert-123", sources: ["instagram"] };
      expect(UpdateAlertArgsSchema.parse(valid)).toEqual(valid);
    });
  });

  describe("AccountResponseSchema", () => {
    it("should validate account response", () => {
      const valid = {
        account: {
          id: "account-123",
          subscription: {
            advanced_query_access: true,
          },
          groups: [
            {
              id: "group-1",
              name: "Test Group",
            },
          ],
        },
      };
      expect(() => AccountResponseSchema.parse(valid)).not.toThrow();
    });

    it("should validate without groups", () => {
      const valid = {
        account: {
          id: "account-123",
          subscription: {
            advanced_query_access: false,
          },
        },
      };
      expect(() => AccountResponseSchema.parse(valid)).not.toThrow();
    });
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
