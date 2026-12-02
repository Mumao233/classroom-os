/**
 * Reachability of the same-origin service, learned from real requests (02 §9 ConnectivityPort).
 * `navigator.onLine` is not used: it is false on a machine without internet that still reaches a local
 * service, and true proves nothing about the service. Any HTTP answer means reachable; a transport
 * failure means offline until a probe is answered.
 */
export function createConnectivity({ fetch: send = (...args) => fetch(...args), probeUrl = '/api/web/v1/meta', probeMs = 5000 }: { fetch?: typeof fetch; probeUrl?: string; probeMs?: number } = {}) {
  let online = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: boolean) => {
    if (online !== next) { online = next; listeners.forEach(listener => listener()); }
    schedule();
  };
  const cancel = () => { if (timer !== null) clearTimeout(timer); timer = null; };
  function schedule() {
    if (online || listeners.size === 0) { cancel(); return; }
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      send(probeUrl, { credentials: 'same-origin', cache: 'no-store' }).then(() => publish(true), () => publish(false));
    }, probeMs);
  }
  const transport: typeof fetch = async (input, init) => {
    try {
      const response = await send(input, init);
      publish(true);
      return response;
    } catch (error) {
      // A cancelled request says nothing about the service.
      if (!init?.signal?.aborted) publish(false);
      throw error;
    }
  };
  return {
    transport,
    online: () => online,
    subscribe: (listener: () => void) => { listeners.add(listener); schedule(); return () => { listeners.delete(listener); schedule(); }; },
  };
}
