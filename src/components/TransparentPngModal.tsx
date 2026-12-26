import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Download,
  Eraser,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Paintbrush,
  RotateCcw,
  Sparkles,
  Undo2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { listSavedVisuals, SavedVisualRecord, saveVisualToLibrary } from '../utils/visualLibraryStorage';
import type { BgRemoverWorkerResponse } from '../workers/bgRemoverWorker';

type BgTool = 'auto' | 'wand' | 'erase' | 'restore';

interface LoadedSourceImage {
  fileName: string;
  width: number;
  height: number;
  /** Original RGBA pixel buffer (working resolution <= 1024px max side) */
  origRgba: Uint8ClampedArray;
  /** Current editable alpha mask (0..255 per pixel) */
  alphaMask: Uint8ClampedArray;
  hadNativeAlpha: boolean;
}

interface TransparentPngModalProps {
  isOpen: boolean;
  /** Optional initial image URL when editing an existing PNG shape */
  initialImageUrl?: string;
  initialFileName?: string;
  mode?: 'create' | 'edit';
  onCancel: () => void;
  onConfirm: (objectUrl: string, fileName: string, file: File) => void;
}

interface MaskUndoPatch {
  indices: Uint32Array;
  prevValues: Uint8Array;
}

function buildMaskUndoPatch(before: Uint8ClampedArray, after: Uint8ClampedArray): MaskUndoPatch | null {
  const len = Math.min(before.length, after.length);
  let changedCount = 0;
  for (let i = 0; i < len; i++) {
    if (before[i] !== after[i]) changedCount++;
  }
  if (changedCount === 0) return null;
  const indices = new Uint32Array(changedCount);
  const prevValues = new Uint8Array(changedCount);
  let k = 0;
  for (let i = 0; i < len; i++) {
    if (before[i] !== after[i]) {
      indices[k] = i;
      prevValues[k] = before[i];
      k++;
    }
  }
  return { indices, prevValues };
}

function applyMaskUndoPatch(current: Uint8ClampedArray, patch: MaskUndoPatch): Uint8ClampedArray {
  const next = new Uint8ClampedArray(current);
  for (let k = 0; k < patch.indices.length; k++) {
    const idx = patch.indices[k];
    if (idx < next.length) next[idx] = patch.prevValues[k];
  }
  return next;
}

export const TransparentPngModal: React.FC<TransparentPngModalProps> = ({
  isOpen,
  initialImageUrl,
  initialFileName,
  mode = 'create',
  onCancel,
  onConfirm,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const undoStackRef = useRef<MaskUndoPatch[]>([]);
  const brushStartMaskRef = useRef<Uint8ClampedArray | null>(null);
  const latestSourceRef = useRef<LoadedSourceImage | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const workerReqIdRef = useRef(0);
  const pendingJobsRef = useRef<
    Map<number, { resolve: (mask: Uint8ClampedArray) => void; reject: (err: Error) => void }>
  >(new Map());
  const activeMaskJobRef = useRef(0);

  const [source, setSource] = useState<LoadedSourceImage | null>(null);
  const [loadingImage, setLoadingImage] = useState(false);
  const [processingMask, setProcessingMask] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [tool, setTool] = useState<BgTool>('auto');
  const [tolerance, setTolerance] = useState(28);
  const [softEdge, setSoftEdge] = useState(1);
  const [includeInnerPockets, setIncludeInnerPockets] = useState(false);
  const [brushSize, setBrushSize] = useState(28);
  const [previewOnBlack, setPreviewOnBlack] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [savedImages, setSavedImages] = useState<Array<{ rec: SavedVisualRecord; url: string }>>([]);
  const [undoCount, setUndoCount] = useState(0);
  const [autoCutApplied, setAutoCutApplied] = useState(false);

  const ensureWorker = useCallback((): Worker => {
    if (!workerRef.current) {
      const worker = new Worker(new URL('../workers/bgRemoverWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent<BgRemoverWorkerResponse>) => {
        const pending = pendingJobsRef.current.get(ev.data.id);
        if (!pending) return;
        pendingJobsRef.current.delete(ev.data.id);
        pending.resolve(new Uint8ClampedArray(ev.data.alphaMask));
      };
      worker.onerror = () => {
        const err = new Error('Background remover worker failed');
        pendingJobsRef.current.forEach((p) => p.reject(err));
        pendingJobsRef.current.clear();
        worker.terminate();
        workerRef.current = null;
      };
      workerRef.current = worker;
    }
    return workerRef.current;
  }, []);

  const runWorkerAutoMask = useCallback(
    (
      origRgba: Uint8ClampedArray,
      width: number,
      height: number,
      tol: number,
      soft: number,
      inner: boolean,
    ): Promise<Uint8ClampedArray> => {
      const worker = ensureWorker();
      const id = ++workerReqIdRef.current;
      const copy = new Uint8ClampedArray(origRgba);
      return new Promise((resolve, reject) => {
        pendingJobsRef.current.set(id, { resolve, reject });
        worker.postMessage(
          {
            id,
            type: 'auto',
            origRgba: copy.buffer,
            width,
            height,
            tolerance: tol,
            softEdge: soft,
            includeInnerPockets: inner,
          },
          [copy.buffer],
        );
      });
    },
    [ensureWorker],
  );

  const runWorkerWand = useCallback(
    (
      origRgba: Uint8ClampedArray,
      alphaMask: Uint8ClampedArray,
      width: number,
      height: number,
      startX: number,
      startY: number,
      tol: number,
    ): Promise<Uint8ClampedArray> => {
      const worker = ensureWorker();
      const id = ++workerReqIdRef.current;
      const origCopy = new Uint8ClampedArray(origRgba);
      const maskCopy = new Uint8ClampedArray(alphaMask);
      return new Promise((resolve, reject) => {
        pendingJobsRef.current.set(id, { resolve, reject });
        worker.postMessage(
          {
            id,
            type: 'wand',
            origRgba: origCopy.buffer,
            alphaMask: maskCopy.buffer,
            width,
            height,
            startX,
            startY,
            tolerance: tol,
          },
          [origCopy.buffer, maskCopy.buffer],
        );
      });
    },
    [ensureWorker],
  );

  useEffect(() => {
    return () => {
      pendingJobsRef.current.clear();
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
    };
  }, []);

  const paintingRef = useRef(false);
  const lastBrushPtRef = useRef<{ x: number; y: number } | null>(null);
  const openedAtRef = useRef<number>(0);
  const backdropDownRef = useRef<boolean>(false);

  const loadImageFromSrc = useCallback(
    (srcUrl: string, fileName: string, skipAutoIfHasAlpha = true, revokeAfterLoad = false) => {
      setLoadingImage(true);
      setErrorMsg(null);
      setSavedNotice(null);
      setAutoCutApplied(false);
      const cleanupTempUrl = () => {
        if (revokeAfterLoad && srcUrl.startsWith('blob:')) {
          try {
            URL.revokeObjectURL(srcUrl);
          } catch {}
        }
      };
      const img = new Image();
      if (/^https?:\/\//i.test(srcUrl)) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => {
        try {
          const maxDim = 960;
          const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
          const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
          const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
          const off = document.createElement('canvas');
          off.width = w;
          off.height = h;
          const ctx = off.getContext('2d', { willReadFrequently: true });
          if (!ctx) throw new Error('Canvas unavailable');
          ctx.drawImage(img, 0, 0, w, h);
          const imgData = ctx.getImageData(0, 0, w, h);
          const origRgba = new Uint8ClampedArray(imgData.data);

          let transparentCount = 0;
          const total = w * h;
          for (let i = 0; i < total; i++) {
            if (origRgba[i * 4 + 3] < 200) transparentCount++;
          }
          const hadNativeAlpha = transparentCount / Math.max(1, total) > 0.06;

          void (async () => {
            const jobId = ++activeMaskJobRef.current;
            try {
              let initialMask: Uint8ClampedArray;
              if (hadNativeAlpha && skipAutoIfHasAlpha) {
                initialMask = new Uint8ClampedArray(total);
                for (let i = 0; i < total; i++) initialMask[i] = origRgba[i * 4 + 3];
                setAutoCutApplied(false);
              } else {
                initialMask = await runWorkerAutoMask(origRgba, w, h, 28, 1, false);
                if (jobId !== activeMaskJobRef.current) return;
                setAutoCutApplied(true);
              }

              undoStackRef.current = [];
              setUndoCount(0);
              setTolerance(28);
              setSoftEdge(1);
              setIncludeInnerPockets(false);
              setSource({
                fileName: fileName || 'cutout.png',
                width: w,
                height: h,
                origRgba,
                alphaMask: initialMask,
                hadNativeAlpha,
              });
              setLoadingImage(false);
            } catch {
              if (jobId !== activeMaskJobRef.current) return;
              setLoadingImage(false);
              setErrorMsg('Could not process that image. Please try again.');
            }
          })();
        } catch {
          setLoadingImage(false);
          setErrorMsg('Could not read pixels from that image. Choose a PNG, JPEG, or WebP photo.');
        } finally {
          cleanupTempUrl();
        }
      };
      img.onerror = () => {
        cleanupTempUrl();
        setLoadingImage(false);
        setErrorMsg('Could not open image file.');
      };
      img.src = srcUrl;
    },
    [runWorkerAutoMask],
  );

  // Load saved library images for quick picking & load initialImageUrl when editing existing PNG shape
  useEffect(() => {
    if (!isOpen) return;
    openedAtRef.current = performance.now();
    backdropDownRef.current = false;
    let active = true;
    const urlsToRevoke: string[] = [];

    listSavedVisuals()
      .then((list) => {
        if (!active) return;
        const imgs = list.filter((it) => it.kind === 'image').slice(0, 9);
        const mapped = imgs.map((rec) => {
          const url = URL.createObjectURL(rec.blob);
          urlsToRevoke.push(url);
          return { rec, url };
        });
        setSavedImages(mapped);
      })
      .catch(() => {
        // ignore
      });

    if (initialImageUrl) {
      loadImageFromSrc(initialImageUrl, initialFileName || 'cutout.png', true);
    } else {
      setSource(null);
      setErrorMsg(null);
      setSavedNotice(null);
      undoStackRef.current = [];
      setUndoCount(0);
    }

    return () => {
      active = false;
      urlsToRevoke.forEach((u) => {
        try {
          URL.revokeObjectURL(u);
        } catch {}
      });
    };
  }, [initialFileName, initialImageUrl, isOpen, loadImageFromSrc]);

  // Draw composite image (respecting current alphaMask) onto display canvas
  useEffect(() => {
    latestSourceRef.current = source;
    const canvas = displayCanvasRef.current;
    if (!canvas || !source) return;
    if (canvas.width !== source.width || canvas.height !== source.height) {
      canvas.width = source.width;
      canvas.height = source.height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const out = ctx.createImageData(source.width, source.height);
    const dst = out.data;
    const src = source.origRgba;
    const mask = source.alphaMask;
    const total = source.width * source.height;
    for (let i = 0; i < total; i++) {
      const p = i * 4;
      dst[p] = src[p];
      dst[p + 1] = src[p + 1];
      dst[p + 2] = src[p + 2];
      dst[p + 3] = mask[i];
    }
    ctx.putImageData(out, 0, 0);
  }, [source]);

  const pushUndoPatch = (before: Uint8ClampedArray, after: Uint8ClampedArray) => {
    const patch = buildMaskUndoPatch(before, after);
    if (!patch) return;
    undoStackRef.current = [...undoStackRef.current.slice(-14), patch];
    setUndoCount(undoStackRef.current.length);
  };

  const handleUndo = () => {
    const stack = undoStackRef.current;
    if (stack.length === 0 || !source) return;
    const patch = stack[stack.length - 1];
    undoStackRef.current = stack.slice(0, -1);
    setUndoCount(undoStackRef.current.length);
    setSource((cur) => (cur ? { ...cur, alphaMask: applyMaskUndoPatch(cur.alphaMask, patch) } : cur));
  };

  const runAutoCut = (tol = tolerance, soft = softEdge, inner = includeInnerPockets) => {
    if (!source || processingMask) return;
    const beforeMask = new Uint8ClampedArray(source.alphaMask);
    const snapshotSource = source;
    const jobId = ++activeMaskJobRef.current;
    setProcessingMask(true);
    setErrorMsg(null);
    void runWorkerAutoMask(
      snapshotSource.origRgba,
      snapshotSource.width,
      snapshotSource.height,
      tol,
      soft,
      inner,
    )
      .then((next) => {
        if (jobId !== activeMaskJobRef.current) return;
        pushUndoPatch(beforeMask, next);
        setAutoCutApplied(true);
        setSource((cur) => (cur ? { ...cur, alphaMask: next } : cur));
      })
      .catch(() => {
        if (jobId !== activeMaskJobRef.current) return;
        setErrorMsg('Auto cutout failed. Please try again.');
      })
      .finally(() => {
        if (jobId === activeMaskJobRef.current) setProcessingMask(false);
      });
  };

  const restoreOriginalImage = () => {
    if (!source || processingMask) return;
    const total = source.width * source.height;
    const restored = new Uint8ClampedArray(total);
    for (let i = 0; i < total; i++) restored[i] = source.origRgba[i * 4 + 3] ?? 255;
    pushUndoPatch(source.alphaMask, restored);
    setSource((cur) => (cur ? { ...cur, alphaMask: restored } : cur));
  };

  const clientToCanvasPt = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
    const canvas = displayCanvasRef.current;
    if (!canvas || !source) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((e.clientX - rect.left) / rect.width) * source.width,
      y: ((e.clientY - rect.top) / rect.height) * source.height,
    };
  };

  const applyBrushStroke = (
    fromPt: { x: number; y: number },
    toPt: { x: number; y: number },
    modeBrush: 'erase' | 'restore',
  ) => {
    if (!source) return;
    const { width, height, origRgba } = source;
    const scaleFactor = Math.max(width, height) / 420;
    const radius = Math.max(3, (brushSize * 0.5) * scaleFactor);
    const rSq = radius * radius;
    const dist = Math.hypot(toPt.x - fromPt.x, toPt.y - fromPt.y);
    const steps = Math.max(1, Math.ceil(dist / Math.max(1, radius * 0.35)));

    setSource((cur) => {
      if (!cur) return cur;
      const next = new Uint8ClampedArray(cur.alphaMask);
      for (let s = 0; s <= steps; s++) {
        const t = steps === 0 ? 1 : s / steps;
        const cx = fromPt.x + (toPt.x - fromPt.x) * t;
        const cy = fromPt.y + (toPt.y - fromPt.y) * t;
        const minX = Math.max(0, Math.floor(cx - radius));
        const maxX = Math.min(width - 1, Math.ceil(cx + radius));
        const minY = Math.max(0, Math.floor(cy - radius));
        const maxY = Math.min(height - 1, Math.ceil(cy + radius));

        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            const dx = x - cx;
            const dy = y - cy;
            const dSq = dx * dx + dy * dy;
            if (dSq > rSq) continue;
            const idx = y * width + x;
            const edgeFactor = Math.min(1, Math.max(0, (1 - Math.sqrt(dSq) / radius) * 2.5));
            if (modeBrush === 'erase') {
              const targetA = Math.round(next[idx] * (1 - edgeFactor));
              if (targetA < next[idx]) next[idx] = targetA;
            } else {
              const origA = origRgba[idx * 4 + 3] ?? 255;
              const targetA = Math.min(origA, Math.round(next[idx] + (origA - next[idx]) * edgeFactor));
              if (targetA > next[idx]) next[idx] = targetA;
            }
          }
        }
      }
      return { ...cur, alphaMask: next };
    });
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!source || processingMask) return;
    const pt = clientToCanvasPt(e);
    if (!pt) return;

    if (tool === 'wand') {
      const beforeMask = new Uint8ClampedArray(source.alphaMask);
      const snapshotSource = source;
      const jobId = ++activeMaskJobRef.current;
      setProcessingMask(true);
      setErrorMsg(null);
      void runWorkerWand(
        snapshotSource.origRgba,
        beforeMask,
        snapshotSource.width,
        snapshotSource.height,
        pt.x,
        pt.y,
        tolerance,
      )
        .then((next) => {
          if (jobId !== activeMaskJobRef.current) return;
          pushUndoPatch(beforeMask, next);
          setSource((cur) => (cur ? { ...cur, alphaMask: next } : cur));
        })
        .catch(() => {
          if (jobId !== activeMaskJobRef.current) return;
          setErrorMsg('Magic wand failed. Please try again.');
        })
        .finally(() => {
          if (jobId === activeMaskJobRef.current) setProcessingMask(false);
        });
      return;
    }

    if (tool === 'erase' || tool === 'restore') {
      e.currentTarget.setPointerCapture(e.pointerId);
      brushStartMaskRef.current = new Uint8ClampedArray(source.alphaMask);
      paintingRef.current = true;
      lastBrushPtRef.current = pt;
      applyBrushStroke(pt, pt, tool);
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!paintingRef.current || (tool !== 'erase' && tool !== 'restore')) return;
    const pt = clientToCanvasPt(e);
    if (!pt) return;
    const prev = lastBrushPtRef.current || pt;
    lastBrushPtRef.current = pt;
    applyBrushStroke(prev, pt, tool);
  };

  const handleCanvasPointerUp = () => {
    if (paintingRef.current && brushStartMaskRef.current && latestSourceRef.current) {
      pushUndoPatch(brushStartMaskRef.current, latestSourceRef.current.alphaMask);
    }
    brushStartMaskRef.current = null;
    paintingRef.current = false;
    lastBrushPtRef.current = null;
  };

  const exportTransparentPng = async (): Promise<{ blob: Blob; file: File; name: string } | null> => {
    if (!source) return null;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = source.width;
    outCanvas.height = source.height;
    const ctx = outCanvas.getContext('2d');
    if (!ctx) return null;

    const imgData = ctx.createImageData(source.width, source.height);
    const dst = imgData.data;
    const src = source.origRgba;
    const mask = source.alphaMask;
    const total = source.width * source.height;
    for (let i = 0; i < total; i++) {
      const p = i * 4;
      dst[p] = src[p];
      dst[p + 1] = src[p + 1];
      dst[p + 2] = src[p + 2];
      dst[p + 3] = mask[i];
    }
    ctx.putImageData(imgData, 0, 0);

    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      outCanvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('PNG export failed'))),
        'image/png',
      );
    });
    const baseStem =
      source.fileName
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 40) || 'transparent_cutout';
    const outName = `${baseStem}_cutout.png`;
    const file = new File([pngBlob], outName, { type: 'image/png' });
    return { blob: pngBlob, file, name: outName };
  };

  const handleApplyCutout = async () => {
    const exported = await exportTransparentPng();
    if (!exported) return;
    const url = URL.createObjectURL(exported.blob);
    onConfirm(url, exported.name, exported.file);
  };

  const handleSaveToLibrary = async () => {
    const exported = await exportTransparentPng();
    if (!exported) return;
    await saveVisualToLibrary({
      name: exported.name.replace(/\.png$/i, ''),
      kind: 'image',
      fileName: exported.name,
      blob: exported.blob,
      folderId: null,
      sourceLabel: 'Background Removed',
    });
    setSavedNotice(`Saved "${exported.name}" to Visuals.`);
  };

  const openFilePickerSafely = () => {
    if (performance.now() - openedAtRef.current < 320) return;
    fileInputRef.current?.click();
  };

  if (!isOpen) return null;

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          const url = URL.createObjectURL(file);
          loadImageFromSrc(url, file.name, true, true);
        }}
      />
      <div
        className="fixed inset-0 z-[75] flex flex-col justify-end bg-black/75 backdrop-blur-xs sm:items-center sm:justify-center sm:p-4"
        role="dialog"
        aria-modal="true"
        aria-label="Transparent PNG Background Remover"
        onPointerDown={(e) => {
          backdropDownRef.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          if (
            e.target === e.currentTarget &&
            backdropDownRef.current &&
            performance.now() - openedAtRef.current > 320
          ) {
            onCancel();
          }
          backdropDownRef.current = false;
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex max-h-[94dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl border border-white/15 bg-[#161424] text-[#F1EFFA] shadow-2xl sm:rounded-3xl"
        >
        {/* Header */}
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-white/[0.08] px-4 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#6855D6] text-white">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-white">
                Transparent PNG · Background Remover
              </h2>
              <p className="truncate text-[11px] text-[#9E99B8]">
                Auto removes backgrounds on upload, or brush/wand manually
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close Transparent PNG editor"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-[#9E99B8] hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
          {errorMsg && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {errorMsg}
            </div>
          )}
          {savedNotice && (
            <div className="rounded-xl border border-[#34D399]/40 bg-[#34D399]/10 px-3 py-2 text-xs text-[#d4fceb]">
              {savedNotice}
            </div>
          )}
          {source && autoCutApplied && !savedNotice && (
            <div className="rounded-xl border border-[#8B7CF6]/40 bg-[#8B7CF6]/10 px-3 py-2 text-xs text-[#e0d9ff]">
              Background removed automatically — refine with Erase, Restore, or Magic Wand if needed.
            </div>
          )}

          {loadingImage ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-white/10 bg-[#242136] py-16 text-xs text-[#9E99B8]">
              <Loader2 className="h-6 w-6 animate-spin text-[#8B7CF6]" />
              <span>Removing background automatically...</span>
            </div>
          ) : !source ? (
            /* Step 1: Pick Image */
            <div className="space-y-4">
              <button
                type="button"
                onClick={openFilePickerSafely}
                className="flex w-full flex-col items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed border-[#8B7CF6]/55 bg-[#242136] px-4 py-10 text-center transition-colors hover:border-[#8B7CF6] hover:bg-[#2c2842]"
              >
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#6855D6] text-white shadow-lg">
                  <Upload className="h-6 w-6" />
                </div>
                <div className="text-sm font-semibold text-white">Choose Image to Remove Background</div>
                <p className="max-w-sm text-xs text-[#9E99B8]">
                  Pick any photo or PNG from your device — the background is automatically removed and ready to refine manually.
                </p>
              </button>

              {savedImages.length > 0 && (
                <div className="space-y-2 rounded-2xl border border-white/[0.08] bg-[#242136] p-3.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <FolderOpen className="h-3.5 w-3.5 text-[#34D399]" />
                    <span>Or Pick from Saved Visuals</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {savedImages.map(({ rec, url }) => (
                      <button
                        key={rec.id}
                        type="button"
                        onClick={() => loadImageFromSrc(url, rec.fileName, true)}
                        className="group overflow-hidden rounded-xl border border-white/10 bg-[#161424] text-left hover:border-[#8B7CF6]"
                      >
                        <div className="aspect-video w-full bg-black">
                          <img src={url} alt={rec.name} className="h-full w-full object-cover" />
                        </div>
                        <div className="truncate px-2 py-1 text-[10px] font-medium text-[#d5d0eb]">
                          {rec.name}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* Step 2: Interactive Background Remover Workspace */
            <div className="space-y-3.5">
              {/* Top utility row */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={openFilePickerSafely}
                    className="flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-[#242136] px-2.5 text-[11px] font-medium text-white hover:border-[#8B7CF6]"
                  >
                    <ImageIcon className="h-3.5 w-3.5 text-[#8B7CF6]" />
                    <span>Change Image</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleUndo}
                    disabled={undoCount === 0}
                    className="flex h-8 items-center gap-1 rounded-lg border border-white/10 bg-[#242136] px-2.5 text-[11px] font-medium text-white hover:border-white/25 disabled:opacity-40"
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                    <span>Undo</span>
                  </button>
                  <button
                    type="button"
                    onClick={restoreOriginalImage}
                    className="flex h-8 items-center gap-1 rounded-lg border border-white/10 bg-[#242136] px-2.5 text-[11px] font-medium text-[#d5d0eb] hover:text-white"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>Original</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setPreviewOnBlack((v) => !v)}
                  className={`flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium transition-colors ${
                    previewOnBlack
                      ? 'border-[#34D399] bg-[#34D399]/15 text-[#34D399]'
                      : 'border-white/10 bg-[#242136] text-[#d5d0eb] hover:text-white'
                  }`}
                >
                  <span>{previewOnBlack ? 'Black Stage View' : 'Checkerboard View'}</span>
                </button>
              </div>

              {/* Editable Canvas Preview with Checkerboard or Black Backdrop */}
              <div
                style={
                  previewOnBlack
                    ? { backgroundColor: '#000000' }
                    : {
                        backgroundColor: '#1b182a',
                        backgroundImage:
                          'linear-gradient(45deg, #2b2740 25%, transparent 25%), linear-gradient(-45deg, #2b2740 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #2b2740 75%), linear-gradient(-45deg, transparent 75%, #2b2740 75%)',
                        backgroundSize: '20px 20px',
                        backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0',
                      }
                }
                className="relative flex max-h-[38vh] min-h-[200px] w-full items-center justify-center overflow-hidden rounded-2xl border border-white/15 p-2"
              >
                <canvas
                  ref={displayCanvasRef}
                  onPointerDown={handleCanvasPointerDown}
                  onPointerMove={handleCanvasPointerMove}
                  onPointerUp={handleCanvasPointerUp}
                  onPointerCancel={handleCanvasPointerUp}
                  className={`max-h-[35vh] max-w-full touch-none select-none object-contain ${
                    tool === 'wand'
                      ? 'cursor-crosshair'
                      : tool === 'erase' || tool === 'restore'
                        ? 'cursor-cell'
                        : 'cursor-default'
                  }`}
                />
                {processingMask && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35 backdrop-blur-[1px]">
                    <div className="flex items-center gap-2 rounded-xl border border-white/15 bg-[#161424]/90 px-3 py-1.5 text-xs font-medium text-white shadow-lg">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#8B7CF6]" />
                      <span>Refining cutout…</span>
                    </div>
                  </div>
                )}
                {tool !== 'auto' && !processingMask && (
                  <span className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-black/75 px-3 py-1 text-[10px] font-medium text-[#d5d0eb]">
                    {tool === 'wand'
                      ? 'Tap any background spot to remove matching color'
                      : tool === 'erase'
                        ? 'Drag across unwanted background areas to erase'
                        : 'Drag across parts of subject to restore'}
                  </span>
                )}
              </div>

              {/* Tool Selector Pills */}
              <div className="grid grid-cols-4 gap-1.5 rounded-2xl border border-white/[0.08] bg-[#242136] p-1.5">
                {(
                  [
                    { id: 'auto', label: 'Auto Cut', Icon: Sparkles },
                    { id: 'wand', label: 'Magic Wand', Icon: Wand2 },
                    { id: 'erase', label: 'Erase', Icon: Eraser },
                    { id: 'restore', label: 'Restore', Icon: Paintbrush },
                  ] as const
                ).map(({ id, label, Icon }) => {
                  const active = tool === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setTool(id)}
                      className={`flex min-h-[42px] flex-col items-center justify-center gap-1 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                        active
                          ? 'bg-[#6855D6] text-white shadow'
                          : 'text-[#9E99B8] hover:bg-white/5 hover:text-white'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Active Tool Options */}
              {(tool === 'auto' || tool === 'wand') && (
                <div className="space-y-2.5 rounded-2xl border border-white/[0.08] bg-[#242136] p-3">
                  <label className="flex items-center gap-2.5 text-xs">
                    <span className="w-20 shrink-0 text-[#d5d0eb]">Sensitivity</span>
                    <input
                      type="range"
                      min={5}
                      max={85}
                      value={tolerance}
                      onChange={(e) => setTolerance(parseInt(e.target.value, 10))}
                      className="studio-slider flex-1"
                    />
                    <span className="w-8 text-right font-mono tabular-nums text-white">
                      {tolerance}
                    </span>
                  </label>

                  {tool === 'auto' && (
                    <>
                      <label className="flex items-center gap-2.5 text-xs">
                        <span className="w-20 shrink-0 text-[#d5d0eb]">Edge Soft</span>
                        <input
                          type="range"
                          min={0}
                          max={3}
                          step={1}
                          value={softEdge}
                          onChange={(e) => setSoftEdge(parseInt(e.target.value, 10))}
                          className="studio-slider flex-1"
                        />
                        <span className="w-8 text-right font-mono tabular-nums text-white">
                          {softEdge}
                        </span>
                      </label>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <label className="flex items-center gap-2 text-xs text-[#d5d0eb] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={includeInnerPockets}
                            onChange={(e) => setIncludeInnerPockets(e.target.checked)}
                            className="h-4 w-4 rounded accent-[#8B7CF6]"
                          />
                          <span>Remove inner gaps too</span>
                        </label>

                        <button
                          type="button"
                          disabled={processingMask}
                          onClick={() => runAutoCut(tolerance, softEdge, includeInnerPockets)}
                          className="flex h-8 items-center gap-1.5 rounded-lg bg-[#6855D6] px-3 text-[11px] font-semibold text-white hover:bg-[#5B48C4] disabled:opacity-50"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          <span>{processingMask ? 'Working…' : 'Apply Auto Cut'}</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {(tool === 'erase' || tool === 'restore') && (
                <div className="rounded-2xl border border-white/[0.08] bg-[#242136] p-3">
                  <label className="flex items-center gap-2.5 text-xs">
                    <span className="w-20 shrink-0 text-[#d5d0eb]">Brush Size</span>
                    <input
                      type="range"
                      min={6}
                      max={72}
                      value={brushSize}
                      onChange={(e) => setBrushSize(parseInt(e.target.value, 10))}
                      className="studio-slider flex-1"
                    />
                    <span className="w-10 text-right font-mono tabular-nums text-white">
                      {brushSize}px
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-white/[0.08] bg-[#14111d] px-4 py-3 sm:px-5">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[40px] rounded-xl border border-white/10 bg-[#242136] px-4 text-xs font-semibold text-[#d5d0eb] hover:text-white"
          >
            Cancel
          </button>
          {source && (
            <>
              <button
                type="button"
                onClick={() => void handleSaveToLibrary()}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[#34D399]/40 bg-[#34D399]/10 px-3.5 text-xs font-semibold text-[#34D399] hover:bg-[#34D399]/20"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Save PNG</span>
              </button>
              <button
                type="button"
                onClick={() => void handleApplyCutout()}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[#6855D6] px-4 text-xs font-semibold text-white hover:bg-[#5B48C4]"
              >
                <Check className="h-4 w-4" />
                <span>{mode === 'edit' ? 'Apply Cutout' : 'Add Transparent PNG'}</span>
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
    </>
  );
};
