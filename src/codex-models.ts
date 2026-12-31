import type { PluginProviderFallbackModel } from "@get-bb/plugin-sdk";
import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import {
  DEFAULT_CLOUD_WORKER_SETTINGS,
  validateEffort,
  validateModel,
  type EffortLevel,
} from "./cloud.ts";

export interface CodexCloudModelCatalogOptions {
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  extraModels?: readonly string[];
}

interface CodexCloudModelSpec {
  id: string;
  displayName: string;
  description: string;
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
    defaultReasoningEffort: "medium",
  },
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    description: "Flagship Codex Cloud model for complex debugging and refactors.",
    defaultReasoningEffort: "high",
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    description: "High-capability Codex Cloud model for multi-file engineering work.",
    defaultReasoningEffort: "high",
  },
  {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1-Terra",
    description: "Specialized Codex Cloud model for structured coding tasks.",
    defaultReasoningEffort: "high",
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    description: "Previous-generation Sol model on Codex Cloud.",
    defaultReasoningEffort: "medium",
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6-Astra",
    description: "Earlier-generation Astra model on Codex Cloud.",
    defaultReasoningEffort: "high",
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    description: "Lightweight fast Codex Cloud model for quick tasks.",
    defaultReasoningEffort: "low",
  },
];

function tryValidModel(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    return validateModel(trimmed);
  } catch {
    return null;
  }
}

function tryValidEffort(raw: string | undefined): EffortLevel | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    return validateEffort(trimmed);
  } catch {
    return null;
  }
}

function resolveCatalogSpecs(
  options?: CodexCloudModelCatalogOptions,
): Array<CodexCloudModelSpec & { isDefault: boolean }> {
  const validDefaultModel = tryValidModel(options?.defaultModel);
  const validDefaultEffort = tryValidEffort(options?.defaultEffort);
  const defaultId =
    validDefaultModel ?? DEFAULT_CLOUD_WORKER_SETTINGS.codexStandardModel;

  const seen = new Set<string>();
  const specs: CodexCloudModelSpec[] = [];

  for (const spec of CODEX_CLOUD_MODEL_SPECS) {
    seen.add(spec.id);
    specs.push(spec);
  }

  const customCandidates = [
    ...(validDefaultModel ? [validDefaultModel] : []),
    ...(options?.extraModels ?? []),
  ];
  for (const candidate of customCandidates) {
    const valid = tryValidModel(candidate);
    if (!valid || seen.has(valid)) continue;
    seen.add(valid);
    specs.push({
      id: valid,
      displayName: valid,
      description: "Custom Codex Cloud model.",
      defaultReasoningEffort: "medium",
    });
  }

  return specs.map((spec) => {
    const isDefault = spec.id === defaultId;
    return {
      ...spec,
      isDefault,
      defaultReasoningEffort:
        isDefault && validDefaultEffort
          ? validDefaultEffort
          : spec.defaultReasoningEffort,
    };
  });
}

export function createCustomCodexCloudModel(id: string): AvailableModel {
  const validId = validateModel(id.trim());
  return {
    id: validId,
    model: validId,
    displayName: validId,
    description: "Custom Codex Cloud model.",
    isDefault: false,
    defaultReasoningEffort: "medium",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: CODEX_REASONING_EFFORTS.map((entry) => ({
      ...entry,
    })),
  };
}

export function buildCodexCloudModels(
  options?: CodexCloudModelCatalogOptions,
): AvailableModel[] {
  return resolveCatalogSpecs(options).map((spec) => ({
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
  }));
}

export function buildCodexCloudFallbackModels(
  options?: CodexCloudModelCatalogOptions,
): PluginProviderFallbackModel[] {
  return resolveCatalogSpecs(options).map((spec) => ({
    id: spec.id,
    displayName: spec.displayName,
    description: spec.description,
    isDefault: spec.isDefault,
    defaultReasoningEffort: spec.defaultReasoningEffort,
    supportedReasoningEfforts: CODEX_REASONING_EFFORTS.map((entry) => ({
      ...entry,
    })),
  }));
}

export const CODEX_CLOUD_MODELS: AvailableModel[] = buildCodexCloudModels();

export const CODEX_CLOUD_FALLBACK_MODELS: PluginProviderFallbackModel[] =
  buildCodexCloudFallbackModels();
