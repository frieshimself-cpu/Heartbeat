// Transitional re-export: key storage now lives in src/inventory.ts.
export { encryptKeypair, decryptKeypair, writeKeyFile, readKeyFile, loadKeyFromEnv } from "../inventory.ts";
export type { EncryptedKeyFile } from "../types.ts";
