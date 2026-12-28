import { createRootRoute, Outlet } from "@tanstack/react-router";

import { Page } from "@/components/page";

export const Route = createRootRoute({
  component: Outlet,
  notFoundComponent: () => <Page title="There’s nothing here" />,
});
