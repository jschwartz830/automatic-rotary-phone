/** Placeholder cards shown while a list loads, in roughly the shape to come. */
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading" data-loading className="space-y-2">
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="space-y-2.5 rounded-2xl border border-gray-100 bg-white p-4 motion-safe:animate-pulse dark:border-gray-800 dark:bg-gray-800"
        >
          <div className="h-3.5 w-2/5 rounded bg-gray-200 dark:bg-gray-700" />
          <div className="h-3 w-3/5 rounded bg-gray-100 dark:bg-gray-700/60" />
        </div>
      ))}
    </div>
  )
}
