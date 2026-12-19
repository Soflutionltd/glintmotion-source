import { useMemo, type ComponentProps } from "react";
import { TimelineToolbar } from "../TimelineToolbar";
import { DesktopTimelineActions } from "./DesktopTimelineActions";

type ToolbarProps = ComponentProps<typeof TimelineToolbar>;

/** The timeline toolbar with the Mac app's own buttons on its right. */
export function useDesktopTimelineToolbar(
  domEditSession: ToolbarProps["domEditSession"],
  onSplitElement: ToolbarProps["onSplitElement"],
) {
  return useMemo(
    () => (
      <TimelineToolbar
        domEditSession={domEditSession}
        onSplitElement={onSplitElement}
        rightActions={<DesktopTimelineActions />}
      />
    ),
    [domEditSession, onSplitElement],
  );
}
