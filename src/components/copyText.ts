/**
 * Copy text for the diagnostics panels' "Copy report": the clipboard API, else the old execCommand way (the
 * clipboard API needs a secure context, which http://192.168.x.x from a phone isn't). Resolves false when
 * neither worked, so the caller can show the text for copying by hand.
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // no permission or no secure context: fall through
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  return ok;
}
