import { useEffect, useState } from "react";
import { App } from "./App";
import { completeSignIn, currentSession, loadHostedConfig, signIn, signOut, type HostedConfig, type Session } from "./hosted";

type Boot =
  | { kind: "loading" }
  | { kind: "local" }
  | { kind: "signed-out"; config: HostedConfig; error?: string }
  | { kind: "signed-in"; config: HostedConfig; session: Session };

const detect = async (): Promise<Boot> => {
  const config = await loadHostedConfig();
  if (!config) return { kind: "local" };
  try {
    const session = (await completeSignIn(config)) ?? currentSession();
    return session ? { kind: "signed-in", config, session } : { kind: "signed-out", config };
  } catch (err) {
    return { kind: "signed-out", config, error: (err as Error).message };
  }
};
// Once per page load: the code exchange must not run twice (React StrictMode re-runs effects in dev).
let booting: Promise<Boot> | undefined;

/** Picks the mode: local (Vite proxy) or hosted (config.json + Cognito sign-in). */
export const Root = () => {
  const [boot, setBoot] = useState<Boot>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    void (booting ??= detect()).then((b) => !cancelled && setBoot(b));
    return () => {
      cancelled = true;
    };
  }, []);

  if (boot.kind === "loading") return <div className="boot muted">Loading…</div>;
  if (boot.kind === "local") return <App />;
  if (boot.kind === "signed-out") return <SignIn config={boot.config} error={boot.error} />;
  return (
    <App
      hosted={{
        config: boot.config,
        session: boot.session,
        onSignOut: () => signOut(boot.config),
        onExpired: () => setBoot({ kind: "signed-out", config: boot.config, error: "Your session expired. Sign in again." }),
      }}
    />
  );
};

const SignIn = ({ config, error }: { config: HostedConfig; error?: string }) => (
  <div className="signin">
    <div className="panel">
      <div className="panel-body">
        <h1>
          <span className="logo" aria-hidden>
            ◆
          </span>{" "}
          Risk Monitor console
        </h1>
        <p>Sign in as a tenant operator. Your tenant comes from your account, so you only ever see and act for that tenant.</p>
        {error && (
          <div className="error-box" data-testid="signin-error">
            {error}
          </div>
        )}
        <button type="button" className="primary" data-testid="signin" onClick={() => void signIn(config)}>
          Sign in
        </button>
        <p className="muted small">
          Demo users: one per tenant. The operator reads the password from Secrets Manager (<span className="mono">risk-monitor/console-user/&lt;tenant&gt;</span>).
        </p>
      </div>
    </div>
  </div>
);
