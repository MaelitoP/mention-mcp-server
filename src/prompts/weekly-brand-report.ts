import type { McpServer } from "@modelcontextprotocol/server";
import { WeeklyBrandReportPromptArgsSchema } from "../types.js";

export function registerWeeklyBrandReportPrompt(server: McpServer) {
  server.registerPrompt(
    "weekly-brand-report",
    {
      title: "Weekly Brand Report",
      description:
        "Report on alerts over a period: mentions per day, tone, sources and the mentions with the highest reach",
      argsSchema: WeeklyBrandReportPromptArgsSchema,
    },
    ({ alerts, period }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Write a brand report for these Mention alerts: ${alerts}.`,
              `Period: ${period || "the 7 days ending today"}.`,
              `Today is ${new Date().toISOString().slice(0, 10)} (UTC).`,
              "",
              "1. Use list_alerts to find the id of each alert given by name.",
              "2. Call get_alert_stats once with all the alert ids and interval P1D, leaving timezone out, with from set to the first day of the period and to set to its last day, or to today if the period ends after today. For the 7 days ending today, leave from and to out.",
              "3. For each alert, call search_mentions twice with limit 5, from and to set to the first and last day (YYYY-MM-DD) of the range get_alert_stats returned: once with sort direct_reach for the social posts with the highest reach, and once with sort domain_reach for the mentions on the websites with the highest reach.",
              "4. For each alert, report the number of mentions and how it changed over the period, the share of negative, neutral and positive mentions, the main sources, and the top mentions with their url.",
            ].join("\n"),
          },
        },
      ],
    })
  );
}
