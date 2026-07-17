import { describe, expect, it } from 'bun:test'
import { buildAdapterShim } from '../../../server/plugins/host/media'

// The adapter shim proxies every method to the plugin VM via an injectable
// dispatcher. We feed it a controlled worker result directly — no module
// mock — so the host-side upload-plan validation is exercised in isolation.
// (Mocking the workerPool module here would leak process-wide and poison the
// plugin runtime / worker-RPC suites that load later in the same test run.)
function adapter(workerValue: unknown) {
  return buildAdapterShim(
    {
      pluginId: 'acme.media',
      adapterId: 'acme.media.store',
      label: 'Acme media',
      roles: ['original'],
      servingMode: 'public-url',
      hasGetReadUrl: true,
      hasReadStream: false,
    },
    async () => workerValue,
  )
}

describe('plugin media adapter host boundary', () => {
  it('rejects plugin upload plans that try to use the host-only LOCAL transport', async () => {
    const workerValue = {
      storagePath: 'uploads/pwn.png',
      steps: [{
        method: 'LOCAL',
        url: 'file:///tmp/pwn.png',
        headers: {},
      }],
      expiresAt: Date.now() + 60_000,
    }

    await expect(adapter(workerValue).beginWrite({
      mimeType: 'image/png',
      suggestedStoragePath: 'uploads/pwn.png',
      contentHash: '0'.repeat(64),
      sizeBytes: 1,
      role: 'original',
    })).rejects.toThrow(/malformed upload plan/i)
  })

  it('rejects malformed plugin upload plans instead of casting worker output', async () => {
    const workerValue = {
      storagePath: 'uploads/pwn.png',
      steps: [{
        method: 'PUT',
        url: 'https://storage.example/upload',
        headers: [],
      }],
      expiresAt: Date.now() + 60_000,
    }

    await expect(adapter(workerValue).beginWrite({
      mimeType: 'image/png',
      suggestedStoragePath: 'uploads/pwn.png',
      contentHash: '0'.repeat(64),
      sizeBytes: 1,
      role: 'original',
    })).rejects.toThrow(/malformed upload plan/i)
  })
})
