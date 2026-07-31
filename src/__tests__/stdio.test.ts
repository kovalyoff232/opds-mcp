import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface LegacyResponse {
  result?: {
    protocolVersion?: string;
    tools?: Array<{ name: string }>;
  };
  error?: unknown;
}

async function nextLegacyResponse(iterator: AsyncIterator<string>): Promise<LegacyResponse> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    const next = await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Timed out waiting for legacy stdio response")), 5_000);
      }),
    ]);
    if (next.done) throw new Error("Legacy stdio server closed before responding");
    return JSON.parse(next.value) as LegacyResponse;
  } finally {
    clearTimeout(timeout);
  }
}

describe("opds-mcp stdio entrypoint", () => {
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
  });

  it("serves the generic tool surface to a v2 client in a child process", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", path.join(projectRoot, "src/index.ts")],
      cwd: projectRoot,
      stderr: "pipe",
    });
    client = new Client({ name: "stdio-test-client", version: "0.0.0" });

    await client.connect(transport);
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "opds_browse",
      "opds_download",
      "opds_get_entry",
      "opds_search",
    ]);
  }, 15_000);

  it("serves a 2025-era client over the same stdio entrypoint", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(projectRoot, "src/index.ts")], {
      cwd: projectRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    const send = async (message: object): Promise<LegacyResponse> => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return nextLegacyResponse(iterator);
    };

    try {
      const initialized = await send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "legacy-stdio-test", version: "0.0.0" },
        },
      });
      expect(initialized.error).toBeUndefined();
      expect(initialized.result?.protocolVersion).toBe("2025-06-18");

      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const tools = await send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      expect(tools.error).toBeUndefined();
      expect(tools.result?.tools?.map((tool) => tool.name).sort()).toEqual([
        "opds_browse",
        "opds_download",
        "opds_get_entry",
        "opds_search",
      ]);
    } finally {
      child.stdin.end();
      lines.close();
      if (child.exitCode === null) {
        child.kill();
        await once(child, "exit");
      }
    }
  }, 15_000);
});
