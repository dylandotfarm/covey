/**
 * Constants that more than one part of the screen reads.
 */
import { hyperlinksEnabled, openGesture } from "../links.js";
import { type PermissionMode } from "@covey/protocol";

export const HYPERLINKS = hyperlinksEnabled();

/** The words for the gesture that opens a link, read once like HYPERLINKS. */
export const OPEN_GESTURE = openGesture(process.platform, HYPERLINKS);

/** The sidebar's width. Exported so `resize.test.ts` can hold the rail to it. */
export const SIDEBAR_W = 34;

/** shift+tab order. Bypass sits third so it is two presses from default. */
export const PERMISSION_CYCLE: PermissionMode[] = ["default", "acceptEdits", "bypassPermissions", "plan"];
