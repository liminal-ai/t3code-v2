import { useClientSettings } from "../hooks/useSettings";
import { formatDayAwareTimestamp } from "../timestampFormat";

/** When something was recorded, with its day once that is not today. */
export function ReentryTime(props: { readonly at: string }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <time dateTime={props.at} className="tabular-nums">
      {formatDayAwareTimestamp(props.at, timestampFormat)}
    </time>
  );
}
