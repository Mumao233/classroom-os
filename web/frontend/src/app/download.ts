/** A click only requests a download. Keep the URL briefly while the browser
 * takes it over, but release it immediately on a failed click or page exit. */
export function downloadBlob(blob: Blob, name: string, lifetime = 60_000) {
  const url = URL.createObjectURL(blob);
  let released = false;
  const timer = window.setTimeout(release, lifetime);
  function release() {
    if (released) return;
    released = true;
    window.clearTimeout(timer);
    window.removeEventListener('pagehide', release);
    URL.revokeObjectURL(url);
  }
  try {
    window.addEventListener('pagehide', release);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
