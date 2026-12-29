/** Budget for synchronously materializing editable geometry on the UI thread.
 * Count vertices, edges, faces and instance records, including shared records
 * only once within a selection. */
export const EDITABLE_RECORDS = 350_000
