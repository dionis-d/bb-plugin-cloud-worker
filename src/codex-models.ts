import type { PluginProviderFallbackModel } from "@get-bb/plugin-sdk";
import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import type { EffortLevel } from "./cloud.ts";

interface CodexCloudModelSpec {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: EffortLevel;
}

const CODEX_REASONING_EFFORTS: readonly {
  reasoningEffort: EffortLevel;
  description: string;
}[] = [
  { reasoningEffort: "low", description: "Low reasoning effort" },
  { reasoningEffort: "medium", description: "Medium reasoning effort" },
  { reasoningEffort: "high", description: "High reasoning effort" },
  { reasoningEffort: "xhigh", description: "Extra high reasoning effort" },
  { reasoningEffort: "max", description: "Maximum reasoning effort" },
];

const CODEX_CLOUD_MODEL_SPECS: readonly CodexCloudModelSpec[] = [
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    description: "Fast balanced Codex Cloud model for standard checks and fixes.",
    isDefault: true,
    defaultReasoningEffort: "medium",
  },
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    description: "Flagship Codex Cloud model for complex debugging and refactors.",
    isDefault: false,
    defaultReasoningEffort: "high",
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    description: "High-capability Codex Cloud model for multi-file engineering work.",
    isDefault: false,
    defaultReasoningEffort: "high",
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    description: "Previous-generation Sol model on Codex Cloud.",
    isDefault: false,
    defaultReasoningEffort: "medium",
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    description: "Lightweight fast Codex Cloud model for quick tasks.",
    isDefault: false,
    defaultReasoningEffort: "low",
  },
];

export const CODEX_CLOUD_MODELS: AvailableModel[] = CODEX_CLOUD_MODEL_SPECS.map(
  (spec) => ({
    id: spec.id,
    model: spec.id,
    displayName: spec.displayName,
    description: spec.description,
    isDefault: spec.isDefault,
    defaultReasoningEffort: spec.defaultReasoningEffort,
    reasoningDiscovery: "known",
    supportedReasoningEfforts: CODEX_REASONING_EFFORTS.map((entry) => ({
      ...entry,
    })),
  }),
);

export const CODEX_CLOUD_FALLBACK_MODELS: PluginProviderFallbackModel[] =
  CODEX_CLOUD_MODEL_SPECS.map((spec) => ({
    id: spec.id,
    displayName: spec.displayName,
    description: spec.description,
    isDefault: spec.isDefault,
    defaultReasoningEffort: spec.defaultReasoningEffort,
    supportedReasoningEfforts: CODEX_REASONING_EFFORTS.map((entry) => ({
      ...entry,
    })),
  }));
