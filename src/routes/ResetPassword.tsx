import { useState, type FormEvent } from 'react'
import { useAuth } from '../context/AuthContext'
import { Button, Field, inputClass } from '../components/Card'

// Shown instead of the app after opening a password-reset link.
export function ResetPassword() {
  const { user, updatePassword, signOut } = useAuth()
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setSubmitting(true)
    const result = await updatePassword(password)
    setSubmitting(false)
    if (result.error) setError(result.error)
  }

  return (
    <div className="flex h-full w-full items-center justify-center overflow-y-auto bg-gray-50 px-6 pt-[env(safe-area-inset-top)] dark:bg-gray-900">
      <div className="w-full max-w-sm">
        <h1 className="mb-1 text-2xl font-bold text-gray-900 dark:text-gray-50">Choose a new password</h1>
        <p className="mb-6 text-sm text-gray-500 dark:text-gray-400">For {user?.email}</p>
        <form onSubmit={handleSubmit} className="space-y-4">
          <Field label="New password">
            <input
              type="password"
              autoComplete="new-password"
              className={inputClass}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={6}
              required
            />
          </Field>
          {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? 'Saving…' : 'Save password'}
          </Button>
        </form>
        <button className="mt-2 py-3 text-sm text-gray-500 underline dark:text-gray-400" onClick={() => signOut()}>
          Cancel and sign out
        </button>
      </div>
    </div>
  )
}
