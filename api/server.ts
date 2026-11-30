import { createMcpHandler } from "mcp-handler";
import { z } from "zod";

const DEFAULT_CLOUD_PC_URL =
  "https://authentication-selections-allows-awareness.trycloudflare.com";

const sessionCache = new Map<string, string>();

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

async function initSession(baseUrl: string): Promise<string | null> {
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

  if (sessionId) {
    sessionCache.set(baseUrl, sessionId);
  }
  return sessionId;
}

async function closeRemoteSession(baseUrl: string): Promise<void> {
  const mcpUrl = `${baseUrl}/mcp`;
  const sessionId = sessionCache.get(baseUrl);
  sessionCache.delete(baseUrl);
  if (!sessionId) return;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "mcp-session-id": sessionId,
  };

  await fetch(mcpUrl, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "browser_close", arguments: {} },
    }),
  }).catch(() => {});

  await fetch(mcpUrl, {
    method: "DELETE",
    headers: { "mcp-session-id": sessionId },
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

async function callRemoteMcp(
  baseUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 45000,
) {
  const mcpUrl = `${baseUrl}/mcp`;
  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  let sessionId: string | null = sessionCache.get(baseUrl) ?? null;
  if (!sessionId) {
    sessionId = await initSession(baseUrl);
  }

  const sendRpc = async (sid: string | null) => {
    const reqHeaders = sid
      ? { ...baseHeaders, "mcp-session-id": sid }
      : baseHeaders;
    return fetch(mcpUrl, {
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
  };

  let rpcRes = await sendRpc(sessionId);

  if (rpcRes.status === 404 || rpcRes.status === 400) {
    sessionCache.delete(baseUrl);
    sessionId = await initSession(baseUrl);
    rpcRes = await sendRpc(sessionId);
  }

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
    "Check the Nodaroo Cloud PC health and get its noVNC, upload, MCP, and SSE endpoints",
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
                uploadUrl: `${target}/upload`,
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
    "cloud_pc_upload_file",
    "Upload an image or file (via URL or base64) to the Nodaroo Cloud PC (/home/container/tmp/uploads) so browser_file_upload can use it",
    {
      filename: z.string().describe("Target filename, e.g. photo.png"),
      url: z
        .string()
        .url()
        .optional()
        .describe("Public URL of the image/file to download onto the Cloud PC"),
      base64: z
        .string()
        .optional()
        .describe("Base64-encoded file content (or data URI)"),
      baseUrl: z
        .string()
        .url()
        .optional()
        .describe("Optional Cloud PC base URL override"),
    },
    async ({ filename, url, base64, baseUrl }) => {
      const target = getCloudPcBaseUrl(baseUrl);
      if (!url && !base64) {
        throw new Error("Provide either url or base64");
      }
      const res = await fetch(`${target}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ filename, url, base64 }),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Upload failed: HTTP ${res.status} ${text}`);
      }
      return {
        content: [{ type: "text", text }],
      };
    },
  );

  server.tool(
    "cloud_pc_list_uploads",
    "List files currently stored in /home/container/tmp/uploads on the Nodaroo Cloud PC",
    {
      baseUrl: z
        .string()
        .url()
        .optional()
        .describe("Optional Cloud PC base URL override"),
    },
    async ({ baseUrl }) => {
      const target = getCloudPcBaseUrl(baseUrl);
      const res = await fetch(`${target}/uploads`, {
        signal: AbortSignal.timeout(10000),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`List uploads failed: HTTP ${res.status} ${text}`);
      }
      return {
        content: [{ type: "text", text }],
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
    "Invoke a Playwright browser tool on the Nodaroo Cloud PC MCP server (reuses session and auto-recovers profile lock)",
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

      if (name === "browser_close") {
        await closeRemoteSession(target);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                closed: true,
                message: "Closed active Cloud PC browser session.",
              }),
            },
          ],
        };
      }

      try {
        let data = await callRemoteMcp(target, "tools/call", {
          name,
          arguments: args,
        });

        if (isProfileLockError(data)) {
          await closeRemoteSession(target);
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
        await closeRemoteSession(target);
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
