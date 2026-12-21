import { describe, expect, it } from "vitest";
import { Match } from "aws-cdk-lib/assertions";
import { loadTenants } from "../lib/config.js";
import { CONSOLE_USER_SECRET_PREFIX } from "../lib/console-hosting.js";
import { REQUIRED_SCOPE } from "../lib/risk-monitor-stack.js";
import { actionsOf, statementsForRole, synthApp } from "./helpers.js";

const tenants = loadTenants().map((t) => t.tenant_id);
const json = (v: unknown) => JSON.stringify(v);

describe("hosted console", () => {
  const { template } = synthApp();

  it("bucket is private: all public access blocked, owner-enforced, TLS-only policy", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
    });
    const policies = Object.values(template.findResources("AWS::S3::BucketPolicy"));
    const consolePolicy = policies.find((p) => json(p.Properties.Bucket).includes("ConsoleBucket"));
    expect(consolePolicy).toBeDefined();
    const st = consolePolicy!.Properties.PolicyDocument.Statement as Array<Record<string, unknown>>;
    expect(st.some((s) => s.Effect === "Deny" && json(s.Condition).includes("aws:SecureTransport"))).toBe(true);
    // Reads only by CloudFront (service principal scoped to this distribution), never a public principal.
    const reads = st.filter((s) => s.Effect === "Allow" && json(s.Action).includes("s3:GetObject"));
    expect(reads.length).toBeGreaterThan(0);
    for (const s of reads) {
      expect(s.Principal).toEqual({ Service: "cloudfront.amazonaws.com" });
      expect(json(s.Condition)).toContain("AWS:SourceArn");
    }
    const allows = json(st.filter((s) => s.Effect === "Allow"));
    expect(allows).not.toContain('"Principal":"*"');
    expect(allows).not.toContain('"AWS":"*"');
  });

  it("CloudFront uses an Origin Access Control (no legacy OAI) and redirects HTTP to HTTPS", () => {
    template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: Match.objectLike({ OriginAccessControlOriginType: "s3", SigningBehavior: "always", SigningProtocol: "sigv4" }),
    });
    template.resourceCountIs("AWS::CloudFront::CloudFrontOriginAccessIdentity", 0);
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: "index.html",
        Origins: [Match.objectLike({ OriginAccessControlId: Match.anyValue(), S3OriginConfig: Match.anyValue() })],
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: "redirect-to-https",
          AllowedMethods: ["GET", "HEAD"],
          ResponseHeadersPolicyId: Match.anyValue(),
        }),
        CustomErrorResponses: Match.arrayWith([
          Match.objectLike({ ErrorCode: 403, ResponseCode: 200, ResponsePagePath: "/index.html" }),
          Match.objectLike({ ErrorCode: 404, ResponseCode: 200, ResponsePagePath: "/index.html" }),
        ]),
      }),
    });
  });

  it("security headers: CSP limited to self, the API and the Cognito domain; HSTS; DENY framing", () => {
    const [policy] = Object.values(template.findResources("AWS::CloudFront::ResponseHeadersPolicy"));
    const cfg = policy!.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig;
    expect(cfg.FrameOptions.FrameOption).toBe("DENY");
    expect(cfg.StrictTransportSecurity.AccessControlMaxAgeSec).toBeGreaterThanOrEqual(31536000);
    expect(cfg.ReferrerPolicy.ReferrerPolicy).toBe("no-referrer");
    const csp = json(cfg.ContentSecurityPolicy.ContentSecurityPolicy);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain(".execute-api.");
    expect(csp).toContain(".amazoncognito.com");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toMatch(/[\s:]\*/);
  });

  it("console app client is public (no secret) with the authorization-code flow only", () => {
    const clients = Object.values(template.findResources("AWS::Cognito::UserPoolClient", { Properties: { GenerateSecret: false } }));
    expect(clients).toHaveLength(1);
    const p = clients[0]!.Properties;
    expect(p.AllowedOAuthFlows).toEqual(["code"]);
    expect(p.AllowedOAuthFlowsUserPoolClient).toBe(true);
    expect(p.ExplicitAuthFlows).toEqual(["ALLOW_REFRESH_TOKEN_AUTH"]); // no password / SRP / custom auth
    expect(p.SupportedIdentityProviders).toEqual(["COGNITO"]);
    expect(p.AllowedOAuthScopes).toHaveLength(2);
    expect(p.AllowedOAuthScopes).toContain("openid");
    expect(json(p.AllowedOAuthScopes[1])).toContain(`/${REQUIRED_SCOPE.split("/")[1]}`);
    // Callback / logout: this distribution's HTTPS origin only.
    for (const urls of [p.CallbackURLs, p.LogoutURLs]) {
      expect(urls).toHaveLength(1);
      expect(json(urls[0])).toContain("https://");
      expect(json(urls[0])).toContain("ConsoleDistribution");
    }
  });

  it("API CORS: preflight and gateway error responses allow only the CloudFront origin", () => {
    const options = Object.values(template.findResources("AWS::ApiGateway::Method", { Properties: { HttpMethod: "OPTIONS" } }));
    expect(options).toHaveLength(1);
    expect(options[0]!.Properties.AuthorizationType).toBe("NONE");
    const params = options[0]!.Properties.Integration.IntegrationResponses[0].ResponseParameters;
    const allowOrigin = json(params["method.response.header.Access-Control-Allow-Origin"]);
    expect(allowOrigin).toContain("ConsoleDistribution");
    expect(allowOrigin).not.toContain("*");
    expect(params["method.response.header.Access-Control-Allow-Headers"]).toContain("authorization");
    for (const type of ["DEFAULT_4XX", "DEFAULT_5XX"]) {
      const [gr] = Object.values(template.findResources("AWS::ApiGateway::GatewayResponse", { Properties: { ResponseType: type } }));
      const v = json(gr!.Properties.ResponseParameters["gatewayresponse.header.Access-Control-Allow-Origin"]);
      expect(v).toContain("ConsoleDistribution");
      expect(v).not.toContain("*");
    }
  });

  it("adapter and fallback learn the console client id (group-based tenant) and the CORS origin", () => {
    const fnsIn = (t: typeof template) =>
      Object.values(
        t.findResources("AWS::Lambda::Function", {
          Properties: { Environment: { Variables: Match.objectLike({ INVOKE_MODE: "agentcore" }) } },
        }),
      );
    expect(fnsIn(template)).toHaveLength(1); // adapter only: the Function URL fallback is opt-in
    const fns = fnsIn(synthApp({ functionUrl: true }).template);
    expect(fns).toHaveLength(2);
    for (const fn of fns) {
      const env = fn.Properties.Environment.Variables;
      expect(json(env.CONSOLE_CLIENT_IDS)).toContain("ConsoleClient");
      expect(json(env.CORS_ALLOWED_ORIGINS)).toContain("ConsoleDistribution");
      expect(json(env.COGNITO_CLIENT_IDS)).not.toContain("ConsoleClient"); // machine allowlist unchanged
    }
  });

  it("one tenant-<id> group and one demo user per tenant; passwords only in Secrets Manager", () => {
    for (const t of tenants) {
      template.hasResourceProperties("AWS::Cognito::UserPoolGroup", { GroupName: `tenant-${t}` });
      template.hasResourceProperties("AWS::SecretsManager::Secret", {
        Name: `${CONSOLE_USER_SECRET_PREFIX}${t}`,
        GenerateSecretString: Match.objectLike({ GenerateStringKey: "password", RequireEachIncludedType: true }),
      });
      template.hasResourceProperties("Custom::ConsoleDemoUser", {
        Username: `demo-${t}`,
        GroupName: `tenant-${t}`,
        SecretArn: Match.anyValue(),
      });
    }
    template.resourceCountIs("AWS::Cognito::UserPoolGroup", tenants.length);
    // No password value in the template.
    for (const r of Object.values(template.findResources("Custom::ConsoleDemoUser"))) {
      expect(Object.keys(r.Properties)).not.toContain("Password");
    }
    const st = statementsForRole(template, "ConsoleDemoUserFn");
    const idp = st.find((s) => actionsOf(s).includes("cognito-idp:AdminCreateUser"));
    expect(json(idp!.Resource)).toContain("UserPool");
    expect(json(idp!.Resource)).not.toContain('"*"');
  });

  it("deploys the bundle plus a generated config.json (no environment baked into the bundle)", () => {
    template.hasResourceProperties("Custom::CDKBucketDeployment", {
      Prune: false,
      SystemMetadata: { "cache-control": "no-cache" },
      DistributionPaths: Match.arrayWith(["/index.html", "/config.json"]),
      SourceMarkers: Match.arrayWith([Match.objectLike({})]),
    });
    template.hasResourceProperties("Custom::CDKBucketDeployment", {
      Prune: true,
      Exclude: ["index.html", "config.json"],
    });
  });
});
