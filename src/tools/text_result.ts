import type { CallToolResult } from "@modelcontextprotocol/server";

// JSON.stringify writes a lone surrogate as \udXXX; removing a character between two such escapes would join them.
const REMOVED_CHARACTERS =
  /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}\p{Cs}]|\\(?<=(?:^|[^\\])(?:\\\\)*\\)ud[89a-f][0-9a-f]{2}/gu;
const STRAY_VARIATION_SELECTORS =
  /\p{Variation_Selector}(?<=[\s\p{Cc}\p{Default_Ignorable_Code_Point}]\p{Variation_Selector})|\p{Variation_Selector}(?=\p{Variation_Selector})/gu;

export function textResult(...texts: string[]): CallToolResult {
  return {
    content: texts.map((text) => ({
      type: "text",
      // After REMOVED_CHARACTERS, so that each selector is judged by the character left before it.
      text: text.replace(REMOVED_CHARACTERS, "").replace(STRAY_VARIATION_SELECTORS, ""),
    })),
  };
}
