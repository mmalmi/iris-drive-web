<script lang="ts">
  import { LinkType, type TreeEntry } from '@hashtree/core';
  import type { ItemAccess } from '../drive/itemAccess';
  import { isPhotoName, isVideoName } from '../lib/photos';
  import AccessBadge from './AccessBadge.svelte';
  import GridThumbnail from './GridThumbnail.svelte';
  import { fileIcon } from '../lib/fileIcon';
  import type { DocumentKindInfo } from '../lib/documentNames';
  import RowDetails from './RowDetails.svelte';

  interface Props {
    entry: TreeEntry;
    title: string;
    isFolder: boolean;
    audio: boolean;
    checked: boolean;
    access?: ItemAccess | null;
    detailsId?: string;
    documentInfo: DocumentKindInfo | null;
    grid: boolean;
    mediaReady: boolean;
  }

  let { entry, title, isFolder, audio, checked, access, detailsId, grid, mediaReady, documentInfo }: Props = $props();
  let icon = $derived(documentInfo?.icon ?? (isFolder ? 'i-lucide-folder text-warning' : audio ? 'i-lucide-music' : fileIcon(entry.name)));
</script>

<span class="shrink-0 w-5 h-5 inline-grid place-items-center" aria-hidden="true">
  {#if checked}
    <span class="w-4 h-4 inline-grid place-items-center rounded-full bg-accent text-surface-0" data-testid="selection-mark">
      <span class="i-lucide-check text-xs"></span>
    </span>
  {:else}
    <span class={icon} data-testid="entry-icon"></span>
  {/if}
</span>
<span class="min-w-0 flex-1 flex flex-col">
  <span class="min-w-0 flex items-center gap-3">
    <span class="truncate min-w-0" title={entry.name}>{title}</span>
    <!-- Marked where sharing starts; inside a shared folder the heading says it once. -->
    {#if access}
      <AccessBadge {access} class="text-text-3 text-sm" />
    {/if}
  </span>
  {#if grid}
    <span class="sr-only"><RowDetails {entry} part="line" always id={detailsId} /></span>
  {:else}
    <RowDetails {entry} part="line" id={detailsId} />
  {/if}
</span>
{#if grid && !isFolder && !audio}
  <span class="tile-preview" aria-hidden="true">
    <span class="{icon} text-4xl text-text-3"></span>
    {#if mediaReady && (documentInfo || (entry.type !== LinkType.Dir && isPhotoName(entry.name)))}
      <GridThumbnail cid={entry.cid} name={entry.name} kind={documentInfo?.kind ?? (isVideoName(entry.name) ? 'video' : 'image')} ready={mediaReady} />
    {/if}
  </span>
{:else if !grid}
  <RowDetails {entry} part="columns" />
{/if}

<style>
  .tile-preview {
    grid-column: 1 / -1;
    position: relative;
    aspect-ratio: 1.65;
    overflow: hidden;
    border-radius: 0.375rem;
    display: grid;
    place-items: center;
    background: rgb(var(--surface-2));
    pointer-events: none;
  }
</style>
