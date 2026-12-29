"""Build private reference geometry and masks for bench/assets.mjs.

Run in a *new headless Blender process* with factory settings, auto-execution
disabled, and offline mode. The first argument after -- is a new output
directory. Each remaining argument is a model path. See docs/architecture-review.md.
"""

import json
from pathlib import Path
import sys

import bpy
from mathutils import Matrix, Vector
import numpy as np


def import_model(path):
    # One clean scene per case, even for imports with unrelated camera rigs.
    bpy.ops.wm.read_factory_settings(use_empty=True)
    ext = path.suffix.lower()
    if ext == ".stl":
        bpy.ops.wm.stl_import(filepath=str(path))
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=str(path), forward_axis="NEGATIVE_Z", up_axis="Y")
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(path), use_image_search=False)
    elif ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=str(path), import_pack_images=False)
    else:
        raise ValueError(f"Unsupported extension {ext}")
    bpy.context.view_layer.update()

    # Source geometry in ThreeMesh uses inches and Y up. Raw STL coordinates
    # pass through unchanged, and OBJ has no declared unit.
    axes = Matrix.Identity(3) if ext == ".stl" else Matrix(((1, 0, 0), (0, 0, -1), (0, 1, 0)))
    unit = 0.0254 if ext in (".fbx", ".glb", ".gltf") else 1.0
    return axes, unit


def geometry(axes, unit):
    low, high = np.full(3, np.inf), np.full(3, -np.inf)
    triangles = 0
    area = volume = 0.0
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH" or not obj.data.vertices:
            continue
        mesh = obj.data
        xyz = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
        mesh.vertices.foreach_get("co", xyz)
        world = np.asarray(obj.matrix_world, dtype=np.float64)
        points = xyz.reshape(-1, 3) @ world[:3, :3].T + world[:3, 3]
        points = points @ np.asarray(axes) / unit
        low = np.minimum(low, points.min(axis=0))
        high = np.maximum(high, points.max(axis=0))
        mesh.calc_loop_triangles()
        count = len(mesh.loop_triangles)
        triangles += count
        indices = np.empty(count * 3, dtype=np.int32)
        mesh.loop_triangles.foreach_get("vertices", indices)
        sign = np.sign(np.linalg.det(world[:3, :3]))
        for start in range(0, count, 200_000):
            batch = indices.reshape(-1, 3)[start:start + 200_000]
            a, b, c = np.moveaxis(points[batch], 1, 0)
            cross = np.cross(b - a, c - a)
            area += np.linalg.norm(cross, axis=1).sum() / 2
            volume += np.sum(a * cross) * sign / 6
    if not triangles or not np.isfinite(area) or not area:
        raise ValueError("No finite surface to compare")
    return dict(triangles=triangles, min=low.tolist(), max=high.tolist(),
                area=float(area), volume=float(volume))


def silhouette(output, stats, axes, unit):
    scene = bpy.context.scene
    for obj in scene.objects:
        # Preserve parent transforms. Only geometry contributes to the mask.
        if obj.type == "MESH":
            obj.hide_render = False
            obj.data.materials.clear()
        elif obj.type in ("LIGHT", "CURVE", "VOLUME"):
            obj.hide_render = True
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 1
    scene.cycles.max_bounces = 0
    scene.cycles.use_denoising = False
    scene.render.film_transparent = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.color_depth = "8"

    # Same orthographic camera and 4% diagonal margin as the WebGL probe.
    lo, hi = Vector(stats["min"]), Vector(stats["max"])
    center = axes @ ((lo + hi) * (0.5 * unit))
    span = 1.04 * (hi - lo).length * unit
    z = (axes @ Vector((1, 0.75, 1))).normalized()
    x = (axes @ Vector((0, 1, 0))).cross(z).normalized()
    y = z.cross(x).normalized()
    cam = bpy.data.cameras.new("Reference")
    camera = bpy.data.objects.new("Reference", cam)
    scene.collection.objects.link(camera)
    scene.camera = camera
    camera.matrix_world = Matrix.Translation(center + z * (span * 2)) @ Matrix([x, y, z]).transposed().to_4x4()
    cam.type = "ORTHO"
    cam.ortho_scale, cam.clip_start, cam.clip_end = span, span * 0.01, span * 6
    scene.render.filepath = str(output)
    bpy.ops.render.render(write_still=True)


def main():
    if not bpy.app.background:
        raise RuntimeError("Use a separate background Blender process")
    directory, *inputs = sys.argv[sys.argv.index("--") + 1:]
    if not inputs:
        raise ValueError("Pass at least one file after the output directory")
    output = Path(directory).resolve()
    output.mkdir(mode=0o700)
    cases = []
    for index, source in enumerate(inputs, 1):
        path = Path(source).resolve(strict=True)
        axes, unit = import_model(path)
        stats = geometry(axes, unit)
        mask = output / f"{index}.png"
        silhouette(mask, stats, axes, unit)
        cases.append(dict(asset=index, path=str(path), silhouette=str(mask), **stats))
        (output / "cases.json").write_text(json.dumps(cases, indent=2), encoding="utf-8")
        print(f"Reference {index} has {stats['triangles']} triangles", flush=True)


if __name__ == "__main__":
    main()
