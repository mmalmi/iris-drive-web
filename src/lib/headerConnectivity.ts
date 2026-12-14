import { summarizeConnectivityState } from '@iris/hashtree-app/relayStatusSnapshot';

export const HEADER_CONNECTIVITY_WARNING_STARTUP_GRACE_MS = 3_000;

export function shouldShowHeaderConnectivityIndicator(options: {
  showConnectivityInHeader: boolean;
  connectedRelays: number;
  connectedPeers: number;
  startupGraceElapsed: boolean;
}): boolean {
  if (options.showConnectivityInHeader) return true;

  return options.startupGraceElapsed
    && options.connectedRelays + options.connectedPeers === 0;
}

export interface ConnectivityIndicatorDisplayInput {
  isOnline: boolean;
  connectedRelays: number;
  configuredRelayCount: number;
  peerCount: number;
  followsPeers: number;
  primaryTransport?: string | null;
  isDaemonTransport?: boolean;
}

export interface ConnectivityIndicatorDisplay {
  color: string;
  title: string;
}

export function resolveConnectivityIndicatorDisplay(
  input: ConnectivityIndicatorDisplayInput,
): ConnectivityIndicatorDisplay {
  const summary = summarizeConnectivityState({
    connectedRelays: input.connectedRelays,
    configuredRelays: input.configuredRelayCount,
    connectedPeers: input.peerCount,
    followsPeers: input.followsPeers,
    online: input.isOnline,
  });

  if (summary.status === 'disconnected') {
    if (!input.isOnline) {
      return { color: '#f85149', title: summary.label };
    }
    if (input.primaryTransport) {
      return {
        color: '#d29922',
        title: input.isDaemonTransport
          ? `Connecting via embedded daemon relay (${input.primaryTransport})`
          : `Connecting to ${input.primaryTransport}`,
      };
    }
    return { color: '#f85149', title: summary.label };
  }

  if (summary.connectedPeers > 0) {
    return {
      color: summary.followsPeers > 0 ? '#58a6ff' : '#3fb950',
      title: summary.label,
    };
  }

  if (summary.connectedRelays > 0) {
    return {
      color: '#d29922',
      title: input.isDaemonTransport && input.primaryTransport
        ? `Embedded daemon relay connected (${input.primaryTransport}), no peers`
        : summary.label,
    };
  }

  if (input.primaryTransport) {
    return {
      color: '#d29922',
      title: input.isDaemonTransport
        ? `Connecting via embedded daemon relay (${input.primaryTransport})`
        : `Connecting to ${input.primaryTransport}`,
    };
  }

  return {
    color: '#d29922',
    title: summary.label,
  };
}
