import {storageNamespace} from './chain-config.js'

// Finish an in-flight request under its existing key so a reload cannot resubmit it.
export function pendingSessionKey(fields) {
  const suffix = fields.join(':')
  const previous = 'folio:' + suffix
  try {
    if (sessionStorage.getItem(previous) !== null) return previous
  } catch { /* Storage may be disabled. */ }
  return storageNamespace + ':' + suffix
}
