import { get, writable } from 'svelte/store';

/** Only populated after checking the enrollment and individual editor's signature. */
export const editLinkEditors = writable<Record<string, string[]>>({});

export function rememberEditor(topic: string, key: string): void {
  if (get(editLinkEditors)[topic]?.includes(key)) return;
  editLinkEditors.update(all => ({ ...all, [topic]: [...(all[topic] ?? []), key] }));
}
