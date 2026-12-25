/**
 * The last row of the message box: what opens attachments, the box itself, and everything that belongs
 * beside it. The parts beside the box are one group, so in a narrow window they go below it together
 * and the box keeps its width (`.composer-row` and `.composer-controls` in styles.css).
 */
export function fillComposerRow(row: HTMLElement, box: HTMLElement, beside: readonly (HTMLElement | null)[], before: HTMLElement | null = null): void {
  const controls = document.createElement("div");
  controls.className = "composer-controls";
  controls.append(...beside.filter((part) => part !== null));
  row.append(...(before ? [before] : []), box, controls);
}
