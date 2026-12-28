import type { ComponentProps } from "react";
import { Command as CommandPrimitive } from "cmdk";

export function Command(props: ComponentProps<typeof CommandPrimitive>) {
  return <CommandPrimitive loop className="overflow-hidden rounded-xl border bg-popover shadow-2xl" {...props} />;
}

export function CommandInput(props: ComponentProps<typeof CommandPrimitive.Input>) {
  return <CommandPrimitive.Input className="h-12 w-full border-b bg-transparent px-4 outline-none placeholder:text-muted" {...props} />;
}

export function CommandList(props: ComponentProps<typeof CommandPrimitive.List>) {
  return <CommandPrimitive.List className="max-h-80 scroll-py-2 overflow-y-auto p-2" {...props} />;
}

export function CommandEmpty(props: ComponentProps<typeof CommandPrimitive.Empty>) {
  return <CommandPrimitive.Empty className="py-6 text-center text-muted" {...props} />;
}

export function CommandItem(props: ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-lg px-3 select-none data-[selected=true]:bg-accent"
      {...props}
    />
  );
}
