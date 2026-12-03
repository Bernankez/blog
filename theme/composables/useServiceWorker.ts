import { useSessionStorage } from "@vueuse/core";
import { useRoute } from "vitepress";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

declare const __PWA_VERSION__: string;

export function useServiceWorker() {
  const route = useRoute();
  const offlineReady = ref(false);
  const version = ref("");
  const dismissed = useSessionStorage("pwa-dismissed-version", "");
  const needRefresh = computed(() => version.value !== dismissed.value && version.value);
  let registration: ServiceWorkerRegistration | undefined;
  let cleanup: (() => void) | undefined;
  let reloadTimer: number | undefined;

  function updateServiceWorker() {
    if (reloadTimer !== undefined) {
      return;
    }
    registration?.waiting?.postMessage({ type: "SKIP_WAITING" });
    reloadTimer = window.setTimeout(() => window.location.reload(), 3000);
  }

  onMounted(async () => {
    if (import.meta.env.DEV || !("serviceWorker" in navigator)) {
      return;
    }
    const abort = new AbortController();
    const options = { signal: abort.signal };
    cleanup = () => {
      abort.abort();
      clearTimeout(reloadTimer);
    };
    // VitePress fetches a page module, not the HTML, on client-side navigation.
    const savePage = async () => {
      if (!navigator.serviceWorker.controller || !navigator.onLine) {
        return;
      }
      const response = await fetch(location.href, { headers: { Accept: "text/html" } });
      if (!response.ok) {
        return;
      }
      const html = await response.text();
      const chunk = html.match(/href="(\/assets\/[^"<>]+\.lean\.js)"/)?.[1];
      if (chunk) {
        // Reload uses the lean module; an in-app visit uses the full module.
        await Promise.all([chunk, chunk.replace(/\.lean\.js$/, ".js")].map(url => fetch(url)));
      }
    };
    watch(() => route.path, () => savePage().catch(() => {}));
    let firstControl = !navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloadTimer !== undefined) {
        window.location.reload();
      }
      else if (firstControl) {
        firstControl = false;
        // The first document and its resources loaded before the worker claimed it.
        const urls = performance.getEntriesByType("resource").map(entry => new URL(entry.name)).filter(url => url.origin === location.origin && (url.pathname.startsWith("/assets/") || /\.(?:webp|png|svg|ico)$/i.test(url.pathname)));
        Promise.all([savePage(), ...urls.map(url => fetch(url, { cache: "force-cache" }))])
          .then(() => { offlineReady.value = true; })
          .catch(() => {});
      }
    }, options);

    if (!firstControl) {
      savePage().catch(() => {});
    }

    try {
      const reg = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
      if (abort.signal.aborted) {
        return;
      }
      registration = reg;
      const inspect = (worker: ServiceWorker) => {
        if (!navigator.serviceWorker.controller) {
          return;
        }
        const { port1, port2 } = new MessageChannel();
        const timer = window.setTimeout(() => port1.close(), 3000);
        port1.onmessage = ({ data }) => {
          clearTimeout(timer);
          port1.close();
          if (abort.signal.aborted || reg.waiting !== worker || typeof data !== "string") {
            return;
          }
          if (data === __PWA_VERSION__) {
            worker.postMessage({ type: "SKIP_WAITING" });
          }
          else {
            version.value = data;
          }
        };
        worker.postMessage({ type: "GET_VERSION" }, [port2]);
      };
      const trackInstall = () => {
        const worker = reg.installing;
        worker?.addEventListener("statechange", () => {
          if (worker.state === "installed") {
            inspect(worker);
          }
        }, options);
      };
      reg.addEventListener("updatefound", trackInstall, options);
      trackInstall();
      if (reg.waiting) {
        inspect(reg.waiting);
      }
      const check = async () => {
        if (document.hidden) {
          return;
        }
        await reg.update().catch(() => {});
        if (!abort.signal.aborted && reg.waiting) {
          inspect(reg.waiting);
        }
      };
      document.addEventListener("visibilitychange", check, options);
      const interval = window.setInterval(check, 60 * 60 * 1000);
      abort.signal.addEventListener("abort", () => clearInterval(interval), { once: true });
    }
    catch (error) {
      console.error("Service worker registration error!", error);
    }
  });
  onUnmounted(() => cleanup?.());

  return { offlineReady, needRefresh, dismissed, updateServiceWorker };
}
