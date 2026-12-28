import type { ReactNode } from "react";
import { SignIn, useAuth } from "@clerk/react";

/** Shows the page only to someone signed in. Whether it's the right account is up to the server. */
export function SignInGate({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  if (!isLoaded) return null;
  if (isSignedIn) return children;
  const here = window.location.href;
  return (
    <main className="grid min-h-dvh place-items-center p-5">
      <SignIn routing="hash" withSignUp={false} forceRedirectUrl={here} />
    </main>
  );
}
