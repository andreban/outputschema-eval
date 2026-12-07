/**
 * Copyright 2026 Andre Cipriani Bandarra
 * SPDX-License-Identifier: Apache-2.0
 */

import { ClaudeOutputSchemaEvaluator } from "./claudeEvaluator.js";
import { GeminiOutputSchemaEvaluator } from "./evaluator.js";
import { CaseRunResult, EvalCase, Provider, SuiteEvalSummary, ToolsSchemaFile } from "./types.js";

export interface SuiteEvaluator {
  runSuite(
    schemaFilePath: string,
    schemaFile: ToolsSchemaFile,
    evalCases: EvalCase[],
    runs?: number,
    onCaseComplete?: (result: CaseRunResult, index: number, total: number) => void,
  ): Promise<SuiteEvalSummary>;
}

export const DEFAULT_MODELS: Record<Provider, string> = {
  gemini: "gemini-3-flash-preview",
  claude: "claude-haiku-4-5",
};

export function parseProvider(value: string | undefined): Provider {
  const p = value ?? "gemini";
  if (p !== "gemini" && p !== "claude") {
    throw new Error(`Unknown --provider "${p}" (expected "gemini" or "claude")`);
  }
  return p;
}

/**
 * Builds the evaluator for a provider. `gemini` needs an API key (`resolveApiKey`);
 * `claude` uses the logged-in Claude Code subscription and needs no key.
 */
export function createEvaluator(
  provider: Provider,
  options: { model?: string; runs: number; maxSteps: number },
  resolveGeminiKey: () => string,
): { evaluator: SuiteEvaluator; model: string } {
  const model = options.model || DEFAULT_MODELS[provider];
  if (provider === "claude") {
    return { evaluator: new ClaudeOutputSchemaEvaluator({ ...options, model }), model };
  }
  return {
    evaluator: new GeminiOutputSchemaEvaluator({ ...options, model, apiKey: resolveGeminiKey() }),
    model,
  };
}
