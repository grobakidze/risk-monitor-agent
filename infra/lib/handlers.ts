/**
 * Lambda handlers owned by Agent C (packages/api, packages/mock-webhook), bundled with esbuild.
 * With `-c stubHandlers=true` they're replaced by inline stubs, so synth and tests work before that code exists.
 */
import path from "node:path";
import { Duration } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import type { Construct } from "constructs";
import { REPO_ROOT, fileExists } from "./config.js";

export const HANDLER_ENTRIES = {
  apiGateway: "packages/api/src/lambda.ts",
  functionUrl: "packages/api/src/function-url.ts",
  mockWebhook: "packages/mock-webhook/src/lambda.ts",
  historyTool: "packages/mcp-history/src/lambda.ts",
} as const;

export interface HandlerProps {
  entry: string; // repo-relative
  stub: boolean;
  description: string;
  timeout: Duration;
  memorySize?: number;
  environment: Record<string, string>;
}

const STUB_CODE = `exports.handler = async (event) => {
  console.log(JSON.stringify({ stub: true, event }));
  return { statusCode: 501, headers: { "content-type": "application/json" },
    body: JSON.stringify({ error: { code: "internal", message: "stub handler: deploy without -c stubHandlers=true" } }) };
};`;

export function createHandler(scope: Construct, id: string, props: HandlerProps): lambda.Function {
  const common = {
    description: props.description,
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    timeout: props.timeout,
    memorySize: props.memorySize ?? 512,
    environment: { NODE_OPTIONS: "--enable-source-maps", ...props.environment },
    tracing: lambda.Tracing.ACTIVE,
  };

  if (props.stub) {
    return new lambda.Function(scope, id, {
      ...common,
      handler: "index.handler",
      code: lambda.Code.fromInline(STUB_CODE),
    });
  }

  const entry = path.join(REPO_ROOT, props.entry);
  if (!fileExists(entry)) {
    throw new Error(
      `Lambda entry ${props.entry} not found. Merge packages/api + packages/mock-webhook first, ` +
        `or synth with -c stubHandlers=true (or -c fullStack=false for the walking skeleton).`,
    );
  }
  return new NodejsFunction(scope, id, {
    ...common,
    entry,
    handler: "handler",
    projectRoot: REPO_ROOT,
    depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
    bundling: {
      format: OutputFormat.ESM,
      target: "node22",
      minify: true,
      sourceMap: true,
      mainFields: ["module", "main"],
      // ESM bundles: give CommonJS dependencies a working `require`.
      banner: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);",
      // Bundle the AWS SDK: the runtime-provided SDK may predate @aws-sdk/client-bedrock-agentcore.
      bundleAwsSDK: true,
    },
  });
}
