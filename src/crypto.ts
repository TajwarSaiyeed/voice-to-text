import { bytesToBase64 } from './base64';
import { STORAGE_KEYS, isStoredApiKey, type StoredApiKey } from './messages';

const DB_NAME = 'vtt';
const STORE_NAME = 'keys';
const MASTER_KEY_ID = 'master';

let dbPromise: Promise<IDBDatabase> | null = null;

function openKeyDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('Failed to open key database.'));
    };
  });
  return dbPromise;
}

function readStoredKey(db: IDBDatabase): Promise<CryptoKey | null> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(MASTER_KEY_ID);
    req.onsuccess = () => resolve(req.result instanceof CryptoKey ? req.result : null);
    req.onerror = () => reject(req.error ?? new Error('Failed to read encryption key.'));
  });
}

function storeKeyIfAbsent(db: IDBDatabase, newKey: CryptoKey): Promise<CryptoKey> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(MASTER_KEY_ID);
    getReq.onsuccess = () => {
      if (getReq.result instanceof CryptoKey) {
        resolve(getReq.result);
        return;
      }
      store.put(newKey, MASTER_KEY_ID);
      tx.oncomplete = () => resolve(newKey);
    };
    getReq.onerror = () => reject(getReq.error ?? new Error('Failed to read encryption key.'));
    tx.onerror = () => reject(tx.error ?? new Error('Failed to store encryption key.'));
  });
}

/**
 * Returns the non-extractable AES-GCM-256 CryptoKey from IndexedDB,
 * creating and persisting it on first use.
 */
async function getOrCreateMasterKey(): Promise<CryptoKey> {
  const db = await openKeyDb();
  const existing = await readStoredKey(db);
  if (existing) return existing;

  const generated = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return storeKeyIfAbsent(db, generated);
}

function base64ToBytes(base64: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encrypts the Gemini API key with AES-GCM and stores { iv, ciphertext }
 * in chrome.storage.local (never chrome.storage.sync).
 */
export async function saveEncryptedApiKey(apiKey: string): Promise<string> {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error('API key cannot be empty.');
  }

  const masterKey = await getOrCreateMasterKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(trimmed);
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    masterKey,
    encoded
  );

  const encryptedApiKey: StoredApiKey = {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuffer)),
  };
  const apiKeyLast4 = trimmed.length >= 4 ? trimmed.slice(-4) : '';

  await chrome.storage.local.set({
    [STORAGE_KEYS.encryptedApiKey]: encryptedApiKey,
    [STORAGE_KEYS.apiKeyLast4]: apiKeyLast4,
  });

  return apiKeyLast4;
}

/**
 * Decrypts and returns the stored Gemini API key, or null if none is saved.
 * Should only be called from the background service worker right before an API request.
 */
export async function getDecryptedApiKey(): Promise<string | null> {
  const stored = await chrome.storage.local.get<Record<string, unknown>>(
    STORAGE_KEYS.encryptedApiKey
  );
  const entry = stored[STORAGE_KEYS.encryptedApiKey];
  if (!isStoredApiKey(entry)) {
    return null;
  }

  const db = await openKeyDb();
  const masterKey = await readStoredKey(db);
  if (!masterKey) {
    throw new Error(
      'Encryption key missing from browser storage. Please re-save your API key in settings.'
    );
  }

  const iv = base64ToBytes(entry.iv);
  const ciphertext = base64ToBytes(entry.ciphertext);
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    masterKey,
    ciphertext
  );

  return new TextDecoder().decode(plainBuffer);
}

export async function removeEncryptedApiKey(): Promise<void> {
  await chrome.storage.local.remove([STORAGE_KEYS.encryptedApiKey, STORAGE_KEYS.apiKeyLast4]);
}
