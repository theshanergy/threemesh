/** Budget for synchronously materializing editable geometry on the UI thread.
 * Count vertices, edges, faces and instance records, including shared records
 * only once within a selection. */
export const EDITABLE_RECORDS = 350_000

// A new closed ring contributes one vertex and edge per segment plus one
// face. Check before sizing a preview array from a typed measurement.
export const MAX_RING_SEGMENTS = Math.floor((EDITABLE_RECORDS - 1) / 2)
