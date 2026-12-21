import { useCallback, useEffect, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import { Button, ConfirmDialog, LightDialog, usePaperToast, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import {
  DEFAULT_MOSAIC_BLOCK_SIZE,
  applyMosaicBrush,
  applyMosaicRect,
  canvasPixelsEqual,
  encodeCanvasWithinLimit,
  loadHtmlImage,
  type EncodedCanvasImage,
  type FeedbackAttachmentItem,
} from "./feedback-canvas.js";

type MosaicTool = "rect" | "brush";

interface DragRectPreview {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FeedbackMosaicModalProps {
  attachment: FeedbackAttachmentItem | null;
  onCancel: () => void;
  onApply: (next: EncodedCanvasImage) => void;
}

export function FeedbackMosaicModal({ attachment, onCancel, onApply }: FeedbackMosaicModalProps) {
  useUiLocale();
  const toast = usePaperToast();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const originalImgRef = useRef<HTMLImageElement | null>(null);
  const originalPixelsRef = useRef<Uint8ClampedArray | null>(null);
  const undoSnapshotRef = useRef<ImageData | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
  } | null>(null);

  const [tool, setTool] = useState<MosaicTool>("rect");
  const [canUndo, setCanUndo] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [ready, setReady] = useState(false);
  const [previewRect, setPreviewRect] = useState<DragRectPreview | null>(null);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);

  const hasCanvasDiff = useCallback((ctx: CanvasRenderingContext2D): boolean => {
    const baseline = originalPixelsRef.current;
    if (!baseline) return false;
    const current = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data;
    return !canvasPixelsEqual(current, baseline);
  }, []);

  useEffect(() => {
    if (!attachment) return;
    let alive = true;
    setReady(false);
    setCanUndo(false);
    setDirty(false);
    setPreviewRect(null);
    setDiscardConfirmOpen(false);
    originalPixelsRef.current = null;
    undoSnapshotRef.current = null;
    dragStateRef.current = null;

    void loadHtmlImage(attachment.dataUrl)
      .then((img) => {
        if (!alive) return;
        originalImgRef.current = img;
        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        originalPixelsRef.current = new Uint8ClampedArray(
          ctx.getImageData(0, 0, canvas.width, canvas.height).data,
        );
        setReady(true);
      })
      .catch(() => {
        if (alive) setReady(false);
      });

    return () => {
      alive = false;
    };
  }, [attachment]);

  const toCanvasPoint = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      cx: Math.max(0, Math.min(canvas.width, (clientX - rect.left) * scaleX)),
      cy: Math.max(0, Math.min(canvas.height, (clientY - rect.top) * scaleY)),
      dx: Math.max(0, Math.min(rect.width, clientX - rect.left)),
      dy: Math.max(0, Math.min(rect.height, clientY - rect.top)),
    };
  }, []);

  const blockSizeForCanvas = (canvas: HTMLCanvasElement) =>
    Math.max(DEFAULT_MOSAIC_BLOCK_SIZE, Math.round(Math.max(canvas.width, canvas.height) / 110));

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !ready) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    const pt = toCanvasPoint(event.clientX, event.clientY);
    if (!canvas || !ctx || !pt) return;

    undoSnapshotRef.current = ctx.getImageData(0, 0, canvas.width, canvas.height);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: pt.cx,
      startY: pt.cy,
      lastX: pt.cx,
      lastY: pt.cy,
    };
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Ignore capture failure.
    }

    if (tool === "brush") {
      const block = blockSizeForCanvas(canvas);
      const radius = Math.max(18, block * 1.6);
      applyMosaicBrush(ctx, pt.cx, pt.cy, radius, block);
      const changed = hasCanvasDiff(ctx);
      setDirty(changed);
      setCanUndo(changed);
    } else {
      setPreviewRect({ x: pt.dx, y: pt.dy, w: 0, h: 0 });
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    const pt = toCanvasPoint(event.clientX, event.clientY);
    if (!canvas || !ctx || !pt) return;

    if (tool === "brush") {
      const block = blockSizeForCanvas(canvas);
      const radius = Math.max(18, block * 1.6);
      const dist = Math.hypot(pt.cx - drag.lastX, pt.cy - drag.lastY);
      const steps = Math.max(1, Math.ceil(dist / Math.max(4, radius * 0.5)));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        applyMosaicBrush(
          ctx,
          drag.lastX + (pt.cx - drag.lastX) * t,
          drag.lastY + (pt.cy - drag.lastY) * t,
          radius,
          block,
        );
      }
      drag.lastX = pt.cx;
      drag.lastY = pt.cy;
      if (!dirty && hasCanvasDiff(ctx)) {
        setDirty(true);
        setCanUndo(true);
      }
      return;
    }

    const rect = canvas.getBoundingClientRect();
    const startDx = (drag.startX / canvas.width) * rect.width;
    const startDy = (drag.startY / canvas.height) * rect.height;
    setPreviewRect({
      x: Math.min(startDx, pt.dx),
      y: Math.min(startDy, pt.dy),
      w: Math.abs(pt.dx - startDx),
      h: Math.abs(pt.dy - startDy),
    });
  };

  const finishDrag = (event: React.PointerEvent<HTMLCanvasElement>, applyRect: boolean) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    setPreviewRect(null);
    const canvas = canvasRef.current;
    if (canvas) {
      try {
        if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore release error.
      }
    }
    if (tool !== "rect" || !applyRect || !canvas) return;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const pt = toCanvasPoint(event.clientX, event.clientY);
    if (!ctx || !pt) return;
    const w = pt.cx - drag.startX;
    const h = pt.cy - drag.startY;
    if (Math.abs(w) < 3 && Math.abs(h) < 3) return;
    const block = blockSizeForCanvas(canvas);
    if (applyMosaicRect(ctx, drag.startX, drag.startY, w, h, block)) {
      const changed = hasCanvasDiff(ctx);
      setDirty(changed);
      setCanUndo(changed);
    }
  };

  const handleUndo = () => {
    const canvas = canvasRef.current;
    const snapshot = undoSnapshotRef.current;
    if (!canvas || !snapshot) return;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    ctx.putImageData(snapshot, 0, 0);
    undoSnapshotRef.current = null;
    setCanUndo(false);
    setDirty(hasCanvasDiff(ctx));
  };

  const handleReset = () => {
    const canvas = canvasRef.current;
    const original = originalImgRef.current;
    if (!canvas || !original) return;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(original, 0, 0);
    undoSnapshotRef.current = null;
    setCanUndo(false);
    setDirty(false);
  };

  const handleApply = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !ctx || !ready || !dirty || !hasCanvasDiff(ctx)) {
      onCancel();
      return;
    }
    const encoded = encodeCanvasWithinLimit(canvas);
    if (!encoded) {
      toast.push({
        id: "feedback-mosaic-encode-error",
        tone: "error",
        text: tr("sky.feedback.mosaicTooLarge", "打码后图片仍超过 5 MB 上限，请缩小截图尺寸或更换图片。"),
      });
      return;
    }
    onApply(encoded);
  };

  const handleRequestClose = useCallback(() => {
    if (dirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    onCancel();
  }, [dirty, onCancel]);

  return (
    <>
      <LightDialog
        open={Boolean(attachment)}
        onClose={handleRequestClose}
        size="lg"
        title={tr("sky.feedback.mosaicTitle", "本地马赛克打码脱敏")}
        className="hikoo-fb-dialog"
        footer={
          <div className="hikoo-fb-dialog-foot">
            <Button size="small" onClick={handleRequestClose}>
              {tr("sky.feedback.mosaicCancel", "取消")}
            </Button>
            <Button size="small" variant="primary" disabled={!ready || !dirty} onClick={handleApply}>
              {tr("sky.feedback.mosaicApply", "应用脱敏")}
            </Button>
          </div>
        }
      >
      <div className="hikoo-fb-mosaic-body">
        <div className="hikoo-fb-mosaic-toolbar">
          <p className="hikoo-fb-modal-sub">
            {tr("sky.feedback.mosaicSub", "直接在截图上框选或涂抹敏感区域；应用后原图即丢弃，未脱敏原图绝不离机。")}
          </p>
          <div className="hikoo-fb-modal-tools">
            <div className="hikoo-fb-tool-group" role="radiogroup" aria-label={tr("sky.feedback.mosaicTitle", "打码工具")}>
              <button
                type="button"
                role="radio"
                aria-checked={tool === "rect"}
                className={`hikoo-fb-pill-btn${tool === "rect" ? " is-active" : ""}`}
                onClick={() => setTool("rect")}
              >
                {tr("sky.feedback.mosaicModeRect", "矩形打码")}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={tool === "brush"}
                className={`hikoo-fb-pill-btn${tool === "brush" ? " is-active" : ""}`}
                onClick={() => setTool("brush")}
              >
                {tr("sky.feedback.mosaicModeBrush", "涂抹打码")}
              </button>
            </div>
            <Button size="small" disabled={!canUndo} onClick={handleUndo}>
              {tr("sky.feedback.mosaicUndo", "撤销上一步")}
            </Button>
            <Button size="small" disabled={!dirty && !canUndo} onClick={handleReset}>
              {tr("sky.feedback.mosaicReset", "还原原图")}
            </Button>
          </div>
        </div>

        <div className="hikoo-fb-modal-canvas-wrap">
          <div className="hikoo-fb-modal-canvas-frame">
            <canvas
              ref={canvasRef}
              className="hikoo-fb-mosaic-canvas"
              data-tool={tool}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={(event) => finishDrag(event, true)}
              onPointerCancel={(event) => finishDrag(event, false)}
            />
            {previewRect && (
              <div
                className="hikoo-fb-mosaic-selection"
                aria-hidden="true"
                style={{
                  left: `${previewRect.x}px`,
                  top: `${previewRect.y}px`,
                  width: `${previewRect.w}px`,
                  height: `${previewRect.h}px`,
                }}
              />
            )}
          </div>
        </div>
      </div>
      </LightDialog>

      <ConfirmDialog
        open={discardConfirmOpen}
        danger
        title={tr("sky.feedback.mosaicDiscardTitle", "放弃未应用的打码？")}
        text={tr(
          "sky.feedback.mosaicDiscardText",
          "当前截图上还有未应用的马赛克修改，直接关闭会丢失本次打码结果。",
        )}
        cancelLabel={tr("sky.feedback.mosaicDiscardCancel", "继续打码")}
        confirmLabel={tr("sky.feedback.mosaicDiscardConfirm", "放弃修改")}
        onCancel={() => setDiscardConfirmOpen(false)}
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          onCancel();
        }}
      />
    </>
  );
}
