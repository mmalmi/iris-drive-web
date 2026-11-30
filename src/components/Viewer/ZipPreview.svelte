<script lang="ts">
  /**
   * ZIP file preview component
   * Shows contents of a ZIP file and allows extraction to current dir or subdirectory
   */
  import { getArchiveFileList } from '../../utils/compression';
  import { open as openExtractModal, type ArchiveFileInfo } from '../Modals/ExtractModal.svelte';
  import { fileIcon } from '../../lib/fileIcon';

  interface Props {
    data: Uint8Array;
    filename: string;
    onDownload?: () => void;
  }

  let { data, filename, onDownload }: Props = $props();

  interface ZipEntry {
    name: string;
    size: number;
    isDirectory: boolean;
  }

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // Parse ZIP contents from central directory without decompressing entries
  let error = $state<string | null>(null);
  let entries = $state<ZipEntry[]>([]);
  let totalSize = $state(0);
  let archiveFiles = $state<ArchiveFileInfo[]>([]);
  let commonRoot = $state<string | null>(null);

  $effect(() => {
    try {
      const info = getArchiveFileList(data);
      const parsedEntries: ZipEntry[] = info.files.map((file) => ({
        name: file.name,
        size: file.size,
        isDirectory: false,
      }));
      const size = parsedEntries.reduce((sum, entry) => sum + entry.size, 0);

      // Sort entries: directories first, then alphabetically
      parsedEntries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) {
          return a.isDirectory ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });

      entries = parsedEntries;
      totalSize = size;
      archiveFiles = info.files;
      commonRoot = info.commonRoot;
      error = null;
    } catch {
      error = 'Failed to read ZIP file';
      entries = [];
      totalSize = 0;
      archiveFiles = [];
      commonRoot = null;
    }
  });

  function handleExtract() {
    if (archiveFiles.length === 0) return;

    // Open extract modal with the archive data
    openExtractModal({ archiveName: filename, files: archiveFiles, archiveData: data, commonRoot });
  }
</script>

{#if error}
  <div class="w-full h-full flex flex-col items-center justify-center p-4">
    <span class="i-lucide-file-warning text-4xl text-danger mb-2"></span>
    <span class="text-danger">{error}</span>
    {#if onDownload}
      <button onclick={onDownload} class="btn-ghost mt-4">
        Download file
      </button>
    {/if}
  </div>
{:else}
  <div class="w-full h-full flex flex-col p-4">
    <!-- Header -->
    <div class="flex items-center justify-between mb-4 shrink-0">
      <div class="flex items-center gap-3">
        <span class="i-lucide-file-archive text-2xl text-accent"></span>
        <div>
          <div class="font-medium">{filename}</div>
          <div class="text-sm text-text-2">
            {entries.length} file{entries.length !== 1 ? 's' : ''} ({formatSize(totalSize)})
          </div>
        </div>
      </div>
      <button
        onclick={handleExtract}
        class="btn-success flex items-center gap-2"
        disabled={entries.length === 0}
      >
        <span class="i-lucide-archive"></span>
        Extract
      </button>
    </div>

    <!-- File list -->
    <div class="flex-1 overflow-auto bg-surface-2 rounded-lg border border-surface-3">
      {#if entries.length === 0}
        <div class="flex items-center justify-center h-full text-text-3">
          Empty archive
        </div>
      {:else}
        <div class="divide-y divide-surface-3">
          {#each entries as entry (entry.name)}
            <div class="flex items-center gap-3 px-3 py-2 hover:bg-surface-3/50">
              <span class="{fileIcon(entry.name)} text-text-2 shrink-0"></span>
              <span class="flex-1 truncate text-sm">{entry.name}</span>
              <span class="text-text-3 text-sm shrink-0">{formatSize(entry.size)}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/if}
