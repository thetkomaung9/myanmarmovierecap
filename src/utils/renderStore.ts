export type RenderKind = 'final' | 'veo' | 'free_motion' | 'other';

export interface SavedRenderInput {
  id?: string;
  projectId: string;
  fileName: string;
  mimeType: string;
  blob: Blob;
  size?: number;
  createdAt?: string;
  duration?: number;
  width?: number;
  height?: number;
  srtText?: string;
  srtFileName?: string;
  kind?: RenderKind;
}

export interface SavedRenderRecord {
  id: string;
  projectId: string;
  fileName: string;
  mimeType: string;
  blob: Blob;
  size: number;
  createdAt: string;
  duration: number;
  width?: number;
  height?: number;
  srtText?: string;
  srtFileName?: string;
  kind?: RenderKind;
}

const DB_NAME = 'recapmm_renders_db_v1';
const DB_VERSION = 1;
const STORE_NAME = 'renders';
export const RENDERS_UPDATED_EVENT = 'recapmm:renders-updated';

function openRenderDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function emitRendersUpdated(): void {
  try {
    window.dispatchEvent(new CustomEvent(RENDERS_UPDATED_EVENT));
  } catch {
    // Ignore SSR/non-window contexts
  }
}

export async function probeVideoMetadata(blob: Blob): Promise<{
  duration: number;
  width: number;
  height: number;
}> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;

    let settled = false;
    const finish = (duration: number, width: number, height: number) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve({ duration, width, height });
    };

    const timeoutId = window.setTimeout(() => finish(0, 0, 0), 3000);

    video.onloadedmetadata = () => {
      window.clearTimeout(timeoutId);
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      finish(Number(dur.toFixed(2)), video.videoWidth || 0, video.videoHeight || 0);
    };
    video.onerror = () => {
      window.clearTimeout(timeoutId);
      finish(0, 0, 0);
    };
    video.src = url;
  });
}

export async function saveRender(input: SavedRenderInput): Promise<SavedRenderRecord> {
  const record: SavedRenderRecord = {
    id:
      input.id ||
      `rnd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    projectId: input.projectId,
    fileName: input.fileName,
    mimeType: input.mimeType || input.blob.type || 'video/mp4',
    blob: input.blob,
    size: typeof input.size === 'number' ? input.size : input.blob.size,
    createdAt: input.createdAt || new Date().toISOString(),
    duration: typeof input.duration === 'number' ? input.duration : 0,
    width: input.width,
    height: input.height,
    srtText: input.srtText,
    srtFileName: input.srtFileName,
    kind: input.kind || 'other',
  };

  const db = await openRenderDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }

  emitRendersUpdated();
  return record;
}

export async function listRenders(projectId: string): Promise<SavedRenderRecord[]> {
  try {
    const db = await openRenderDb();
    try {
      const items = await new Promise<SavedRenderRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const index = store.index('projectId');
        const req = index.getAll(projectId);
        req.onsuccess = () =>
          resolve(Array.isArray(req.result) ? (req.result as SavedRenderRecord[]) : []);
        req.onerror = () => reject(req.error);
      });
      return items.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export async function getRender(id: string): Promise<SavedRenderRecord | null> {
  try {
    const db = await openRenderDb();
    try {
      const item = await new Promise<SavedRenderRecord | null>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => resolve((req.result as SavedRenderRecord) || null);
        req.onerror = () => reject(req.error);
      });
      return item;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function deleteRender(id: string): Promise<void> {
  try {
    const db = await openRenderDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    emitRendersUpdated();
  } catch {
    // Ignore IndexedDB error
  }
}
