/**
 * Tracks whether this device's own My Drive changes have been sent out.
 *
 * Local edits appear immediately in the Drive while their blocks upload and the
 * signed root is sent. Surfacing pending, active, or failed publishes lets the
 * user see at once when a change (such as a folder deletion) has not left this
 * device yet, and retry it without reloading.
 */
import { writable } from 'svelte/store';
import { toHex } from '@hashtree/core';
import { treeRootRegistry } from '../TreeRootRegistry';
import { DRIVE_ROOT_NAME } from '../drive/setup';
import { isUnpublishedOwnWrite, requeueUnpublishedRoots } from './unpublishedRoots';

export type OwnDriveSyncPhase = 'up-to-date' | 'syncing' | 'pending' | 'error';

export interface OwnDriveSyncStatus {
  profileId: string | null;
  phase: OwnDriveSyncPhase;
  detail: string;
  pendingSince: number | null;
  lastSyncedAt: number | null;
}

export const OWN_SYNC_LABEL: Record<OwnDriveSyncPhase, string> = {
  'up-to-date': 'Up to date',
  syncing: 'Syncing…',
  pending: 'Waiting to sync',
  error: 'Sync failed',
};

const UP_TO_DATE_DETAIL = 'All changes on this device have been sent';
const SYNCING_DETAIL = 'Sending recent changes to your other devices';
const PENDING_DETAIL = 'Changes on this device are waiting to sync';
const OFFLINE_DETAIL = 'You are offline. Changes will sync when you reconnect.';
const UPLOAD_ERROR_DETAIL = 'Could not upload recent changes. Will try again automatically.';
const SEND_ERROR_DETAIL = 'Could not send recent changes. Will try again automatically.';

const initial = (profileId: string | null = null): OwnDriveSyncStatus => ({
  profileId,
  phase: 'up-to-date',
  detail: UP_TO_DATE_DETAIL,
  pendingSince: null,
  lastSyncedAt: null,
});

export const ownDriveSyncStatus = writable<OwnDriveSyncStatus>(initial());

let activeProfile: string | null = null;
let stopRegistryWatch: (() => void) | null = null;
let inFlightCount = 0;

function hasDirtyMainWrite(profileId: string): boolean {
  return isUnpublishedOwnWrite(treeRootRegistry.get(profileId, DRIVE_ROOT_NAME));
}

function syncFromRegistry(profileId: string): void {
  const dirty = hasDirtyMainWrite(profileId);
  ownDriveSyncStatus.update((current) => {
    if (current.profileId !== profileId) return current;
    if (dirty) {
      if (current.phase === 'syncing' || current.phase === 'error') {
        return { ...current, pendingSince: current.pendingSince ?? Date.now() };
      }
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      return {
        ...current,
        phase: 'pending',
        detail: offline ? OFFLINE_DETAIL : PENDING_DETAIL,
        pendingSince: current.pendingSince ?? Date.now(),
      };
    }
    if (inFlightCount > 0) return current;
    return {
      ...current,
      phase: 'up-to-date',
      detail: UP_TO_DATE_DETAIL,
      pendingSince: null,
    };
  });
}

/** Follows unpublished own-write state for `profileId`. Safe to call repeatedly. */
export function watchOwnDriveSync(profileId: string | null): void {
  if (profileId === activeProfile) {
    if (profileId) syncFromRegistry(profileId);
    return;
  }
  stopRegistryWatch?.();
  stopRegistryWatch = null;
  activeProfile = profileId;
  inFlightCount = 0;
  ownDriveSyncStatus.set(initial(profileId));
  if (!profileId) return;
  stopRegistryWatch = typeof treeRootRegistry.subscribe === 'function'
    ? treeRootRegistry.subscribe(profileId, DRIVE_ROOT_NAME, () => {
      if (activeProfile === profileId) syncFromRegistry(profileId);
    })
    : null;
  syncFromRegistry(profileId);
}

export function noteDriveSyncStarted(profileId: string): void {
  if (activeProfile !== profileId) watchOwnDriveSync(profileId);
  inFlightCount += 1;
  ownDriveSyncStatus.update((current) => ({
    ...current,
    profileId,
    phase: 'syncing',
    detail: SYNCING_DETAIL,
    pendingSince: current.pendingSince ?? Date.now(),
  }));
}

export function noteDriveSyncSuperseded(profileId: string): void {
  if (activeProfile !== profileId) return;
  inFlightCount = Math.max(0, inFlightCount - 1);
  if (inFlightCount === 0) syncFromRegistry(profileId);
}

export function noteDriveSyncSucceeded(profileId: string, publishedHash?: Uint8Array): void {
  if (activeProfile !== profileId) return;
  inFlightCount = Math.max(0, inFlightCount - 1);
  const record = treeRootRegistry.get(profileId, DRIVE_ROOT_NAME);
  const stillDirtyNewer = isUnpublishedOwnWrite(record)
    && (!publishedHash || !record?.hash || toHex(record.hash) !== toHex(publishedHash));
  ownDriveSyncStatus.update((current) => {
    if (current.profileId !== profileId) return current;
    if (stillDirtyNewer || inFlightCount > 0) {
      return {
        ...current,
        phase: inFlightCount > 0 ? 'syncing' : 'pending',
        detail: inFlightCount > 0 ? SYNCING_DETAIL : PENDING_DETAIL,
        lastSyncedAt: Date.now(),
      };
    }
    return {
      ...current,
      phase: 'up-to-date',
      detail: UP_TO_DATE_DETAIL,
      pendingSince: null,
      lastSyncedAt: Date.now(),
    };
  });
}

export function noteDriveSyncFailed(profileId: string, reason: 'upload' | 'send'): void {
  if (activeProfile !== profileId) return;
  inFlightCount = Math.max(0, inFlightCount - 1);
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  ownDriveSyncStatus.update((current) => {
    if (current.profileId !== profileId) return current;
    return {
      ...current,
      phase: offline ? 'pending' : 'error',
      detail: offline ? OFFLINE_DETAIL : (reason === 'upload' ? UPLOAD_ERROR_DETAIL : SEND_ERROR_DETAIL),
      pendingSince: current.pendingSince ?? Date.now(),
    };
  });
}

/** Triggers an immediate retry for any unpublished changes on this device. */
export async function retryOwnDriveSync(): Promise<void> {
  requeueUnpublishedRoots(treeRootRegistry);
  const { flushPendingPublishes } = await import('../treeRootCache');
  await flushPendingPublishes();
}
