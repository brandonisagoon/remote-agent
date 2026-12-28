/** Links to desktop apps, such as delta:// and zed://, don't open on phones and tablets. */
export const isHandheld = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
