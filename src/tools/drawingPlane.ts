/**
 * Shared drawing-plane logic for the shape tools (Rectangle, Circle, Polygon).
 * The plane is locked in on the tool's first click: clicking on an existing
 * face draws in that face's plane; anywhere else falls back to the ground
 * plane. All subsequent points are projected onto the locked plane.
 */

import type { InferenceResult, SceneModel, Vec3 } from '@/types'
import { AXIS_Y, buildPlaneAxes, vec3Add, vec3Dot, vec3Length, vec3Normalize, vec3Scale, vec3Sub } from '@/utils/math3d'

export interface DrawingPlane {
  origin: Vec3
  normal: Vec3
  xAxis: Vec3
  yAxis: Vec3
}

/**
 * Determine the drawing plane from a first-click inference result.
 * Only direct face hits (onFace with an entity id) pick up the face's plane;
 * everything else — including the ground-plane fallback, endpoints, and
 * edges — uses the ground plane through the clicked point.
 */
export function drawingPlaneFromInference(inference: InferenceResult, model: SceneModel): DrawingPlane {
  let normal: Vec3 = AXIS_Y
  if (inference.type === 'onFace' && inference.entityId) {
    const face = model.faces[inference.entityId]
    if (face && vec3Length(face.normal as Vec3) > 0.5) {
      normal = vec3Normalize(face.normal as Vec3)
    }
  }
  const { xAxis, yAxis } = buildPlaneAxes(normal)
  return { origin: inference.position, normal, xAxis, yAxis }
}

/** Project a world point onto the drawing plane. */
export function projectToDrawingPlane(plane: DrawingPlane, point: Vec3): Vec3 {
  const dist = vec3Dot(vec3Sub(point, plane.origin), plane.normal)
  return vec3Sub(point, vec3Scale(plane.normal, dist))
}

/** In-plane (u, v) coordinates of a world point relative to the plane origin. */
export function toPlaneCoords(plane: DrawingPlane, point: Vec3): [number, number] {
  const d = vec3Sub(point, plane.origin)
  return [vec3Dot(d, plane.xAxis), vec3Dot(d, plane.yAxis)]
}

/** World position of in-plane (u, v) coordinates. */
export function fromPlaneCoords(plane: DrawingPlane, u: number, v: number): Vec3 {
  return vec3Add(plane.origin, vec3Add(vec3Scale(plane.xAxis, u), vec3Scale(plane.yAxis, v)))
}

/**
 * Ring of points around a center lying on the drawing plane. Points wind CCW
 * in (xAxis, yAxis) coordinates, so the resulting face normal matches the
 * plane normal.
 */
export function planeRingPoints(plane: DrawingPlane, center: Vec3, radius: number, segments: number): Vec3[] {
  return Array.from({ length: segments }, (_, i) => {
    const angle = (i / segments) * Math.PI * 2
    return vec3Add(center, vec3Add(vec3Scale(plane.xAxis, Math.cos(angle) * radius), vec3Scale(plane.yAxis, Math.sin(angle) * radius)))
  })
}
