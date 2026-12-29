import * as THREE from 'three'
import { UNIT_TO_INCHES } from '@/utils/units'

/** Network-free loader, including references found by an FBX parser. */
function localResources(): THREE.LoadingManager {
  const manager = new THREE.LoadingManager()
  manager.setURLModifier(url => /^(?:blob|data):/i.test(url) ? url : 'data:application/octet-stream;base64,')
  return manager
}

/** The GLB JSON chunk can reference remote images and buffers too. Inspect
 * the container before constructing any loaders. Decoder assets are part of
 * the app build, never supplied by a model file. */
export function inspectGltf(source: string | ArrayBuffer): Set<string> {
  let text: string
  if (typeof source === 'string') text = source
  else {
    const data = new DataView(source)
    if (source.byteLength < 20 || data.getUint32(0, true) !== 0x46546c67 || data.getUint32(4, true) !== 2 ||
        data.getUint32(8, true) !== source.byteLength || data.getUint32(16, true) !== 0x4e4f534a) {
      throw new Error('Expected a binary glTF 2.0 file with a JSON chunk.')
    }
    const length = data.getUint32(12, true)
    if (length > source.byteLength - 20) throw new Error('Truncated GLB file.')
    text = new TextDecoder().decode(new Uint8Array(source, 20, length))
  }
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    throw new Error('glTF file is not valid JSON.')
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Invalid glTF document.')
  for (const list of [doc.buffers, doc.images]) {
    if (list === undefined) continue
    if (!Array.isArray(list)) throw new Error('Invalid glTF resource list.')
    for (const item of list) {
      if (item?.uri !== undefined && (typeof item.uri !== 'string' || !/^data:/i.test(item.uri))) {
        throw new Error('External glTF resources are blocked for privacy. Use a self-contained GLB or embedded data URLs.')
      }
    }
  }
  return new Set(Array.isArray(doc.extensionsUsed) ? doc.extensionsUsed : [])
}

function scaled(child: THREE.Object3D, scale: number): THREE.Group {
  // Scale outside the hierarchy so node translations and mesh positions
  // use the same units. Preserve any existing transform on the imported root.
  const root = new THREE.Group()
  root.scale.setScalar(scale)
  root.add(child)
  return root
}

async function loadGltf(source: string | ArrayBuffer) {
  const extensions = inspectGltf(source)
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js')
  const loader = new GLTFLoader(localResources())
  if (extensions.has('EXT_meshopt_compression') || extensions.has('KHR_meshopt_compression')) {
    const { MeshoptDecoder } = await import('meshoptimizer/decoder')
    loader.setMeshoptDecoder(MeshoptDecoder)
  }
  if (extensions.has('KHR_draco_mesh_compression')) {
    const { DRACOLoader, DRACO_GLTF_CONFIG } = await import('three/addons/loaders/DRACOLoader.js')
    loader.setDRACOLoader(new DRACOLoader().setDecoderPath(DRACO_GLTF_CONFIG))
  }
  try {
    const result = await loader.parseAsync(source, '')
    return scaled(result.scene, UNIT_TO_INCHES.m)
  } finally {
    loader.dracoLoader?.dispose()
  }
}

export async function readMesh(file: File): Promise<THREE.Object3D> {
  const ext = file.name.split('.').pop()?.toLowerCase()
  if (ext === 'stl') {
    const { STLLoader } = await import('three/addons/loaders/STLLoader.js')
    return new THREE.Mesh(new STLLoader().parse(await file.arrayBuffer()))
  }
  if (ext === 'obj') {
    const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js')
    return new OBJLoader().parse(await file.text())
  }
  if (ext === 'fbx') {
    const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js')
    const object = new FBXLoader(localResources()).parse(await file.arrayBuffer(), '')
    // Autodesk's UnitScaleFactor is centimeters per source unit.
    const cm: unknown = object.userData.unitScaleFactor ?? 1
    if (typeof cm !== 'number' || !Number.isFinite(cm) || cm <= 0) throw new Error('Invalid FBX unit scale.')
    return scaled(object, cm * UNIT_TO_INCHES.cm)
  }
  if (ext === 'glb' || ext === 'gltf') return loadGltf(ext === 'gltf' ? await file.text() : await file.arrayBuffer())
  throw new Error(`Unsupported file type ".${ext}" — supported: STL, OBJ, FBX, glTF (.gltf/.glb), SVG.`)
}
