import { MentionApiError, parseResponse } from "../api-client.js";
import { logError } from "../logger.js";
import { type Alert, AlertResponseSchema } from "../types.js";

export function parseRequestedAlert(
  data: unknown,
  { alertId, endpoint }: { alertId: string; endpoint: string }
): Alert {
  const { alert } = parseResponse(AlertResponseSchema, data, { what: "alert", endpoint });
  if (alert.id !== alertId) {
    logError("Unexpected Mention API response", undefined, {
      what: "alert",
      endpoint,
      returnedAlertId: alert.id,
    });
    throw new MentionApiError(
      `The Mention API returned alert ${alert.id} instead of alert ${alertId}`
    );
  }
  return alert;
}
