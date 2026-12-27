<script lang="ts" module>
  import { LinkType, type TreeEntry } from '@hashtree/core';
  import { sameCid } from '../drive/profileDrivePathKindMetadata';
  import { isAudioMediaFileName } from '../lib/playableMedia';

  // Keep the folder order from the moment Play was pressed, even while browsing elsewhere.
  let tracks = $state.raw<TreeEntry[]>([]);
  let index = $state(0);
  let current = $derived(tracks[index]);
  let paused = $state(true);
  let failed = $state(false);

  export function isTrack(entry: TreeEntry) {
    return entry.type !== LinkType.Dir && isAudioMediaFileName(entry.name);
  }

  function isCurrent(entry: TreeEntry) {
    return current?.name === entry.name && sameCid(current.cid, entry.cid);
  }

  export { audioButton };

  function playFromFolder(entry: TreeEntry, entries: TreeEntry[]) {
    if (isCurrent(entry)) {
      toggle();
      return;
    }
    tracks = entries.filter(isTrack);
    start(tracks.indexOf(entry));
  }

  function start(next: number) {
    if (!tracks[next]) return;
    index = next;
    failed = false;
    paused = false;
  }

  function toggle() {
    if (failed) start(index);
    else paused = !paused;
  }

  export function closePlayer() {
    paused = true;
    tracks = [];
  }
</script>

<script lang="ts">
  import { getNhashFileUrl } from '../lib/mediaUrl';
  import { ensureMediaStreamingReady, isMediaStreamingSetup } from '../lib/mediaStreamingSetup';
  import { formatDuration } from '../utils/format';
  import AudioSlider from './AudioSlider.svelte';

  let audio: HTMLAudioElement | undefined = $state();
  let time = $state(0);
  let duration = $state(0);
  let ready = $state.raw<TreeEntry | null>(null);
  let muted = $state(false);
  let volume = $state(1);

  // Keep the last audible level for Unmute, including when dragged to zero.
  function setVolume(percent: number) {
    muted = percent === 0;
    if (!muted) volume = percent / 100;
  }

  // Adapt Iris Audio's Media Session actions. Let the browser handle play,
  // pause and seeking without putting private filenames in system metadata.
  $effect(() => {
    const session = navigator.mediaSession;
    if (!session || !current) return;
    const actions = ['previoustrack', 'nexttrack'] as const;
    const position = index;
    function bind(action: typeof actions[number], handler: MediaSessionActionHandler | null) {
      try { session.setActionHandler(action, handler); } catch { /* Unsupported action. */ }
    }
    actions.forEach(action => {
      const target = position + (action === 'previoustrack' ? -1 : 1);
      bind(action, tracks[target] ? () => start(target) : null);
    });
    return () => actions.forEach(action => bind(action, null));
  });

  function fail() {
    paused = true;
    failed = true;
  }

  $effect(() => {
    const node = audio;
    const track = current;
    if (!node || !track || failed) return;
    let cancelled = false;
    async function load(element: HTMLAudioElement) {
      const connected = isMediaStreamingSetup() || await ensureMediaStreamingReady();
      if (cancelled) return;
      if (!connected) return fail();
      element.src = getNhashFileUrl(track.cid, track.name);
      ready = track;
    }
    void load(node);
    return () => {
      cancelled = true;
      ready = null;
      duration = time = 0;
      node.pause();
      node.removeAttribute('src');
      node.load();
    };
  });

  $effect(() => {
    const node = audio;
    if (!node || !ready || ready !== current) return;
    if (paused) {
      node.pause();
      return;
    }
    let cancelled = false;
    void node.play().catch(error => {
      if (cancelled || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') paused = true;
      else fail();
    });
    return () => { cancelled = true; };
  });
</script>

{#snippet playIcon(playing: boolean)}
  <svg aria-hidden="true" width="1.25em" height="1.25em" viewBox="0 0 24 24" fill="currentColor">
    {#if playing}
      <rect x="5" y="4" width="5" height="16" rx="1.5" />
      <rect x="14" y="4" width="5" height="16" rx="1.5" />
    {:else}
      <path d="M6 5.2a1.5 1.5 0 0 1 2.26-1.3l11.5 6.8a1.5 1.5 0 0 1 0 2.6l-11.5 6.8A1.5 1.5 0 0 1 6 18.8Z" />
    {/if}
  </svg>
{/snippet}

{#snippet skipIcon(back: boolean)}
  <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
    <g transform={back ? 'translate(24 0) scale(-1 1)' : undefined}>
      <path d="M4 5a1 1 0 0 1 1.53-.85l11 7a1 1 0 0 1 0 1.7l-11 7A1 1 0 0 1 4 19Z" />
      <rect x="17" y="4" width="3" height="16" rx="1" />
    </g>
  </svg>
{/snippet}

{#snippet audioButton(entry: TreeEntry, entries: TreeEntry[], grid: boolean)}
  {@const active = isCurrent(entry)}
  {@const playing = active && !paused}
  {@const action = (playing ? 'Pause ' : 'Play ') + entry.name}
  <button
    type="button"
    class="shrink-0 flex-center {grid ? 'w-[calc(100%-1.25rem)] aspect-[1.65] rounded-md mb-2.5 bg-surface-2 hover:bg-surface-3 text-xl' : 'w-9 h-9 sm:absolute sm:right-12 rounded-full hover:bg-surface-2'}"
    title={action}
    aria-label={action}
    onclick={() => playFromFolder(entry, entries)}
  >
    <span class="flex-center rounded-full {grid ? 'w-12 h-12' : 'w-8 h-8'} {active ? 'bg-accent text-white' : grid ? 'bg-surface-0 text-text-1' : 'text-text-2'}">
      {@render playIcon(playing)}
    </span>
  </button>
{/snippet}

{#if current}
  <section aria-label="Audio player" class="player bg-surface-0 text-text-1">
    <audio
      bind:this={audio}
      bind:muted
      bind:volume
      ontimeupdate={e => { time = e.currentTarget.currentTime; }}
      ondurationchange={e => { duration = Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0; }}
      onplay={e => { if (!e.currentTarget.paused) paused = false; }}
      onpause={e => { if (ready && e.currentTarget.paused) paused = true; }}
      onended={() => { if (tracks[index + 1]) start(index + 1); else paused = true; }}
      onerror={() => { if (audio?.error) fail(); }}
    ></audio>
    <div class="track min-w-0 flex items-center gap-3">
      <span class="hidden sm:flex shrink-0 items-center justify-center w-10 h-10 rounded-lg bg-accent/15 text-accent">
        <span class="i-lucide-music text-xl"></span>
      </span>
      <div class="min-w-0">
        <div class="truncate text-sm font-medium" title={current.name} aria-live="polite">{current.name}</div>
        {#if failed}
          <div class="text-xs text-danger" role="alert">Can't play this file</div>
        {:else if !duration}
          <div class="text-xs text-text-2" role="status">Loading audio…</div>
        {/if}
      </div>
    </div>
    <div class="controls flex-center gap-2">
      {#if tracks.length > 1}
        <button class="btn-circle hover:bg-surface-2" title="Previous track" aria-label="Previous track" disabled={!index} onclick={() => start(index - 1)}>
          {@render skipIcon(true)}
        </button>
      {/if}
      <button class="btn-circle bg-accent text-white hover:bg-accent/90" title={paused ? 'Play' : 'Pause'} aria-label={paused ? 'Play' : 'Pause'} onclick={toggle}>
        {@render playIcon(!paused)}
      </button>
      {#if tracks.length > 1}
        <button class="btn-circle hover:bg-surface-2" title="Next track" aria-label="Next track" disabled={!tracks[index + 1]} onclick={() => start(index + 1)}>
          {@render skipIcon(false)}
        </button>
      {/if}
    </div>
    <div class="timeline flex items-center gap-2 min-w-0 text-xs tabular-nums text-text-2">
      <span>{formatDuration(time)}</span>
      {#key current}
        <AudioSlider label="Seek" value={Math.floor(time)} max={duration}
          onChange={value => { if (audio) audio.currentTime = time = value; }} />
      {/key}
      <span>{duration ? formatDuration(duration) : '–:––'}</span>
    </div>
    <div class="tools flex items-center justify-end text-text-2">
      <button class="btn-circle hidden! sm:flex! hover:bg-surface-2" title={muted ? 'Unmute' : 'Mute'} aria-label={muted ? 'Unmute' : 'Mute'} onclick={() => { muted = !muted; }}>
        <span class="{muted ? 'i-lucide-volume-x' : volume < 0.45 ? 'i-lucide-volume-1' : 'i-lucide-volume-2'} text-lg"></span>
      </button>
      <div class="hidden lg:flex flex-1 max-w-24 mr-3">
        <AudioSlider label="Volume" value={muted ? 0 : Math.round(volume * 100)} max={100} onChange={setVolume} />
      </div>
      <button class="btn-circle hover:bg-surface-2" title="Close player" aria-label="Close player" onclick={closePlayer}>
        <span class="i-lucide-x text-lg"></span>
      </button>
    </div>
  </section>
{/if}

<style>
  .player {
    display: grid;
    border-top: 1px solid rgb(var(--surface-2));
    grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) minmax(0, 1fr);
    grid-template-areas: 'track controls tools' 'track timeline tools';
    align-items: center;
    gap: 0.125rem 1rem;
    padding: 0.625rem 1rem 0.375rem;
  }
  .track { grid-area: track; }
  .controls { grid-area: controls; }
  .timeline { grid-area: timeline; }
  .tools { grid-area: tools; }
  @media (max-width: 639px) {
    .player {
      grid-template-columns: minmax(0, 1fr) auto auto;
      grid-template-areas: 'track controls tools' 'timeline timeline timeline';
      gap: 0.25rem;
      padding: 0.625rem 0.75rem 0.375rem;
    }
    .controls { gap: 0.25rem; }
  }
</style>
