import type { CallToolResult } from "@modelcontextprotocol/server";

// JSON.stringify writes a lone surrogate as \udXXX; removing a character between two such escapes would join them.
const REMOVED_CHARACTERS =
  /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}\p{Cs}]|\\(?<=(?:^|[^\\])(?:\\\\)*\\)ud[89a-f][0-9a-f]{2}/gu;

export function textResult(...texts: string[]): CallToolResult {
  return {
    content: texts.map((text) => ({ type: "text", text: text.replace(REMOVED_CHARACTERS, "") })),
  };
}
