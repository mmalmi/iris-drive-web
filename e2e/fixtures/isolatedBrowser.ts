import { test as base, expect } from "@playwright/test"
import {
  createDenyProxy,
  createIsolatedBrowserFixture,
  type DenyProxy,
  type RejectedProxyRequest,
} from "@iris/release-tools/isolatedBrowser"

export { createDenyProxy, type DenyProxy, type RejectedProxyRequest }

const fixture = createIsolatedBrowserFixture({ test: base, expect })
export const test = fixture.test as ReturnType<typeof base.extend<{
  networkBoundary: DenyProxy
  allowedArtifactOrigin: string | undefined
}>>
export { expect }
export const assertWorkerNetworkBlocked = fixture.assertWorkerNetworkBlocked
