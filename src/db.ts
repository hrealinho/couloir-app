// Minimal promise wrapper around IndexedDB. Everything the app keeps
// (tracks, original GPX/FIT files, offline regions, map files, settings)
// lives on the device.

const DB_NAME = 'couloir';
const DB_VERSION = 2; // 2: + trails (OSM path network per offline area)
export type StoreName = 'tracks' | 'regions' | 'files' | 'kv' | 'trails';

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('regions')) db.createObjectStore('regions', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('trails')) db.createObjectStore('trails', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name: StoreName, mode: IDBTransactionMode) {
  return (await open()).transaction(name, mode).objectStore(name);
}

export async function getAll<T>(name: StoreName): Promise<T[]> {
  return wrap((await store(name, 'readonly')).getAll()) as Promise<T[]>;
}
export async function get<T>(name: StoreName, key: IDBValidKey): Promise<T | undefined> {
  return wrap((await store(name, 'readonly')).get(key)) as Promise<T | undefined>;
}
export async function put(name: StoreName, value: unknown, key?: IDBValidKey) {
  return wrap((await store(name, 'readwrite')).put(value, key));
}
export async function del(name: StoreName, key: IDBValidKey) {
  return wrap((await store(name, 'readwrite')).delete(key));
}

export const kv = {
  get: <T>(key: string) => get<T>('kv', key),
  set: (key: string, value: unknown) => put('kv', value, key),
  del: (key: string) => del('kv', key),
};

export function uid(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
