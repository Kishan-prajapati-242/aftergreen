// One polite status region for the page, rendered in App.svelte. A change of
// view, or of the cards that the filters show, is said there, so that a
// screen reader hears it without keyboard focus moving.
export const status = $state({ text: "" });
let flip = false;

export function announce(text: string) {
  // The same words twice must still change the region, or they are not said
  // again: alternate a trailing no-break space.
  flip = !flip;
  status.text = flip ? text : `${text} `;
}
