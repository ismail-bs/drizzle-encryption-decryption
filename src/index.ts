/**
 * Public API. Everything exported here is covered by semantic versioning;
 * nothing else is.
 */
export {
  createEncryption,
  encryptedCheck,
  searchIndex,
  type EncryptedColumnOptions,
  type Encryption,
  type EncryptionOptions,
} from './columns';
export { generateKey, type KeyInput, type SearchKeyInput } from './crypto';
export {
  DecryptionError,
  EncryptionConfigError,
  EncryptionError,
  ErrorCodes,
  KeysUnavailableError,
  UnsupportedQueryError,
  type ErrorCode,
} from './errors';
export { excluded } from './guard';
export {
  createKeyProvider,
  type KeyMaterial,
  type KeyProvider,
  type KeyProviderOptions,
} from './keys';
export {
  encryptionStatus,
  reencrypt,
  type ColumnStatus,
  type Database,
  type ReencryptOptions,
  type ReencryptResult,
} from './maintenance';
