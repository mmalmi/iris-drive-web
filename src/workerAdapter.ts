/**
 * Worker Adapter public entrypoint.
 * Implementation is split by API surface to keep each module small.
 */
import type {
  WorkerPeerStats as PeerStats,
  WorkerRelayStats as RelayStats,
  WorkerBlossomBandwidthStats as BlossomBandwidthStats,
  WorkerBlossomServerStatus as BlossomServerStatus,
  WorkerBlossomUploadProgress as BlossomUploadProgress,
} from '@hashtree/core';
import { nostr } from './nostr/client';
import { WorkerAdapterSocial } from './workerAdapterSocial';
import type { WorkerAdapterConfig, WorkerConstructor } from './workerAdapterCore';

export class WorkerAdapter extends WorkerAdapterSocial {}

export type BackendAdapter = Omit<WorkerAdapter, 'setP2PProvider' | 'setNostrSource' | 'queryEvents' | 'ingestEvents' | 'onIdentityChange' | 'refreshSocialGraph' | 'runDriveBackup' | 'stopDriveBackup' | 'onDriveBackupProgress' | 'measureDriveHolding' | 'recover'> & {
  measureDriveHolding?: WorkerAdapter['measureDriveHolding'];
  runDriveBackup?: WorkerAdapter['runDriveBackup'];
  stopDriveBackup?: WorkerAdapter['stopDriveBackup'];
  onDriveBackupProgress?: WorkerAdapter['onDriveBackupProgress'];
  refreshSocialGraph?: WorkerAdapter['refreshSocialGraph'];
  setP2PProvider?: WorkerAdapter['setP2PProvider'];
  setNostrSource?: WorkerAdapter['setNostrSource'];
  queryEvents?: WorkerAdapter['queryEvents'];
  ingestEvents?: WorkerAdapter['ingestEvents'];
  onIdentityChange?: WorkerAdapter['onIdentityChange'];
  recover?: WorkerAdapter['recover'];
};

let instance: BackendAdapter | null = null;

// Expose on window for tests to reliably access (avoids Vite module duplication issues)
declare global {
  interface Window {
    __workerAdapter?: BackendAdapter | null;
  }
}

export function getWorkerAdapter(): BackendAdapter | null {
  return instance;
}

export function setWorkerAdapterInstance(adapter: BackendAdapter | null): void {
  instance = adapter;

  if (typeof window !== 'undefined') {
    window.__workerAdapter = instance;
  }
}

export async function initWorkerAdapter(
  workerFactory: WorkerConstructor,
  config: WorkerAdapterConfig
): Promise<WorkerAdapter> {
  if (instance) {
    return instance as WorkerAdapter;
  }

  instance = new WorkerAdapter(workerFactory, config);
  await (instance as WorkerAdapter).init();

  // Expose on window for tests
  if (typeof window !== 'undefined') {
    window.__workerAdapter = instance;
  }

  return instance as WorkerAdapter;
}

export function closeWorkerAdapter(): void {
  nostr.setBackend(undefined);
  if (instance) {
    instance.setP2PProvider?.(null);
    instance.close();
    instance = null;
  }
  void import('./lib/driveFipsRuntime').then(({ stopDriveFipsRuntime }) => stopDriveFipsRuntime());
}

// Re-export types for consumers
export type { PeerStats, RelayStats };
export type {
  BlossomBandwidthStats as WorkerBlossomBandwidthStats,
  BlossomServerStatus as WorkerBlossomServerStatus,
  BlossomUploadProgress as WorkerBlossomUploadProgress,
};
