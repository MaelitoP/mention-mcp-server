import type { MentionApiClient } from "../api-client.js";

declare const client: MentionApiClient;

// @ts-expect-error — a GET takes no body
client.makeRequest("/test", { body: "{}" });
// @ts-expect-error — a GET takes no body
client.makeRequest("/test", { method: "GET", body: "{}" });
// @ts-expect-error — only GET, POST and PUT
client.makeRequest("/test", { method: "DELETE" });
// @ts-expect-error — makeRequest sets the headers itself
client.makeRequest("/test", { headers: {} });
// @ts-expect-error — makeRequest sets the headers itself
client.makeRequest("/test", { method: "POST", headers: {} });
