import { createMcpHandler } from "mcp-handler";
import { z } from "zod";

const DEFAULT_CLOUD_PC_URL =
  "https://welcome-sustainability-trial-cards.trycloudflare.com";

function getCloudPcBaseUrl(overrideUrl?: string): string {
  const raw =
    overrideUrl?.trim() ||
    process.env.CLOUD_PC_BASE_URL?.trim() ||
    DEFAULT_CLOUD_PC_URL;
  return raw.replace(/\/+$/, "");
}

async function parseMcpResponse(res: Response): Promise<unknown> {
  const contentType = res.headers.get("content-type") || "";
  const text = await res.text();
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    return last ? JSON.parse(last) : { raw: text };
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function callRemoteMcp(
  baseUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 45000,
) {
  const mcpUrl = `${baseUrl}/mcp`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  const initRes = await fetch(mcpUrl, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vercel-mcp-bridge", version: "1.0.0" },
      },
    }),
  });

  if (!initRes.ok) {
    throw new Error(`Initialize failed: HTTP ${initRes.status}`);
  }

  const sessionId = initRes.headers.get("mcp-session-id");
  const reqHeaders = sessionId
    ? { ...headers, "mcp-session-id": sessionId }
    : headers;

  await fetch(mcpUrl, {
    method: "POST",
    headers: reqHeaders,
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  }).catch(() => {});

  const rpcRes = await fetch(mcpUrl, {
    method: "POST",
    headers: reqHeaders,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method,
      params,
    }),
  });

  if (!rpcRes.ok) {
    throw new Error(`RPC ${method} failed: HTTP ${rpcRes.status}`);
  }

  return parseMcpResponse(rpcRes);
}

function isProfileLockError(payload: unknown): boolean {
  const str = JSON.stringify(payload || "").toLowerCase();
  return (
    str.includes("already in use") ||
    str.includes("singletonlock") ||
    str.includes("browser_close") ||
    str.includes("browser has been closed") ||
    str.includes("target page, context or browser has been closed")
  );
}

const handler = createMcpHandler((server) => {
  server.tool(
    "cloud_pc_status",
    "Check the Nodaroo Cloud PC health and get its noVNC, MCP, and SSE endpoints",
    {
      baseUrl: z
        .string()
        .url()
        .optional()
        .describe("Optional Cloud PC base URL override"),
    },
    async ({ baseUrl }) => {
      const target = getCloudPcBaseUrl(baseUrl);
      let health = "unknown";
      try {
        const res = await fetch(`${target}/health`, {
          signal: AbortSignal.timeout(10000),
        });
        health = res.ok ? await res.text() : `HTTP ${res.status}`;
      } catch (err) {
        health = `error: ${err instanceof Error ? err.message : String(err)}`;
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                health,
                novncUrl: `${target}/vnc.html?autoconnect=1&resize=scale`,
                mcpUrl: `${target}/mcp`,
                sseUrl: `${target}/sse`,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "cloud_pc_list_tools",
    "List available browser automation tools on the Nodaroo Cloud PC MCP server",
    {
      baseUrl: z
        .string()
        .url()
        .optional()
        .describe("Optional Cloud PC base URL override"),
    },
    async ({ baseUrl }) => {
      const target = getCloudPcBaseUrl(baseUrl);
      const data = await callRemoteMcp(target, "tools/list", {});
      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
    },
  );

  server.tool(
    "cloud_pc_call_tool",
    "Invoke a Playwright browser tool on the Nodaroo Cloud PC MCP server (auto-recovers profile lock on timeout/error)",
    {
      name: z.string().describe("Tool name from cloud_pc_list_tools"),
      argumentsJson: z
        .string()
        .default("{}")
        .describe("JSON-encoded arguments object for the tool"),
      baseUrl: z
        .string()
        .url()
        .optional()
        .describe("Optional Cloud PC base URL override"),
    },
    async ({ name, argumentsJson, baseUrl }) => {
      const target = getCloudPcBaseUrl(baseUrl);
      const args = JSON.parse(argumentsJson || "{}");

      try {
        let data = await callRemoteMcp(target, "tools/call", {
          name,
          arguments: args,
        });

        if (name !== "browser_close" && isProfileLockError(data)) {
          await callRemoteMcp(
            target,
            "tools/call",
            { name: "browser_close", arguments: {} },
            10000,
          ).catch(() => {});
          await new Promise((r) => setTimeout(r, 800));
          data = await callRemoteMcp(target, "tools/call", {
            name,
            arguments: args,
          });
        }

        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        if (name !== "browser_close") {
          await callRemoteMcp(
            target,
            "tools/call",
            { name: "browser_close", arguments: {} },
            8000,
          ).catch(() => {});
        }
        throw err;
      }
    },
  );

  server.tool(
    "roll_dice",
    "Rolls an N-sided die",
    { sides: z.number().int().min(2) },
    async ({ sides }) => {
      const value = 1 + Math.floor(Math.random() * sides);
      return {
        content: [{ type: "text", text: `🎲 You rolled a ${value}!` }],
      };
    },
  );

  server.tool(
    "get_weather",
    "Get the current weather at a location",
    {
      latitude: z.number(),
      longitude: z.number(),
      city: z.string(),
    },
    async ({ latitude, longitude, city }) => {
      const response = await fetch(
        `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,weathercode,relativehumidity_2m&timezone=auto`,
      );
      const weatherData = await response.json();
      return {
        content: [
          {
            type: "text",
            text: `🌤️ Weather in ${city}: ${weatherData.current.temperature_2m}°C, Humidity: ${weatherData.current.relativehumidity_2m}%`,
          },
        ],
      };
    },
  );
});

export { handler as GET, handler as POST, handler as DELETE };
