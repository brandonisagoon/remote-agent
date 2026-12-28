import type { ReactNode } from "react";

export function Page({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <main className="mx-auto grid max-w-xl gap-4 px-4 pt-[20vh]">
      <h1 className="font-medium">{title}</h1>
      {children}
    </main>
  );
}
