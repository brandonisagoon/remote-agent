import { createFileRoute } from "@tanstack/react-router";

import { IssueLookup } from "@/components/issue/issue-lookup";
import { IssuePage } from "@/components/issue/issue-page";
import { SignInGate } from "@/components/sign-in-gate";
import { OpenSearchSchema } from "@/lib/open-search";

export const Route = createFileRoute("/open")({
  validateSearch: OpenSearchSchema,
  component: OpenPage,
});

function OpenPage() {
  const { repository, issue } = Route.useSearch();
  return (
    <SignInGate>
      {repository && issue ? (
        <IssuePage key={`${repository}/${issue}`} repositoryId={repository} issue={issue} />
      ) : (
        <IssueLookup repository={repository} issue={issue} />
      )}
    </SignInGate>
  );
}
