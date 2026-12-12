// Encrypted-at-rest keystore for HOT and WARM keys.
// COLD keys never touch this machine: they live on a hardware wallet and
// appear here only as public addresses in the registry.
//
// File format (JSON): { version, address, kdf: scrypt params, salt, iv, tag, ciphertext }
// Secret key = 64-byte Solana secret key, encrypted with AES-256-GCM using a
// key derived from a passphrase via scrypt. The passphrase comes from the
// environment / secret manager at process start, never from disk.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { Keypair } from "@solana/web3.js";

const SCRYPT: { N: number; r: number; p: number; maxmem: number } = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

export interface EncryptedKeyFile {
  version: 1;
  address: string;
  kdf: { name: "scrypt"; N: number; r: number; p: number };
  salt: string; // hex
  iv: string; // hex, 12 bytes
  tag: string; // hex, 16 bytes
  ciphertext: string; // hex
}

function deriveKey(passphrase: string, salt: Buffer, kdf = SCRYPT): Buffer {
  if (passphrase.length < 16) throw new Error("keystore passphrase must be >= 16 chars");
  return scryptSync(passphrase, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT.maxmem });
}

export function encryptKeypair(kp: Keypair, passphrase: string): EncryptedKeyFile {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  // Bind the ciphertext to the address so files can't be swapped.
  cipher.setAAD(Buffer.from(kp.publicKey.toBase58()));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(kp.secretKey)), cipher.final()]);
  key.fill(0);
  return {
    version: 1,
    address: kp.publicKey.toBase58(),
    kdf: { name: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p },
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    ciphertext: ciphertext.toString("hex"),
  };
}

export function decryptKeypair(file: EncryptedKeyFile, passphrase: string): Keypair {
  if (file.version !== 1) throw new Error(`unsupported keyfile version ${file.version}`);
  const key = deriveKey(passphrase, Buffer.from(file.salt, "hex"), { ...SCRYPT, ...file.kdf });
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(file.iv, "hex"));
  decipher.setAAD(Buffer.from(file.address));
  decipher.setAuthTag(Buffer.from(file.tag, "hex"));
  const secret = Buffer.concat([decipher.update(Buffer.from(file.ciphertext, "hex")), decipher.final()]);
  key.fill(0);
  const kp = Keypair.fromSecretKey(new Uint8Array(secret));
  secret.fill(0);
  if (kp.publicKey.toBase58() !== file.address) throw new Error("keyfile address mismatch");
  return kp;
}

export function writeKeyFile(path: string, file: EncryptedKeyFile): void {
  writeFileSync(path, JSON.stringify(file, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function readKeyFile(path: string): EncryptedKeyFile {
  return JSON.parse(readFileSync(path, "utf8")) as EncryptedKeyFile;
}

/** Load a key using a passphrase taken from a named env var, then scrub the var. */
export function loadKeyFromEnv(path: string, envVar: string): Keypair {
  const pass = process.env[envVar];
  if (!pass) throw new Error(`missing passphrase env var ${envVar}`);
  delete process.env[envVar];
  return decryptKeypair(readKeyFile(path), pass);
}
