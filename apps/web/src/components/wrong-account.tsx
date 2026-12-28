import { useAuth } from "@clerk/react";

import { buttonClass } from "@/components/button";
import { Page } from "@/components/page";

export function WrongAccount() {
  const { userId, signOut } = useAuth();
  return (
    <Page title="This account can’t use this page">
      <p>
        Its user ID is <code className="wrap-anywhere">{userId}</code>. If it should be allowed, set{" "}
        <code className="wrap-anywhere">machine.server.webApp.clerk.userId</code> to that in the server&rsquo;s config.
      </p>
      <nav className="flex">
        <button type="button" className={buttonClass} onClick={() => void signOut()}>
          Sign out
        </button>
      </nav>
    </Page>
  );
}
