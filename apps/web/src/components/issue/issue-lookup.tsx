import { useNavigate } from "@tanstack/react-router";

import { mainButtonClass } from "@/components/button";
import { Page } from "@/components/page";
import { OpenSearchSchema, type OpenSearch } from "@/lib/open-search";

const inputClass = "min-h-12 rounded-lg border bg-transparent px-4";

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
        <label htmlFor="repository">Repository</label>
        <input id="repository" name="repository" defaultValue={repository} className={inputClass} placeholder="my-repository" pattern="[a-z0-9]+([._\-][a-z0-9]+)*" autoCapitalize="none" autoComplete="off" required />
        <label htmlFor="issue">Issue ID</label>
        <input id="issue" name="issue" defaultValue={issue} className={inputClass} placeholder="ART-1" pattern="[A-Za-z][A-Za-z0-9]*-[0-9]+" autoCapitalize="characters" autoComplete="off" required />
        <button className={mainButtonClass}>Look it up</button>
      </form>
    </Page>
  );
}
