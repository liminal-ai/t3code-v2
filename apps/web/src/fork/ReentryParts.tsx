import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";

/** Opens the agent's thread, at `quote` in that message when some words of it can be found. */
export type OpenThread = (at?: {
  readonly messageId: MessageId;
  readonly quote: string | null;
}) => void;

export function LinkButton(props: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly expanded?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      {...(props.expanded === undefined ? {} : { "aria-expanded": props.expanded })}
      className={`cursor-pointer rounded-sm text-2xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring not-pointer-fine:py-2 not-pointer-fine:text-xs ${props.className ?? ""}`}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

export function Section(props: {
  readonly title: ReactNode;
  /** Sits at the end of the title's line. */
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2 border-t border-border/60 px-4 py-3">
      <div className="flex min-w-0 items-center justify-between gap-3">
        <h3 className="min-w-0 text-xs font-medium text-foreground">{props.title}</h3>
        {props.aside}
      </div>
      {props.children}
    </section>
  );
}

export function Note({ children }: { readonly children: ReactNode }) {
  return <p className="text-2xs text-muted-foreground">{children}</p>;
}
