import { describe, expect, it } from 'vitest';
import {
  resolveConnectivityIndicatorDisplay,
  shouldShowHeaderConnectivityIndicator,
} from '../src/lib/headerConnectivity';

describe('shouldShowHeaderConnectivityIndicator', () => {
  it('keeps a healthy connection out of the header by default', () => {
    expect(shouldShowHeaderConnectivityIndicator({
      showConnectivityInHeader: false,
      connectedRelays: 2,
      connectedPeers: 3,
      startupGraceElapsed: true,
    })).toBe(false);
  });

  it('shows an offline warning after the startup grace period', () => {
    expect(shouldShowHeaderConnectivityIndicator({
      showConnectivityInHeader: false,
      connectedRelays: 0,
      connectedPeers: 0,
      startupGraceElapsed: true,
    })).toBe(true);
  });

  it('does not flash an offline warning while connections initialize', () => {
    expect(shouldShowHeaderConnectivityIndicator({
      showConnectivityInHeader: false,
      connectedRelays: 0,
      connectedPeers: 0,
      startupGraceElapsed: false,
    })).toBe(false);
  });

  it('honors the explicit always-show preference', () => {
    expect(shouldShowHeaderConnectivityIndicator({
      showConnectivityInHeader: true,
      connectedRelays: 1,
      connectedPeers: 0,
      startupGraceElapsed: false,
    })).toBe(true);
  });
});

describe('resolveConnectivityIndicatorDisplay', () => {
  it('shows connected green/blue P2P status when 0 relays are configured and peers are connected', () => {
    expect(resolveConnectivityIndicatorDisplay({
      isOnline: true,
      connectedRelays: 0,
      configuredRelayCount: 0,
      peerCount: 2,
      followsPeers: 0,
    })).toEqual({
      color: '#3fb950',
      title: '2 peers (P2P)',
    });

    expect(resolveConnectivityIndicatorDisplay({
      isOnline: true,
      connectedRelays: 0,
      configuredRelayCount: 0,
      peerCount: 1,
      followsPeers: 1,
    })).toEqual({
      color: '#58a6ff',
      title: '1 follow (P2P)',
    });
  });

  it('shows disconnected red status when neither relays nor peers are connected', () => {
    expect(resolveConnectivityIndicatorDisplay({
      isOnline: true,
      connectedRelays: 0,
      configuredRelayCount: 0,
      peerCount: 0,
      followsPeers: 0,
    })).toEqual({
      color: '#f85149',
      title: 'No relays configured',
    });
  });
});
