/**
 * Hosted operator console: the React console (packages/console/dist) on a private S3 bucket behind
 * CloudFront (OAC, HTTPS only, security headers), with real user sign-in through Cognito managed login.
 *
 *   browser ── HTTPS ──> CloudFront ──OAC──> S3 (private: index.html, assets, config.json)
 *      │  authorization code + PKCE (public app client, no secret)
 *      ├──────────────> Cognito managed login (/oauth2/authorize, /oauth2/token)
 *      │  Authorization: Bearer <access token>   (CORS: this distribution's origin only)
 *      └──────────────> API Gateway POST /v1/analyze ──> adapter: tenant = the user's tenant-<id> group
 *
 * Users belong to exactly one tenant through the Cognito group `tenant-<tenant_id>`. One demo user per
 * tenant is created with a generated password kept in Secrets Manager (risk-monitor/console-user/<tenant>);
 * no password is in the repo or the template.
 *
 * The bundle has no environment baked in: config.json (API URL, Cognito domain, client id, region) is
 * generated at deploy time next to index.html.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Annotations, Aws, CfnOutput, CustomResource, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type * as apigw from "aws-cdk-lib/aws-apigateway";
import { ResponseType } from "aws-cdk-lib/aws-apigateway";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as cr from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";
import { API_ENV, CHANNEL_OVERRIDE_HEADER, tenantGroupName, type TenantProfile } from "@risk-monitor/contracts";
import { pascal } from "./config.js";

/** Demo user passwords live at `${CONSOLE_USER_SECRET_PREFIX}<tenant_id>` as {"username","password"}. */
export const CONSOLE_USER_SECRET_PREFIX = "risk-monitor/console-user/";
export const demoUsername = (tenantId: string) => `demo-${tenantId}`;

export interface ConsoleHostingProps {
  userPool: cognito.UserPool;
  domain: cognito.UserPoolDomain;
  resourceServer: cognito.IUserPoolResourceServer;
  scope: cognito.ResourceServerScope;
  api: apigw.RestApi;
  /** Path of the analyze resource on `api`. */
  analyzePath: string;
  tenants: TenantProfile[];
  /** Adapter Lambdas: they learn the console client id (group-based tenant) and the allowed CORS origin. */
  apiHandlers: lambda.Function[];
  /** Built console (vite build output). A placeholder page is deployed if it is missing. */
  assetDir: string;
  /** Create one demo user per tenant (default true). */
  demoUsers?: boolean;
}

export class ConsoleHosting extends Construct {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;
  readonly client: cognito.UserPoolClient;
  /** https://<distribution domain>, the only CORS origin. */
  readonly origin: string;

  constructor(scope: Construct, id: string, props: ConsoleHostingProps) {
    super(scope, id);
    const stack = Stack.of(this);

    /* ---------------- Private bucket ---------------- */
    this.bucket = new s3.Bucket(this, "Bucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Demo environment: tear down cleanly (static build output only).
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    /* ---------------- Security headers ---------------- */
    const apiOrigin = `https://${props.api.restApiId}.execute-api.${Aws.REGION}.${Aws.URL_SUFFIX}`;
    const cognitoOrigin = props.domain.baseUrl();
    const csp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self' ${apiOrigin} ${cognitoOrigin}`,
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "upgrade-insecure-requests",
    ].join("; ");
    const headers = new cloudfront.ResponseHeadersPolicy(this, "SecurityHeaders", {
      comment: "Risk Monitor console: CSP (API + Cognito only), HSTS, no framing, no referrer",
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: csp, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        // The authorization code arrives in the query string: never leak it in a Referer.
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [
          { header: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()", override: true },
          { header: "Cross-Origin-Opener-Policy", value: "same-origin", override: true },
        ],
      },
    });

    /* ---------------- CloudFront (OAC) ---------------- */
    const spaFallback = (httpStatus: number): cloudfront.ErrorResponse => ({
      httpStatus,
      responseHttpStatus: 200,
      responsePagePath: "/index.html",
      ttl: Duration.seconds(0),
    });
    this.distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: "Risk Monitor operator console",
      defaultRootObject: "index.html",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        compress: true,
      },
      // SPA: unknown paths render the app. Without s3:ListBucket a missing key is a 403, not a 404.
      errorResponses: [spaFallback(403), spaFallback(404)],
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });
    this.origin = `https://${this.distribution.distributionDomainName}`;
    const redirectUri = `${this.origin}/`;

    /* ---------------- Cognito: public console client (code + PKCE) ---------------- */
    this.client = props.userPool.addClient("ConsoleClient", {
      userPoolClientName: "risk-monitor-console",
      generateSecret: false, // public SPA client: PKCE instead of a secret
      oAuth: {
        flows: { authorizationCodeGrant: true, implicitCodeGrant: false, clientCredentials: false },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.resourceServer(props.resourceServer, props.scope)],
        callbackUrls: [redirectUri],
        logoutUrls: [redirectUri],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.hours(8),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
    });
    // Sign-in only through managed login (code + PKCE): no direct password/SRP flows on this client.
    // Refresh-token auth cannot be disabled (Cognito requires it); the SPA does not store refresh tokens.
    (this.client.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = ["ALLOW_REFRESH_TOKEN_AUTH"];

    /* ---------------- Adapter: group-based tenant + CORS origin ---------------- */
    for (const fn of props.apiHandlers) {
      fn.addEnvironment(API_ENV.CONSOLE_CLIENT_IDS, this.client.userPoolClientId);
      fn.addEnvironment(API_ENV.CORS_ALLOWED_ORIGINS, this.origin);
    }

    /* ---------------- API Gateway CORS: this origin only ---------------- */
    props.api.root.resourceForPath(props.analyzePath).addCorsPreflight({
      allowOrigins: [this.origin],
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: ["authorization", "content-type", CHANNEL_OVERRIDE_HEADER],
      maxAge: Duration.minutes(10),
    });
    // Authorizer rejections (401/403) and throttling never reach the Lambda: give them the header too,
    // so the browser can read the error instead of reporting an opaque CORS failure.
    const corsResponseHeaders = {
      "Access-Control-Allow-Origin": `'${this.origin}'`,
      Vary: "'Origin'",
    };
    props.api.addGatewayResponse("Default4xxCors", { type: ResponseType.DEFAULT_4XX, responseHeaders: corsResponseHeaders });
    props.api.addGatewayResponse("Default5xxCors", { type: ResponseType.DEFAULT_5XX, responseHeaders: corsResponseHeaders });

    /* ---------------- Tenant groups + demo users ---------------- */
    const groups = new Map<string, cognito.CfnUserPoolGroup>();
    for (const t of props.tenants) {
      groups.set(
        t.tenant_id,
        new cognito.CfnUserPoolGroup(this, `TenantGroup${pascal(t.tenant_id)}`, {
          userPoolId: props.userPool.userPoolId,
          groupName: tenantGroupName(t.tenant_id),
          description: `Console users of tenant ${t.tenant_id} (exactly one tenant group per user)`,
        }),
      );
    }
    const userSecrets = props.demoUsers === false ? [] : this.createDemoUsers(props, groups);

    /* ---------------- Content: bundle + runtime config ---------------- */
    const indexFile = path.join(props.assetDir, "index.html");
    const built = existsSync(indexFile);
    if (!built) {
      Annotations.of(this).addWarning(
        `${props.assetDir} has no index.html: deploying a placeholder page. Run \`npm run build\` before deploying.`,
      );
    }
    const indexHtml = built
      ? readFileSync(indexFile, "utf8")
      : "<!doctype html><title>Risk Monitor console</title><p>Console not built: run npm run build and redeploy.</p>";

    // Hashed assets: long cache. index.html and config.json are deployed separately with no-cache.
    const assets = new s3deploy.BucketDeployment(this, "DeployAssets", {
      destinationBucket: this.bucket,
      sources: built ? [s3deploy.Source.asset(props.assetDir, { exclude: ["index.html", "config.json"] })] : [s3deploy.Source.data("assets/.keep", "")],
      exclude: ["index.html", "config.json"], // also keeps prune away from the files the next deployment owns
      prune: true,
      cacheControl: [s3deploy.CacheControl.fromString("public, max-age=31536000, immutable")],
    });
    const shell = new s3deploy.BucketDeployment(this, "DeployShell", {
      destinationBucket: this.bucket,
      sources: [
        s3deploy.Source.data("index.html", indexHtml),
        s3deploy.Source.jsonData("config.json", {
          mode: "hosted",
          region: Aws.REGION,
          apiUrl: props.api.urlForPath(props.analyzePath),
          cognitoDomain: cognitoOrigin,
          clientId: this.client.userPoolClientId,
          scopes: ["openid", cognito.OAuthScope.resourceServer(props.resourceServer, props.scope).scopeName],
        }),
      ],
      prune: false,
      cacheControl: [s3deploy.CacheControl.fromString("no-cache")],
      distribution: this.distribution,
      distributionPaths: ["/index.html", "/config.json", "/"],
    });
    shell.node.addDependency(assets); // new assets exist before the new index.html points at them

    /* ---------------- Outputs ---------------- */
    new CfnOutput(stack, "ConsoleUrl", { value: redirectUri, description: "Hosted operator console" });
    new CfnOutput(stack, "ConsoleClientId", { value: this.client.userPoolClientId });
    if (userSecrets.length) {
      new CfnOutput(stack, "ConsoleUserSecrets", {
        value: userSecrets.join(","),
        description:
          "Demo user credentials: aws secretsmanager get-secret-value --secret-id <name> --query SecretString --output text",
      });
    }
  }

  private createDemoUsers(props: ConsoleHostingProps, groups: Map<string, cognito.CfnUserPoolGroup>): string[] {
    const fn = new lambda.Function(this, "DemoUserFn", {
      description: "Creates/deletes console demo users (password from Secrets Manager, one tenant group)",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      timeout: Duration.seconds(30),
      code: lambda.Code.fromInline(DEMO_USER_HANDLER),
    });
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminAddUserToGroup",
          "cognito-idp:AdminDeleteUser",
        ],
        resources: [props.userPool.userPoolArn],
      }),
    );
    const provider = new cr.Provider(this, "DemoUserProvider", { onEventHandler: fn });

    return props.tenants.map((t) => {
      const n = pascal(t.tenant_id);
      const username = demoUsername(t.tenant_id);
      const secretName = `${CONSOLE_USER_SECRET_PREFIX}${t.tenant_id}`;
      const secret = new secretsmanager.Secret(this, `UserSecret${n}`, {
        secretName,
        description: `Console demo user for tenant ${t.tenant_id}`,
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username }),
          generateStringKey: "password",
          passwordLength: 24,
          requireEachIncludedType: true, // Cognito default policy: upper, lower, digit, symbol
          excludeCharacters: "\"'`\\/@ ",
        },
        removalPolicy: RemovalPolicy.DESTROY,
      });
      secret.grantRead(fn);
      const user = new CustomResource(this, `DemoUser${n}`, {
        serviceToken: provider.serviceToken,
        resourceType: "Custom::ConsoleDemoUser",
        properties: {
          UserPoolId: props.userPool.userPoolId,
          Username: username,
          GroupName: tenantGroupName(t.tenant_id),
          SecretArn: secret.secretArn,
        },
      });
      user.node.addDependency(groups.get(t.tenant_id)!);
      return secretName;
    });
  }
}

/**
 * Inline (no bundling): the Node.js 22 runtime ships AWS SDK v3. The password is read here, at deploy
 * time, because CloudFormation does not resolve Secrets Manager dynamic references in custom resources.
 */
const DEMO_USER_HANDLER = `
const idp = require("@aws-sdk/client-cognito-identity-provider");
const sm = require("@aws-sdk/client-secrets-manager");
const cognito = new idp.CognitoIdentityProviderClient({});
const secrets = new sm.SecretsManagerClient({});
const ignore = (names) => (e) => { if (!names.includes(e.name)) throw e; };
exports.handler = async (event) => {
  const { UserPoolId, Username, GroupName, SecretArn } = event.ResourceProperties;
  if (event.RequestType === "Delete") {
    await cognito.send(new idp.AdminDeleteUserCommand({ UserPoolId, Username }))
      .catch(ignore(["UserNotFoundException", "ResourceNotFoundException"]));
    return { PhysicalResourceId: event.PhysicalResourceId };
  }
  const { password } = JSON.parse((await secrets.send(new sm.GetSecretValueCommand({ SecretId: SecretArn }))).SecretString);
  await cognito.send(new idp.AdminCreateUserCommand({ UserPoolId, Username, MessageAction: "SUPPRESS" }))
    .catch(ignore(["UsernameExistsException"]));
  await cognito.send(new idp.AdminSetUserPasswordCommand({ UserPoolId, Username, Password: password, Permanent: true }));
  await cognito.send(new idp.AdminAddUserToGroupCommand({ UserPoolId, Username, GroupName }));
  return { PhysicalResourceId: UserPoolId + "/" + Username };
};
`;
