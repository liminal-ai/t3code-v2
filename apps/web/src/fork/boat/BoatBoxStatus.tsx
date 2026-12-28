/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { BOAT_PHASE_LABELS, boatTemplateOf } from "@t3tools/client-runtime/fork/boat";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { boatPhase, boatStopsAt, type BoatThreadView } from "@t3tools/contracts/fork/boat";
import type { ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { useBoatTemplateName } from "./boatLaunch";
import { BoatMachineSize } from "./BoatTemplateSelector";

/** What `lim-boat status` last said about a thread's box, as the details card and the dialog show it. */
export function BoatBoxStatus(props: {
  readonly threadRef: ScopedThreadRef;
  readonly view: BoatThreadView;
}) {
  const { threadRef, view } = props;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { status } = view;
  const template = useBoatTemplateName(threadRef, boatTemplateOf(view));
  const stopsAt = boatStopsAt(view);
  const lastSync = status?.lastSync;
  return (
    <div className="flex flex-col gap-1.5">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <Fact label="Box">
          {BOAT_PHASE_LABELS[boatPhase(view)]}
          {status?.box ? <span className="text-muted-foreground"> · {status.box}</span> : null}
        </Fact>
        {template ? <Fact label="Template">{template}</Fact> : null}
        {stopsAt ? (
          <Fact label="Stops">{formatUpcomingTimestamp(stopsAt, timestampFormat)}</Fact>
        ) : null}
        {lastSync ? (
          <Fact label="Last sync">
            {formatDayAwareTimestamp(lastSync.at, timestampFormat)}
            <span className="text-muted-foreground"> · local {lastSync.commit.slice(0, 8)}</span>
          </Fact>
        ) : null}
      </dl>
      {status?.size ? <BoatMachineSize size={status.size} /> : null}
      {view.statusError ? <BoatSaid tone="error">{view.statusError}</BoatSaid> : null}
    </div>
  );
}

function Fact(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="min-w-0 truncate text-foreground">{props.children}</dd>
    </>
  );
}

export function BoatNote({ children }: { readonly children: ReactNode }) {
  return <p className="text-xs leading-snug text-muted-foreground">{children}</p>;
}

/** `lim-boat`'s own words, whole, because they say how to go on from its command line. */
export function BoatSaid(props: { readonly tone: "error" | "note"; readonly children: string }) {
  return (
    <pre
      {...(props.tone === "error" ? { role: "alert" } : {})}
      className={
        props.tone === "error"
          ? "max-h-48 overflow-y-auto font-mono text-xs whitespace-pre-wrap text-error-foreground select-text"
          : "max-h-48 overflow-y-auto font-mono text-xs whitespace-pre-wrap text-muted-foreground select-text"
      }
    >
      {props.children}
    </pre>
  );
}
