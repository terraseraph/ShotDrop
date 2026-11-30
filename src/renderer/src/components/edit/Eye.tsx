/** "Show what this affects" toggle: the preview keeps colour only where the edit applies. */
export interface EyeState { on: boolean; toggle: () => void }

export function Eye({ eye, className = '' }: { eye: EyeState; className?: string }) {
  return (
    <button
      type="button"
      className={`rt-eye show-eye ${eye.on ? 'on' : ''} ${className}`}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        eye.toggle()
      }}
      aria-pressed={eye.on}
      aria-label="Show what this affects"
      title={eye.on ? 'Stop showing' : 'Show what this affects on the photo'}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
        <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    </button>
  )
}
