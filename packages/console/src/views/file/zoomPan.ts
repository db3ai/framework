/** Smallest and largest zoom a diagram allows. */
export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

/** Where content of a known size sits in a viewport: its scale and top-left offset in pixels. */
export interface ZoomPan { scale: number; x: number; y: number }

/** A width and height in pixels. */
export interface Size { width: number; height: number }

/**
 * Scales content to fit the viewport with a margin and centres it. Small content is
 * enlarged too, up to 4×, so a diagram is never shown smaller than its space.
 */
export function fitZoom(content: Size, viewport: Size, margin = 16): ZoomPan {
	if (!content.width || !content.height || !viewport.width || !viewport.height) return { scale: 1, x: 0, y: 0 };
	const scale = clamp(Math.min((viewport.width - margin * 2) / content.width, (viewport.height - margin * 2) / content.height, 4));
	return { scale, x: (viewport.width - content.width * scale) / 2, y: (viewport.height - content.height * scale) / 2 };
}

/** Zooms by `factor` keeping the point (`px`, `py`) in the viewport still. */
export function zoomAt(view: ZoomPan, factor: number, px: number, py: number): ZoomPan {
	const scale = clamp(view.scale * factor);
	const ratio = scale / view.scale;
	return { scale, x: px - (px - view.x) * ratio, y: py - (py - view.y) * ratio };
}

/** The width and height an SVG draws at, from its viewBox or its width and height attributes. */
export function svgSize(svg: string): Size | null {
	const tag = /<svg\b[^>]*>/i.exec(svg)?.[0];
	if (!tag) return null;
	const box = /\bviewBox\s*=\s*["']\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)\s*["']/i.exec(tag);
	if (box) return { width: Number(box[1]), height: Number(box[2]) };
	const width = /\bwidth\s*=\s*["']\s*([\d.]+)(px)?\s*["']/i.exec(tag);
	const height = /\bheight\s*=\s*["']\s*([\d.]+)(px)?\s*["']/i.exec(tag);
	return width && height ? { width: Number(width[1]), height: Number(height[1]) } : null;
}

function clamp(scale: number): number { return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale)); }
