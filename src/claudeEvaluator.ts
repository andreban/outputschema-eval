/**
 * Copyright 2026 Andre Cipriani Bandarra
 * SPDX-License-Identifier: Apache-2.0
 */

import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { SYSTEM_PROMPT, mapSchemaFileToTools, summarizeSuiteResults } from "./evaluator.js";
import { MockResolver } from "./mockResolver.js";
import { evaluateExecutionTrajectory } from "./trajectory.js";
import {
  CaseRunResult,
  EvalCase,
  EvalCategory,
  EvalMessage,
  SuiteEvalSummary,
  Tool,
  ToolCall,
  ToolsSchemaFile,
  TrajectoryStepRecord,
} from "./types.js";

const MCP_SERVER_NAME = "page";
const MCP_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

/**
 * The Claude Code / Agent SDK does not forward an MCP tool's `outputSchema` to the
 * model (the model only sees name, description and input schema), and the in-process
 * `tool()` helper cannot even declare one. The closest faithful alternative is to
 * append the schema to the tool description, which is what this does.
 */
export function describeToolWithOutputSchema(t: Tool): string {
  if (!t.outputSchema) return t.description;
  return `${t.description}\n\nOutput schema (JSON Schema): ${JSON.stringify(t.outputSchema)}`;
}

/** Converts a tool's JSON Schema `inputSchema` into the zod raw shape `tool()` expects. */
export function inputSchemaToZodShape(schema: Record<string, unknown>): z.ZodRawShape {
  const converted = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  if (converted instanceof z.ZodObject) {
    return converted.shape as z.ZodRawShape;
  }
  throw new Error("Tool inputSchema must be a JSON Schema of type object");
}

/**
 * The Agent SDK takes a single prompt, so pre-seeded history (including synthetic tool
 * calls and results) is replayed as a transcript. A single user message is passed as is.
 */
export function buildClaudePrompt(messages: EvalMessage[]): string {
  if (messages.length === 1 && messages[0].type === "message") {
    return messages[0].content;
  }
  const lines = messages.map((m) => {
    switch (m.type) {
      case "message":
        return `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`;
      case "functioncall":
        return `Assistant called tool ${m.name} with arguments ${JSON.stringify(m.arguments)}`;
      case "functionresponse":
        return `Tool ${m.name} returned ${JSON.stringify(m.response)}`;
    }
  });
  return [
    "Conversation so far:",
    ...lines,
    "",
    "Continue the conversation: respond to the last user message.",
  ].join("\n");
}

export interface ClaudeEvaluatorOptions {
  model: string;
  runs?: number;
  maxSteps?: number;
  systemPrompt?: string;
}

/**
 * Runs the same eval cases as `GeminiOutputSchemaEvaluator` against Claude through the
 * Claude Agent SDK, which authenticates with the logged-in Claude Code (subscription);
 * no API key is used. Each schema tool becomes a tool of an in-process MCP server that
 * only records the call and returns the case's mocked output.
 */
export class ClaudeOutputSchemaEvaluator {
  private readonly model: string;
  private readonly maxSteps: number;
  private readonly systemPrompt: string;

  constructor(options: ClaudeEvaluatorOptions) {
    this.model = options.model;
    this.maxSteps = options.maxSteps ?? 6;
    this.systemPrompt = options.systemPrompt ?? SYSTEM_PROMPT;
  }

  async runCase(testCase: EvalCase, tools: Tool[], runIndex: number): Promise<CaseRunResult> {
    const category: EvalCategory = testCase.category ?? "control";
    const resolver = new MockResolver(testCase.expectedCall);
    const executedCalls: ToolCall[] = [];
    const steps: TrajectoryStepRecord[] = [];

    const sdkTools: SdkMcpToolDefinition<z.ZodRawShape>[] = tools.map((t) =>
      tool(
        t.functionName,
        describeToolWithOutputSchema(t),
        inputSchemaToZodShape(t.parameters),
        async (args) => {
          const result = resolver.resolve(t.functionName, args as Record<string, unknown>);
          executedCalls.push({
            functionName: t.functionName,
            args: (args as Record<string, unknown>) ?? {},
            result,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      ),
    );
    const server = createSdkMcpServer({ name: MCP_SERVER_NAME, tools: sdkTools });

    try {
      const env: Record<string, string | undefined> = { ...process.env };
      // Force subscription auth: never fall back to an API key.
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;

      const stream = query({
        prompt: buildClaudePrompt(testCase.messages),
        options: {
          model: this.model,
          systemPrompt: this.systemPrompt,
          mcpServers: { [MCP_SERVER_NAME]: server },
          // Only the schema tools exist: all built-in tools (Bash, Read, ...) are removed.
          tools: [],
          allowedTools: tools.map((t) => `${MCP_PREFIX}${t.functionName}`),
          settingSources: [],
          maxTurns: this.maxSteps,
          persistSession: false,
          env,
        },
      });

      // One step per assistant API message. A tool handler runs only after its assistant
      // message has been yielded, so results are filled in once the stream has ended.
      const stepsByMessageId = new Map<string, TrajectoryStepRecord>();
      const stepCalls: ToolCall[] = [];
      let fatal: string | undefined;
      for await (const msg of stream) {
        if (msg.type === "assistant") {
          const id = msg.message.id;
          let step = stepsByMessageId.get(id);
          if (!step) {
            step = { stepNumber: stepsByMessageId.size + 1, toolCalls: [] };
            stepsByMessageId.set(id, step);
            steps.push(step);
          }
          for (const block of msg.message.content) {
            if (block.type === "text" && block.text) {
              step.text = (step.text ?? "") + block.text;
            } else if (block.type === "tool_use" && block.name.startsWith(MCP_PREFIX)) {
              const call: ToolCall = {
                functionName: block.name.slice(MCP_PREFIX.length),
                args: (block.input as Record<string, unknown>) ?? {},
              };
              step.toolCalls.push(call);
              stepCalls.push(call);
            }
          }
        } else if (msg.type === "result" && msg.subtype !== "success") {
          // error_max_turns just ends the case like maxSteps does for Gemini.
          if (msg.subtype !== "error_max_turns") fatal = `Claude run failed: ${msg.subtype}`;
        } else if (msg.type === "result" && msg.is_error) {
          fatal = `Claude run failed: ${msg.result}`;
        }
      }
      if (fatal) throw new Error(fatal);
      attachToolResults(stepCalls, executedCalls);

      const trajectoryResults = evaluateExecutionTrajectory(testCase.expectedCall, executedCalls);
      const stepsTotal = trajectoryResults.length;
      const stepsPassed = trajectoryResults.filter((t) => t.outcome === "pass").length;
      return {
        testName: testCase.name,
        category,
        runIndex,
        passed: stepsTotal === 0 ? true : stepsPassed === stepsTotal,
        stepsPassed,
        stepsTotal,
        executedCalls,
        trajectoryResults,
        steps,
      };
    } catch (err) {
      return {
        testName: testCase.name,
        category,
        runIndex,
        passed: false,
        stepsPassed: 0,
        stepsTotal: testCase.expectedCall?.length ?? 1,
        executedCalls,
        trajectoryResults: [],
        steps,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async runSuite(
    schemaFilePath: string,
    schemaFile: ToolsSchemaFile,
    evalCases: EvalCase[],
    runs: number = 1,
    onCaseComplete?: (result: CaseRunResult, index: number, total: number) => void,
  ): Promise<SuiteEvalSummary> {
    const tools = mapSchemaFileToTools(schemaFile);
    const hasOutputSchema = tools.some((t) => t.outputSchema != null);
    const results: CaseRunResult[] = [];
    const total = evalCases.length * runs;
    let idx = 0;
    for (let r = 1; r <= runs; r++) {
      for (const testCase of evalCases) {
        idx++;
        const res = await this.runCase(testCase, tools, r);
        results.push(res);
        onCaseComplete?.(res, idx, total);
      }
    }
    const summary = summarizeSuiteResults(schemaFilePath, hasOutputSchema, this.model, runs, results);
    summary.provider = "claude";
    summary.outputSchemaMode = hasOutputSchema ? "description" : "none";
    return summary;
  }
}

/**
 * Fills in `result` on the tool calls of the step records from the handler records. Each call takes
 * the first unpaired handler record with the same name and arguments, since parallel tool calls may
 * run in any order; a call with no handler record keeps no result.
 */
export function attachToolResults(stepCalls: ToolCall[], executedCalls: ToolCall[]): void {
  const unpaired = [...executedCalls];
  for (const call of stepCalls) {
    const at = unpaired.findIndex(
      (e) => e.functionName === call.functionName && stableJson(e.args) === stableJson(call.args),
    );
    if (at >= 0) call.result = unpaired.splice(at, 1)[0].result;
  }
}

/** JSON with object keys sorted, so the same arguments compare equal whatever their key order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}
