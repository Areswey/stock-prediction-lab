import { normalizePublicCase } from "./publicCases.js?v=20260627-2";

const DB_NAME = "bazi-public-case-store";
const STORE_NAME = "publicCases";
const DB_VERSION = 1;

export async function loadPublicCases() {
  return withStore("readonly", (store) => requestToPromise(store.getAll())).then(cases => cases.map(item => normalizePublicCase(item, { rejectInvalid: false }))).catch(() => loadFallback());
}

export async function savePublicCases(cases) {
  const normalized = cases.map(item => normalizePublicCase(item));
  try {
    await withStore("readwrite", async (store, transaction) => {
      for (const item of normalized) store.put(item);
      await transactionToPromise(transaction);
    });
  } catch {
    const merged = mergeCases(loadFallback(), normalized);
    localStorage.setItem("baziPublicCases", JSON.stringify(merged));
  }
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, action) {
  const db = await openDb();
  try {
    const transaction = db.transaction(STORE_NAME, mode);
    const store = transaction.objectStore(STORE_NAME);
    return await action(store, transaction);
  } finally {
    db.close();
  }
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionToPromise(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function loadFallback() {
  try {
    return JSON.parse(localStorage.getItem("baziPublicCases") || "[]").map(item => normalizePublicCase(item,{rejectInvalid:false}));
  } catch {
    return [];
  }
}

function mergeCases(current, incoming) {
  const map = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) map.set(item.id, item);
  return [...map.values()];
}
