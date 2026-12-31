/** Let a second Escape dismiss the surrounding dialog. */
export function clearOnEscape(event: KeyboardEvent): void {
  const input = event.currentTarget;
  if (event.key !== "Escape" || event.isComposing || !(input instanceof HTMLInputElement) || !input.value) return;
  event.preventDefault();
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
