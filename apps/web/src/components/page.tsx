import type { ReactNode } from "react";

export function Page({ title, meta, children }: { title: string; meta?: string; children?: ReactNode }) {
  return (
    <main className="mx-auto flex max-w-[600px] flex-col gap-4 px-5 pt-[clamp(32px,12vh,120px)] pb-10">
      <header className="flex flex-col gap-1.5">
        {meta && <p className="text-muted">{meta}</p>}
        <h1 className="text-[clamp(26px,5vw,34px)] leading-tight font-bold text-balance break-words">{title}</h1>
      </header>
      {children}
    </main>
  );
}

export function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="border-y py-3 font-mono text-sm break-words whitespace-pre-wrap text-destructive">
      {children}
    </p>
  );
}
