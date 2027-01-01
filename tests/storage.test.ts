import { expect, test } from 'bun:test'
import { combinedStorage, storageReferences } from '../storage'

test('fleet scans deduplicate buckets and stay on the first readable endpoint', () => {
  const instance = (endpoint: string, files: string) => ({
    name: files, compose: '',
    env: {
      S3_ENDPOINT_URL: endpoint, AWS_ACCESS_KEY_ID: 'key', AWS_SECRET_ACCESS_KEY: 'secret',
      S3_STORAGE_EXPORTS_BUCKET: 'exports', S3_STORAGE_SNAPSHOT_IMPORTS_BUCKET: 'imports',
      S3_STORAGE_MODULES_BUCKET: 'modules', S3_STORAGE_FILES_BUCKET: files, S3_STORAGE_SEARCH_BUCKET: 'search',
    },
  })
  const fleet = [instance('', 'local'), instance('a', 'one'), instance('b', 'other'), instance('a', 'two')]
  expect(combinedStorage(fleet, {}).buckets).toEqual(['exports', 'imports', 'modules', 'one', 'search', 'two'])
  expect(() => combinedStorage([], {})).toThrow('No instance has readable S3 settings')
})

test('provisioning distinguishes missing team keys from an unreadable team', () => {
  const template = 'AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID}'
  expect(storageReferences(template, new Set())).toEqual({
    readable: true, missing: ['R2_ACCESS_KEY_ID'], env: { AWS_ACCESS_KEY_ID: '{{team.R2_ACCESS_KEY_ID}}' },
  })
  expect(storageReferences(template, null).readable).toBe(false)
})
