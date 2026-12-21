/**
 * Synth-time configuration: CDK context + repo config files.
 *
 * Everything is context-driven and environment-agnostic, so `cdk synth` works without AWS credentials.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Node } from "constructs";
import {
  AppConfigSchema,
  ReleaseConfigSchema,
  TenantProfileSchema,
  type TenantProfile,
} from "@risk-monitor/contracts";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repo root (infra/lib -> repo). */
export const REPO_ROOT = path.resolve(here, "..", "..");
export const INFRA_ROOT = path.resolve(here, "..");

/** Endpoint names = tenant channel names, so the adapter can use `tenant.channel` as the qualifier. */
export const ENDPOINTS = { stable: "stable", canary: "canary" } as const;

/** Special value: the endpoint follows the newest runtime version created by this deploy. */
export const LATEST = "latest";

const VERSION_RE = /^[1-9]\d{0,4}$/;

export interface ReleasePins {
  /** Always a concrete version number. */
  stable: string;
  /** A version number, or "latest" (= newest runtime version, resolved at deploy time). */
  canary: string;
}

export interface InfraConfig {
  agentImage: "skeleton" | "agent";
  /** false = walking skeleton only (runtime + endpoints + role). */
  fullStack: boolean;
  tracing: boolean;
  /** Deploy the Function URL fallback front door (public URL, no API Gateway throttling). Off by default. */
  functionUrl: boolean;
  /** true = inline Lambda stubs instead of bundling packages/api + packages/mock-webhook. */
  stubHandlers: boolean;
  /** How the agent reaches customer history on AWS: AgentCore Gateway (default) or the embedded MCP server. */
  historyMode: "gateway" | "embedded";
  screenModelId: string;
  reviewModelId: string;
  apiTimeoutMs: number;
  release: ReleasePins;
  tenants: TenantProfile[];
  githubRepo: string;
  githubSubPrefix: string | undefined;
  cdkQualifier: string;
  alarmEmail?: string;
  cognitoDomainPrefix?: string;
  existingOidcProviderArn?: string;
}

function ctx(node: Node, key: string): unknown {
  return node.tryGetContext(key);
}

function ctxString(node: Node, key: string, fallback?: string): string | undefined {
  const v = ctx(node, key);
  if (v === undefined || v === null || v === "") return fallback;
  return String(v);
}

function ctxBool(node: Node, key: string, fallback: boolean): boolean {
  const v = ctx(node, key);
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "boolean") return v;
  const s = String(v).toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  throw new Error(`Context '${key}' must be true|false, got '${String(v)}'`);
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * Release pins from config/release.json, optionally overridden by context
 * (`-c stableVersion=N`, `-c canaryVersion=N|latest`).
 */
export function loadRelease(node: Node, file = path.join(REPO_ROOT, "config", "release.json")): ReleasePins {
  const parsed = ReleaseConfigSchema.parse(readJson(file));
  const stable = ctxString(node, "stableVersion", parsed.stable)!;
  const canary = ctxString(node, "canaryVersion", parsed.canary)!;
  if (!VERSION_RE.test(stable)) {
    throw new Error(`release.stable must be a pinned runtime version (1-99999), got '${stable}'`);
  }
  if (canary !== LATEST && !VERSION_RE.test(canary)) {
    throw new Error(`release.canary must be a runtime version or '${LATEST}', got '${canary}'`);
  }
  return { stable, canary };
}

export function loadTenants(file = path.join(REPO_ROOT, "config", "tenants.local.json")): TenantProfile[] {
  const tenants = TenantProfileSchema.array().min(1).parse(readJson(file));
  const ids = new Set(tenants.map((t) => t.tenant_id));
  if (ids.size !== tenants.length) throw new Error("Duplicate tenant_id in tenants config");
  return tenants;
}

function appDefaults() {
  return AppConfigSchema.parse(readJson(path.join(REPO_ROOT, "config", "defaults.json")));
}

export function loadConfig(node: Node): InfraConfig {
  const agentImage = ctxString(node, "agentImage", "skeleton");
  if (agentImage !== "skeleton" && agentImage !== "agent") {
    throw new Error(`Context 'agentImage' must be skeleton|agent, got '${agentImage}'`);
  }
  const historyMode = ctxString(node, "historyMode", "gateway");
  if (historyMode !== "gateway" && historyMode !== "embedded") {
    throw new Error(`Context 'historyMode' must be gateway|embedded, got '${historyMode}'`);
  }
  const apiTimeoutMs = Number(ctxString(node, "apiTimeoutMs", "29000"));
  if (!Number.isInteger(apiTimeoutMs) || apiTimeoutMs < 1000 || apiTimeoutMs > 300_000) {
    throw new Error(`Context 'apiTimeoutMs' must be an integer in [1000, 300000], got '${apiTimeoutMs}'`);
  }
  return {
    agentImage,
    fullStack: ctxBool(node, "fullStack", true),
    tracing: ctxBool(node, "tracing", false),
    functionUrl: ctxBool(node, "functionUrl", false),
    stubHandlers: ctxBool(node, "stubHandlers", false),
    historyMode,
    // Single source of truth: config/defaults.json (context can override for experiments).
    screenModelId: ctxString(node, "screenModelId", appDefaults().models.screen.model_id)!,
    reviewModelId: ctxString(node, "reviewModelId", appDefaults().models.review.model_id)!,
    apiTimeoutMs,
    release: loadRelease(node),
    tenants: loadTenants(),
    githubRepo: ctxString(node, "githubRepo", "grobakidze/risk-monitor-agent")!,
    githubSubPrefix: ctxString(node, "githubSubPrefix"),
    cdkQualifier: ctxString(node, "cdkQualifier", "hnb659fds")!,
    alarmEmail: ctxString(node, "alarmEmail"),
    cognitoDomainPrefix: ctxString(node, "cognitoDomainPrefix"),
    existingOidcProviderArn: ctxString(node, "existingOidcProviderArn"),
  };
}

/* ------------------------------------------------------------------ */
/* Bedrock model id -> IAM resources                                   */
/* ------------------------------------------------------------------ */

/** Geo prefixes used by cross-region / global inference profiles. Extend the list if AWS adds a geo prefix. */
const PROFILE_PREFIXES = ["global", "us", "us-gov", "eu", "apac", "jp", "au", "ca"];

export interface ModelIdParts {
  /** Inference profile id (e.g. `us.anthropic.claude-sonnet-5-5`), or undefined for a plain foundation model id. */
  profileId?: string;
  /** Underlying foundation model id (e.g. `anthropic.claude-sonnet-5-5`). */
  foundationModelId: string;
  isGlobal: boolean;
}

export function parseModelId(modelId: string): ModelIdParts {
  const dot = modelId.indexOf(".");
  const prefix = dot > 0 ? modelId.slice(0, dot) : "";
  if (PROFILE_PREFIXES.includes(prefix)) {
    return { profileId: modelId, foundationModelId: modelId.slice(dot + 1), isGlobal: prefix === "global" };
  }
  return { foundationModelId: modelId, isGlobal: false };
}

/** Tenant id -> PascalCase for construct ids and output names (`acme-bank` -> `AcmeBank`). */
export function pascal(id: string): string {
  return id
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((s) => s[0]!.toUpperCase() + s.slice(1))
    .join("");
}

export function fileExists(p: string): boolean {
  return existsSync(p);
}
