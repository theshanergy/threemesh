import * as THREE from 'three'
import { MAX_TEXTURE_DIMENSION } from '@/utils/textureImage'

/** Preserve decoded base-color images in the same portable PNG format used
 * by the paint panel. Never persist a blob URL or fetch a sidecar file. */
async function encode(image: CanvasImageSource & { width: number; height: number }): Promise<string> {
  const scale = Math.min(1, MAX_TEXTURE_DIMENSION / Math.max(image.width, image.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.width * scale))
  canvas.height = Math.max(1, Math.round(image.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Texture conversion is unavailable.')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(data => data ? resolve(data) : reject(new Error('Could not encode a material texture.')), 'image/png')
  })
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

export function baseColorMap(source: THREE.Material): THREE.Texture | undefined {
  return 'map' in source && source.map instanceof THREE.Texture ? source.map : undefined
}

/** Distinct materials can share one source image but use different UV transforms. */
export async function embeddedPaint(object: THREE.Object3D, signal: AbortSignal) {
  const sources = new Set<THREE.Texture>()
  object.traverse(child => {
    if (!(child instanceof THREE.Mesh)) return
    for (const mat of Array.isArray(child.material) ? child.material : [child.material]) {
      const texture = baseColorMap(mat)
      const image = texture?.image as ImageBitmap | HTMLImageElement | undefined
      if (texture && image?.width && image.height) sources.add(texture)
    }
  })
  const images = new Map<THREE.Texture['source'], string>()
  for (const texture of sources) {
    signal.throwIfAborted()
    if (images.has(texture.source)) continue
    images.set(texture.source, await encode(texture.image as HTMLImageElement | ImageBitmap))
  }
  return images
}
