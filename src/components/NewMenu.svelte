<script lang="ts" module>
  /** Where a right click asked for the menu, for the folder's name to open it there. */
  let asked = $state<{ x: number; y: number } | null>(null);

  /**
   * A right click on a folder's list beside its items opens New there, as in
   * Google Drive; the ones on items are theirs. Resolves whether it did.
   */
  export function openNewMenuBeside(event: MouseEvent): boolean {
    if (!(event.target instanceof Element) || event.target.closest('[data-testid="file-row"], a, button, input')) return false;
    event.preventDefault();
    asked = { x: event.clientX, y: event.clientY };
    return true;
  }
</script>

<script lang="ts">
  /**
   * The one place to make or add something: a folder, a document, a
   * spreadsheet, a presentation, a form, a text file, or files and folders from the
   * device. In the sidebar it is the big New button, a labeled + on its rail.
   * In a folder's header it is a small New button where there is no sidebar,
   * and on a phone a round button at the bottom whose menu rises from the
   * bottom of the screen. The folder's name opens it too, and a right click
   * beside the items of its list.
   */
  import Menu, { type MenuItem } from './ui/Menu.svelte';
  import { DOCUMENT_KINDS } from '../lib/documentNames';
  import { open as openCreateModal, type ModalType } from './Modals/CreateModal.svelte';
  import { uploadFiles, uploadDirectory, type UploadTarget } from '../stores/upload';
  import { parseRouteFromHash } from '../utils/route';
  import { captureIdentityWriteGuard } from '../lib/routeWriteGuard';
  import { readFilesFromWebkitDirectory, supportsDirectoryUpload } from '@iris/hashtree-app/directory';

  interface Props {
    /** `empty`: the button inside an empty folder's message; `name`: the folder's name in its header. */
    variant: 'sidebar' | 'rail' | 'folder' | 'empty' | 'name' | 'phone';
    /** The folder's name, for `name`. */
    name?: string;
    /** A folder to open first, for when the page shown is not one to add to. */
    goTo?: string | null;
    inMyDrive?: boolean;
    class?: string;
  }

  let { variant, name = '', goTo = null, inMyDrive = false, class: className = '' }: Props = $props();

  const hasDirectorySupport = supportsDirectoryUpload();

  /** The button the menu was opened from, while it is open. */
  let opener = $state<HTMLElement | null>(null);
  /** Where a right click opened it. */
  let at = $state<{ x: number; y: number } | null>(null);
  let focusLast = $state(false);
  let nameButton: HTMLButtonElement | undefined = $state();

  $effect(() => {
    if (variant !== 'name' || !asked || !nameButton) return;
    at = asked;
    asked = null;
    focusLast = false;
    opener = nameButton;
  });
  let fabButton: HTMLButtonElement | undefined = $state();
  let filesInput: HTMLInputElement | undefined = $state();
  let folderInput: HTMLInputElement | undefined = $state();

  function create(type: ModalType) {
    return () => {
      go();
      openCreateModal(type);
    };
  }

  function pick(input: () => HTMLInputElement | undefined) {
    return () => {
      pickedFor = goTo;
      mayUpload = captureIdentityWriteGuard();
      input()?.click();
    };
  }

  function go(href = goTo) {
    if (href && window.location.hash !== href) window.location.hash = href;
  }

  // Keep the chooser attached until it returns, then navigate and save to its intended folder.
  let pickedFor: string | null = null;
  let mayUpload = () => true;
  function uploadTarget(): UploadTarget {
    if (!pickedFor) return {};
    const route = parseRouteFromHash(pickedFor);
    go(pickedFor);
    pickedFor = null;
    return route.npub && route.treeName ? { drive: { scope: route.npub, treeName: route.treeName }, dirPath: route.path } : {};
  }

  // The kinds' icons come from DOCUMENT_KINDS, which UnoCSS does not read; named here so they are built:
  // i-lucide-file-text text-accent i-lucide-table-2 text-success i-lucide-presentation text-orange-500
  // i-lucide-clipboard-list text-violet-500
  const items: MenuItem[] = [
    { label: 'Folder', icon: 'i-lucide-folder text-warning', testid: 'new-folder', run: create('folder') },
    ...Object.values(DOCUMENT_KINDS)
      .filter((info) => info.ready)
      .map((info) => ({
        label: info.noun[0].toUpperCase() + info.noun.slice(1),
        icon: info.icon,
        testid: `new-${info.kind}`,
        run: create(info.kind),
      })),
    { label: 'Text file', icon: 'i-lucide-file-type', testid: 'new-text-file', run: create('file') },
    { label: 'Upload files', icon: 'i-lucide-file-up', testid: 'upload-files', run: pick(() => filesInput), divider: true },
    ...(hasDirectorySupport
      ? [{ label: 'Upload folder', icon: 'i-lucide-folder-up', testid: 'upload-folder', run: pick(() => folderInput) }]
      : []),
  ];

  function closeMenu(returnFocus: boolean) {
    const from = opener;
    opener = null;
    at = null;
    if (returnFocus) from?.focus();
  }

  function toggle(event: MouseEvent) {
    focusLast = false;
    at = null;
    opener = opener ? null : event.currentTarget as HTMLElement;
  }

  function onTriggerKeydown(event: KeyboardEvent) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    focusLast = event.key === 'ArrowUp';
    opener = event.currentTarget as HTMLElement;
  }

  /** What each of its buttons has. */
  let trigger = $derived({
    'aria-haspopup': 'menu' as const,
    'aria-expanded': opener !== null,
    'data-testid': 'new-menu',
    onclick: toggle,
    onkeydown: onTriggerKeydown,
  });

  function handleFileUpload(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (input.files?.length && mayUpload()) void uploadFiles(Array.from(input.files), uploadTarget());
    input.value = '';
  }

  function handleDirUpload(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (input.files?.length && mayUpload()) void uploadDirectory(readFilesFromWebkitDirectory(input.files), uploadTarget());
    input.value = '';
  }
</script>

<!-- On a phone the folder's New floats, so it takes no room in the header. -->
<div class="{variant === 'folder' ? 'contents sm:relative sm:block md:hidden' : 'relative'} {className}">
  {#if variant === 'name'}
    <button
      bind:this={nameButton}
      type="button"
      class="flex min-w-0 max-w-full items-center gap-1 rounded-lg px-1.5 py-0.5 text-left hover:bg-surface-2 {opener ? 'bg-surface-2' : ''}"
      {...trigger}
      data-testid="folder-name-new"
    >
      <span class="truncate">{name}</span>
      <span class="i-lucide-chevron-down shrink-0 text-base text-text-3"></span>
    </button>
  {:else if variant === 'empty'}
    <button type="button" class="btn-primary flex items-center gap-1.5" {...trigger} data-testid="empty-folder-new">
      <span class="i-lucide-plus text-lg"></span>
      New
    </button>
  {:else if variant === 'sidebar' || variant === 'rail'}
    <button
      type="button"
      class="flex h-14 items-center rounded-2xl text-sm font-medium text-text-1 shadow-sm ring-1 ring-surface-2 transition hover:bg-surface-2 hover:shadow {variant === 'rail' ? 'w-14 flex-col justify-center gap-0.5 text-xs' : 'w-28 gap-3 px-4'} {opener ? 'bg-surface-2' : 'bg-surface-0'}"
      aria-label="New"
      title={inMyDrive ? 'New in My Drive' : 'New'}
      {...trigger}
    >
      <span class="i-lucide-plus text-2xl"></span>
      <span>New</span>
    </button>
  {:else if variant === 'folder'}
    <button type="button" class="btn-ghost hidden sm:flex items-center gap-1.5" {...trigger}>
      <span class="i-lucide-plus text-lg"></span>
      New
    </button>
  {:else}
    <button
      bind:this={fabButton}
      type="button"
      class="sm:hidden fixed z-30 flex h-14 items-center justify-center gap-2 px-4 rounded-2xl bg-accent text-white shadow-lg shadow-black/25 transition-transform active:scale-95"
      style="right: calc(1rem + env(safe-area-inset-right)); bottom: calc(1.25rem + var(--drive-bottom-height, 0px) + env(safe-area-inset-bottom));"
      title="New"
      aria-label="New"
      {...trigger}
    >
      <span class="i-lucide-plus text-2xl"></span><span class="font-medium">New</span>
    </button>
  {/if}

  {#if opener}
    <Menu
      {items}
      label="New"
      heading={inMyDrive ? 'Create in My Drive' : variant === 'name' ? 'New' : null}
      headingOnDesktop
      {at}
      sheet={opener === fabButton}
      align={variant === 'folder' ? 'right' : 'left'}
      width="w-60"
      {focusLast}
      inside={[opener]}
      onClose={closeMenu}
    />
  {/if}

  <input
    bind:this={filesInput}
    type="file"
    multiple
    class="hidden"
    tabindex="-1"
    data-testid={variant === 'folder' && !inMyDrive ? 'upload-files-input' : undefined}
    onchange={handleFileUpload}
  />
  {#if hasDirectorySupport}
    <input
      bind:this={folderInput}
      type="file"
      webkitdirectory
      class="hidden"
      tabindex="-1"
      data-testid={variant === 'folder' && !inMyDrive ? 'upload-folder-input' : undefined}
      onchange={handleDirUpload}
    />
  {/if}
</div>
