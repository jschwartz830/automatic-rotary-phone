import { useState, type FormEvent } from 'react'
import { useAuth } from '../context/AuthContext'
import { authLinkError } from '../lib/supabase'
import { Button, Field, inputClass } from '../components/Card'

export function Login() {
  const { signInWithPassword, signUp, requestPasswordReset } = useAuth()
  const [mode, setMode] = useState<'sign_in' | 'sign_up' | 'forgot'>('sign_in')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [fullName, setFullName] = useState('')
  const [error, setError] = useState<string | null>(authLinkError)
  const [submitting, setSubmitting] = useState(false)
  const [confirmSent, setConfirmSent] = useState(false)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setSubmitting(true)
    const result =
      mode === 'sign_in'
        ? await signInWithPassword(email, password)
        : mode === 'sign_up'
          ? await signUp(email, password, fullName)
          : await requestPasswordReset(email)
    setSubmitting(false)
    if (result.error) {
      setError(result.error)
    } else if (mode !== 'sign_in') {
      setConfirmSent(true)
    }
  }

  function switchMode(next: typeof mode) {
    setMode(next)
    setError(null)
    setConfirmSent(false)
  }
  const linkClass = 'py-3 text-sm text-gray-500 underline dark:text-gray-400'

  return (
    <div className="flex h-full w-full items-center justify-center overflow-y-auto bg-gray-50 px-6 pt-[env(safe-area-inset-top)] dark:bg-gray-900">
      <div className="w-full max-w-sm">
        <h1 className="mb-1 text-2xl font-bold text-gray-900 dark:text-gray-50">Nannager</h1>
        <p className="mb-6 text-sm text-gray-500 dark:text-gray-400">
          Schedule, time, PTO, guaranteed hours, and payment records for your household.
        </p>

        {confirmSent ? (
          <p className="rounded-xl bg-green-50 p-4 text-sm text-green-800 dark:bg-green-500/10 dark:text-green-300">
            {mode === 'forgot'
              ? 'If that email has an account, a link to choose a new password is on its way.'
              : 'Check your email to confirm your account, then sign in.'}
          </p>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {mode === 'sign_up' && (
              <Field label="Full name">
                <input
                  autoComplete="name"
                  className={inputClass}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  required
                />
              </Field>
            )}
            <Field label="Email">
              <input
                type="email"
                autoComplete="email"
                className={inputClass}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </Field>
            {mode !== 'forgot' && (
              <Field label="Password">
                <input
                  type="password"
                  autoComplete={mode === 'sign_in' ? 'current-password' : 'new-password'}
                  className={inputClass}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  minLength={6}
                  required
                />
              </Field>
            )}
            {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            <Button type="submit" className="w-full" disabled={submitting}>
              {mode === 'sign_in' ? 'Sign in' : mode === 'sign_up' ? 'Create account' : 'Email me a reset link'}
            </Button>
          </form>
        )}

        <div className="mt-2 flex flex-wrap justify-between gap-x-4">
          <button className={linkClass} onClick={() => switchMode(mode === 'sign_in' ? 'sign_up' : 'sign_in')}>
            {mode === 'sign_in'
              ? 'Need an account? Sign up'
              : mode === 'sign_up'
                ? 'Already have an account? Sign in'
                : 'Back to sign in'}
          </button>
          {mode === 'sign_in' && (
            <button className={linkClass} onClick={() => switchMode('forgot')}>
              Forgot password?
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
