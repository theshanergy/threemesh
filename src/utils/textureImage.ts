/**
 * textureImage — helpers for importing material texture images.
 *
 * Textures are stored inside the model as data: URLs (they persist through
 * the IndexedDB autosave and the native file format — no external fetches).
 * To keep persisted payloads sane, imports are downscaled client-side to a
 * maximum dimension before being encoded.
 */

/** Max texture dimension (px) stored in a material. */
export const MAX_TEXTURE_DIMENSION = 1024
export const MAX_TEXTURE_FILE_BYTES = 20 * 1024 * 1024

/**
 * Default texture scale: world units (inches) covered by one texture repeat.
 * SketchUp materials have real-world sizes; 12" per repeat is a sane default.
 */
export const DEFAULT_TEXTURE_SCALE = 12

/**
 * Read an image file, downscale it to MAX_TEXTURE_DIMENSION on its longest
 * side via an offscreen canvas, and return it as a data URL. PNG sources
 * (and anything with possible alpha) re-encode as PNG; JPEG re-encodes as
 * JPEG to keep the payload small.
 */
export async function imageFileToDataURL(file: File, maxDim = MAX_TEXTURE_DIMENSION): Promise<string> {
	if (file.size > MAX_TEXTURE_FILE_BYTES) throw new Error('Texture is larger than the 20 MB safety limit.')
	if (file.type && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
		throw new Error('Texture must be a PNG, JPEG, or WebP image.')
	}
	const objectUrl = URL.createObjectURL(file)
	try {
		const img = await new Promise<HTMLImageElement>((resolve, reject) => {
			const image = new Image()
			image.onload = () => resolve(image)
			image.onerror = () => reject(new Error('Could not read the image file.'))
			image.src = objectUrl
		})
		const w = img.naturalWidth
		const h = img.naturalHeight
		if (w === 0 || h === 0) throw new Error('Image has no pixels.')
		const scale = Math.min(1, maxDim / Math.max(w, h))
		const outW = Math.max(1, Math.round(w * scale))
		const outH = Math.max(1, Math.round(h * scale))
		const canvas = document.createElement('canvas')
		canvas.width = outW
		canvas.height = outH
		const ctx = canvas.getContext('2d')
		if (!ctx) throw new Error('Could not create a canvas context.')
		ctx.drawImage(img, 0, 0, outW, outH)
		const useJpeg = file.type === 'image/jpeg'
		return canvas.toDataURL(useJpeg ? 'image/jpeg' : 'image/png', 0.9)
	} finally {
		URL.revokeObjectURL(objectUrl)
	}
}
