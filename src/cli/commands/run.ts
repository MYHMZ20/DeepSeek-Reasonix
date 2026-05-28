import type { WriteStream } from "node:fs";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import {
  bridgeEndpointEnv,
  defaultConfigPath,
  isPlausibleKey,
  loadApiKey,
  loadEndpoint,
  loadToolRateLimit,
  normalizeMcpConfig,
  readConfig,
  saveApiKey,
} from "../../config.js";
import { loadDotenv } from "../../env.js";
import { t } from "../../i18n/index.js";
import { CacheFirstLoop, DeepSeekClient, ImmutablePrefix } from "../../index.js";
import { McpClient } from "../../mcp/client.js";
import { preflightStdioSpec } from "../../mcp/preflight.js";
import { bridgeMcpTools } from "../../mcp/registry.js";
import { buildTransportFromSpec } from "../../mcp/transport-from-spec.js";
import { appendUsage } from "../../telemetry/usage.js";
import { ToolRegistry } from "../../tools.js";
import { openTranscriptFile, recordFromLoopEvent, writeRecord } from "../../transcript/log.js";
import { formatMcpLifecycleEvent } from "../ui/mcp-lifecycle.js";
import { formatMcpSlowToast } from "../ui/mcp-toast.js";

export type OutputFormat = "text" | "stream-json";

export interface RunOptions {
  task: string;
  model: string;
  system: string;
  budgetUsd?: number;
  /** JSONL transcript path — lets `reasonix replay` / `diff` audit this run. */
  transcript?: string;
  /** Zero or more MCP server specs. Each: `"name=cmd args..."` or `"cmd args..."`. */
  mcp?: string[];
  /** Global prefix — only honored when a single anonymous server is given. */
  mcpPrefix?: string;
  /** Output format: "text" (default) for human-readable, "stream-json" for NDJSON events. */
  outputFormat?: OutputFormat;
}

async function ensureApiKey(): Promise<string> {
  const existing = loadApiKey();
  if (existing) return existing;

  if (!stdin.isTTY) {
    process.stderr.write(t("run.missingApiKey"));
    process.exit(1);
  }

  process.stdout.write(
    "DeepSeek API key not configured.\nGet one at https://platform.deepseek.com/api_keys\n",
  );
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    while (true) {
      const answer = (await rl.question("API key › ")).trim();
      if (!answer) continue;
      if (!isPlausibleKey(answer)) {
        process.stdout.write("Key looks too short. Paste the full token (16+ chars, no spaces).\n");
        continue;
      }
      saveApiKey(answer);
      process.stdout.write(`Saved to ${defaultConfigPath()}\n\n`);
      return answer;
    }
  } finally {
    rl.close();
  }
}

/** Map a LoopEvent to an NDJSON line on stdout for stream-json consumers. */
export function emitStreamJson(ev: import("../../loop/types.js").LoopEvent, model: string): void {
  let out: Record<string, unknown> | null = null;

  switch (ev.role) {
    case "assistant_delta":
      if (ev.content) out = { type: "text", delta: ev.content };
      break;
    case "tool_start":
      out = { type: "tool_start", id: ev.callId, name: ev.toolName };
      break;
    case "tool":
      out = {
        type: "tool_result",
        id: ev.callId,
        name: ev.toolName,
        output: ev.content,
        isError: false,
      };
      break;
    case "error":
      out = { type: "error", message: ev.error ?? ev.content ?? "unknown error" };
      break;
    case "done":
      out = { type: "done" };
      break;
    case "assistant_final":
      if (ev.stats?.usage) {
        out = {
          type: "usage",
          model: ev.stats.model ?? model,
          inputTokens: ev.stats.usage.promptTokens,
          outputTokens: ev.stats.usage.completionTokens,
          costUsd: ev.stats.cost,
        };
      }
      break;
    case "warning":
      out = { type: "warning", message: ev.content, severity: ev.severity ?? "low" };
      break;
    // tool_call_delta, status, steer — skip for stream-json (internal/bursty)
  }

  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
}

export async function runCommand(opts: RunOptions): Promise<void> {
  loadDotenv();
  await ensureApiKey();
  bridgeEndpointEnv();

  // Optional MCP setup — mirrors chat's flow. Must happen before loop
  // construction so the tools make it into the prefix.
  const cfg = readConfig();
  const normalizedSpecs = normalizeMcpConfig(
    cfg,
    opts.mcp && opts.mcp.length > 0 ? opts.mcp : undefined,
  );
  const clients: McpClient[] = [];
  let tools: ToolRegistry | undefined;
  let successCount = 0;
  const workspaceDir = process.cwd();
  if (normalizedSpecs.length > 0) {
    tools = new ToolRegistry({ rateLimit: loadToolRateLimit() });
    for (const spec of normalizedSpecs) {
      let label = "anon";
      let mcp: McpClient | undefined;
      try {
        label = spec.name ?? "anon";
        if (spec.disabled) {
          process.stderr.write(`${formatMcpLifecycleEvent({ state: "disabled", name: label })}\n`);
          continue;
        }
        process.stderr.write(`${formatMcpLifecycleEvent({ state: "handshake", name: label })}\n`);
        const t0 = Date.now();
        const prefix = spec.name
          ? `${spec.name}_`
          : normalizedSpecs.length === 1 && opts.mcpPrefix
            ? opts.mcpPrefix
            : "";
        if (spec.transport === "stdio") preflightStdioSpec(spec);
        const transport = buildTransportFromSpec(spec, { cwd: workspaceDir });
        mcp = new McpClient({ transport, workspaceDir, requestTimeoutMs: spec.requestTimeoutMs });
        await mcp.initialize();
        const bridge = await bridgeMcpTools(mcp, {
          registry: tools,
          namePrefix: prefix,
          serverName: label,
          onSlow: (info) =>
            process.stderr.write(
              `${formatMcpSlowToast({ name: info.serverName, p95Ms: info.p95Ms, sampleSize: info.sampleSize })}\n`,
            ),
        });
        process.stderr.write(
          `${formatMcpLifecycleEvent({
            state: "connected",
            name: label,
            tools: bridge.registeredNames.length,
            ms: Date.now() - t0,
          })}\n`,
        );
        clients.push(mcp);
        successCount++;
      } catch (err) {
        // Non-fatal — skip and continue, same as `reasonix chat`. A
        // one-shot `run` invocation with a broken MCP server otherwise
        // fails the whole run over a side-concern tool the task might
        // not even touch.
        await mcp?.close().catch(() => undefined);
        process.stderr.write(
          `${formatMcpLifecycleEvent({ state: "failed", name: label, reason: (err as Error).message })}\n  ${t("mcpLifecycle.failedSetupConfigHint")}\n`,
        );
      }
    }
    if (successCount === 0) tools = undefined;
  }

  const ep = loadEndpoint();
  const client = new DeepSeekClient({ apiKey: ep.apiKey, baseUrl: ep.baseUrl });
  const prefix = new ImmutablePrefix({
    system: opts.system,
    toolSpecs: tools?.specs(),
  });
  const loop = new CacheFirstLoop({
    client,
    prefix,
    tools,
    model: opts.model,
    budgetUsd: opts.budgetUsd,
  });
  const prefixHash = prefix.fingerprint;

  let transcriptStream: WriteStream | null = null;
  if (opts.transcript) {
    transcriptStream = openTranscriptFile(opts.transcript, {
      version: 1,
      source: "reasonix run",
      model: opts.model,
      startedAt: new Date().toISOString(),
    });
    // Also persist the user turn itself (the loop's event stream starts with
    // assistant output, not the prompt we're about to send).
    writeRecord(transcriptStream, {
      ts: new Date().toISOString(),
      turn: 1,
      role: "user",
      content: opts.task,
    });
  }

  const streamJson = opts.outputFormat === "stream-json";

  try {
    for await (const ev of loop.step(opts.task)) {
      if (streamJson) {
        emitStreamJson(ev, opts.model);
      } else {
        if (ev.role === "assistant_delta" && ev.content) process.stdout.write(ev.content);
        if (ev.role === "tool") process.stdout.write(`\n[tool ${ev.toolName}] ${ev.content}\n`);
        if (ev.role === "error") process.stderr.write(`\n[error] ${ev.error}\n`);
        if (ev.role === "done") process.stdout.write("\n");
      }
      if (ev.role === "assistant_final" && ev.stats?.usage) {
        appendUsage({ session: null, model: ev.stats.model, usage: ev.stats.usage });
      }
      // Persist every non-streaming event — deltas would flood the file and
      // aren't useful for replay (replay renders final content, not keystrokes).
      if (transcriptStream && ev.role !== "assistant_delta") {
        writeRecord(transcriptStream, recordFromLoopEvent(ev, { model: opts.model, prefixHash }));
      }
    }
  } finally {
    transcriptStream?.end();
  }

  if (!streamJson) {
    const s = loop.stats.summary();
    process.stdout.write(
      `\n— turns:${s.turns} cache:${(s.cacheHitRatio * 100).toFixed(1)}% ` +
        `cost:$${s.totalCostUsd.toFixed(6)} save-vs-claude:${s.savingsVsClaudePct.toFixed(1)}%\n`,
    );
    if (opts.transcript) {
      process.stdout.write(`\ntranscript: ${opts.transcript}\n`);
      process.stdout.write(`  → npx reasonix replay ${opts.transcript}\n`);
    }
  }

  for (const c of clients) await c.close();
}
