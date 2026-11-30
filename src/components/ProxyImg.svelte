<script lang="ts">
  /**
   * ProxyImg - Image component with imgproxy support
   * Proxies external images through imgproxy for performance and privacy.
   * Never leaks the user's IP by falling back to a direct unproxied fetch when
   * proxying is enabled.
   */
  import { generateProxyUrlAsync, DEFAULT_IMGPROXY_CONFIG, type ImgProxyOptions } from '../utils/imgproxy';
  import { settingsStore } from '../stores/settings';

  interface Props {
    src: string;
    alt?: string;
    width?: number;
    height?: number;
    class?: string;
    style?: string;
    /** If true, use fill mode (crop to fill); if false, use fit mode (contain) */
    square?: boolean;
    /** Whether to use proxy (can be disabled) */
    useProxy?: boolean;
    /** Callback when image loads */
    onload?: () => void;
    /** Callback when image fails to load */
    onerror?: () => void;
  }

  let {
    src,
    alt = '',
    width,
    height,
    class: className = '',
    style = '',
    square = false,
    useProxy = true,
    onload,
    onerror,
  }: Props = $props();

  let currentSrc = $state('');

  // Get imgproxy config from settings
  let imgproxySettings = $derived($settingsStore.imgproxy);
  let proxyEnabled = $derived(imgproxySettings.enabled && useProxy);

  let imgproxyConfig = $derived.by(() => {
    if (imgproxySettings.url && imgproxySettings.key && imgproxySettings.salt) {
      return {
        url: imgproxySettings.url,
        key: imgproxySettings.key,
        salt: imgproxySettings.salt,
      };
    }
    return DEFAULT_IMGPROXY_CONFIG;
  });

  function isSafeDirectSrc(value: string): boolean {
    if (value.startsWith('/htree/')) return true;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function isRemoteHttpUrl(value: string): boolean {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return typeof window === 'undefined' || parsed.origin !== window.location.origin;
    } catch {
      return false;
    }
  }

  $effect(() => {
    const raw = typeof src === 'string' ? src.trim() : '';
    const shouldProxy = proxyEnabled;
    const config = imgproxyConfig;
    const options: ImgProxyOptions = { width, height, square };

    if (!raw || !isSafeDirectSrc(raw)) {
      currentSrc = '';
      if (raw) onerror?.();
      return;
    }

    if (!shouldProxy || !isRemoteHttpUrl(raw)) {
      currentSrc = raw;
      return;
    }

    currentSrc = '';
    let cancelled = false;
    void generateProxyUrlAsync(raw, options, config).then((proxied) => {
      if (cancelled) return;
      if (!proxied || proxied === raw) {
        currentSrc = '';
        onerror?.();
        return;
      }
      currentSrc = proxied;
    }).catch(() => {
      if (!cancelled) {
        currentSrc = '';
        onerror?.();
      }
    });

    return () => {
      cancelled = true;
    };
  });

  function handleError() {
    onerror?.();
  }

  function handleLoad() {
    onload?.();
  }
</script>

{#if currentSrc}
  <img
    src={currentSrc}
    {alt}
    width={width}
    height={height}
    class={className}
    style={style}
    referrerpolicy="no-referrer"
    onload={handleLoad}
    onerror={handleError}
  />
{/if}
