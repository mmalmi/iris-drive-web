import { createTransportUsageStore } from '@iris/hashtree-app/transportUsage';

export {
  DEFAULT_RELAY_BANDWIDTH,
  DEFAULT_TRANSPORT_USAGE_STORAGE_KEY,
  TRANSPORT_KINDS,
  TransportUsageLedger,
  createEmptyTransportUsageMap,
  createTransportUsageStore,
  getTransportUsageTotals,
  type CreateTransportUsageStoreOptions,
  type PeerUsageSample,
  type RelayBandwidthServerUsage,
  type RelayBandwidthState,
  type TransportKind,
  type TransportUsageMap,
  type TransportUsageSourceEntry,
  type TransportUsageState,
  type TransportUsageStorageLike,
  type TransportUsageStore,
  type TransportUsageTotals,
} from '@iris/hashtree-app/transportUsage';

export const transportUsageStore = createTransportUsageStore();
