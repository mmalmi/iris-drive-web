<script lang="ts">
  import { formatDuration } from '../utils/format';

  let { label, value, max, onChange }: {
    label: 'Seek' | 'Volume';
    value: number;
    max: number;
    onChange: (value: number) => void;
  } = $props();

  // As in Iris Audio's SeekBar, preview while dragging and only request a new
  // part of the stream on release. Volume changes take effect immediately.
  let pending = $state<number | null>(null);
  let hover = $state<number | null>(null);
  const position = $derived(Math.min(pending ?? value, max));
  const preview = $derived(pending ?? hover);
  const percent = (n: number) => max > 0 ? 100 * n / max + '%' : '0%';

  function showTime(event: PointerEvent & { currentTarget: HTMLInputElement }) {
    if (label !== 'Seek' || event.pointerType === 'touch') return;
    const rect = event.currentTarget.getBoundingClientRect();
    hover = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * max;
  }
</script>

<div class="relative flex-center min-w-0 flex-1">
  {#if max && preview !== null}
    <span aria-hidden="true" class="absolute bottom-full -translate-x-1/2 rounded-full bg-text-1 text-surface-0 text-xs tabular-nums py-1 px-2 pointer-events-none"
      style:left={percent(preview)}>{formatDuration(preview)}</span>
  {/if}
  <input
    type="range"
    class="text-text-2 hover:text-accent focus-visible:text-accent active:text-accent"
    aria-label={label}
    aria-valuetext={label === 'Seek' ? formatDuration(position) + ' of ' + formatDuration(max) : position + '%'}
    min="0" {max} value={position} disabled={!max}
    style:--progress={percent(position)}
    onpointermove={showTime}
    onpointerleave={() => { hover = null; }}
    onpointercancel={() => { pending = hover = null; }}
    oninput={e => {
      if (label === 'Volume') onChange(e.currentTarget.valueAsNumber);
      else pending = e.currentTarget.valueAsNumber;
    }}
    onchange={e => {
      if (label === 'Seek') onChange(e.currentTarget.valueAsNumber);
      pending = null;
    }}
  />
</div>

<style>
  input {
    width: 100%;
    min-width: 0;
    height: 1.5rem;
    cursor: pointer;
    touch-action: none;
    appearance: none;
    background: linear-gradient(to right, currentColor var(--progress), rgb(var(--surface-3)) var(--progress)) center / 100% 4px no-repeat;
  }
  input:disabled { cursor: default; }
  input::-webkit-slider-thumb {
    appearance: none;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: currentColor;
  }
  input::-moz-range-thumb {
    width: 12px;
    height: 12px;
    border: 0;
    border-radius: 50%;
    background: currentColor;
  }
</style>
