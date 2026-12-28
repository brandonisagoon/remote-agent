import { useNavigate } from "@tanstack/react-router";

import { Page } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OpenSearchSchema, type OpenSearch } from "@/lib/open-search";

/** For an address that names no issue. */
export function IssueLookup({ repository, issue }: OpenSearch) {
  const navigate = useNavigate();
  return (
    <Page title="Open an issue">
      <form
        className="grid gap-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          void navigate({ to: "/open", search: OpenSearchSchema.parse(Object.fromEntries(new FormData(event.currentTarget))) });
        }}
      >
        <Label htmlFor="repository">Repository</Label>
        <Input id="repository" name="repository" defaultValue={repository} placeholder="my-repository" pattern="[a-z0-9]+([._\-][a-z0-9]+)*" autoCapitalize="none" autoComplete="off" required />
        <Label htmlFor="issue">Issue ID</Label>
        <Input id="issue" name="issue" defaultValue={issue} placeholder="ART-1" pattern="[A-Za-z][A-Za-z0-9]*-[0-9]+" autoCapitalize="characters" autoComplete="off" required />
        <Button>Look it up</Button>
      </form>
    </Page>
  );
}
